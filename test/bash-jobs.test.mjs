import assert from 'node:assert/strict';
import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { startBackend } from '../dist/http.js';
import { writeRuntimeBashPolicy } from '../dist/runtimePolicy.js';

async function connectMcp(port, token) {
  const client = new Client({ name: 'bash-jobs-test', version: '1' });
  await client.connect(new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${port}/mcp`), {
    requestInit: { headers: { Authorization: `Bearer ${token}` } }
  }));
  return client;
}

test('async background bash supports wait-then-detach, live tail, status polling, operation_id idempotency, cancellation, timeout, truncation, concurrency cap, and workspace isolation', async (t) => {
  const scratch = await realpath(await mkdtemp(join(tmpdir(), 'fw-bash-jobs-')));
  const rootA = join(scratch, 'project-a');
  const rootB = join(scratch, 'project-b');
  await mkdir(rootA);
  await mkdir(rootB);
  await writeFile(join(rootA, 'package.json'), JSON.stringify({ name: 'project-a' }) + '\n');
  await writeFile(join(rootB, 'package.json'), JSON.stringify({ name: 'project-b' }) + '\n');

  const backend = await startBackend({
    root: rootA,
    roots: [rootA, rootB],
    write: true,
    bashFull: true
  });
  const client = await connectMcp(backend.port, backend.token);
  t.after(async () => {
    await client.close();
    await backend.close();
    await rm(scratch, { recursive: true, force: true });
  });

  const listed = (await client.callTool({ name: 'list_workspaces' })).structuredContent.available_roots;
  const wsA = listed.find(r => r.name === 'project-a').workspace_id;
  const wsB = listed.find(r => r.name === 'project-b').workspace_id;

  // 1. Validation checks: mutually exclusive params, sync timeout cap, missing cwd.
  const invalidBatchBg = await client.callTool({
    name: 'bash',
    arguments: { workspace_id: wsA, commands: ['echo a'], background: true }
  });
  assert.equal(invalidBatchBg.isError, true);

  const invalidWaitWithoutBg = await client.callTool({
    name: 'bash',
    arguments: { workspace_id: wsA, command: 'echo a', wait_ms: 1000 }
  });
  assert.equal(invalidWaitWithoutBg.isError, true);

  const invalidSyncTimeout = await client.callTool({
    name: 'bash',
    arguments: { workspace_id: wsA, command: 'echo a', timeout_ms: 200_000 }
  });
  assert.equal(invalidSyncTimeout.isError, true);

  const missingCwd = await client.callTool({
    name: 'bash',
    arguments: { workspace_id: wsA, command: 'echo a', cwd: 'does-not-exist', background: true }
  });
  assert.equal(missingCwd.isError, true);
  assert.match(missingCwd.structuredContent.error, /existing workspace directory/);

  // 2. Wait-Then-Detach: fast command completes within wait_ms in one call.
  const fast = await client.callTool({
    name: 'bash',
    arguments: {
      workspace_id: wsA,
      command: 'printf "fast-ok"',
      background: true,
      wait_ms: 5000,
      operation_id: 'fast-bg-op-01'
    }
  });
  assert.equal(fast.isError, undefined, fast.content[0].text);
  assert.equal(fast.structuredContent.status, 'succeeded');
  assert.equal(fast.structuredContent.exit_code, 0);
  assert.equal(fast.structuredContent.stdout, 'fast-ok');
  assert.match(fast.structuredContent.job_id, /^bash_[a-f0-9]{24}$/);

  // Idempotent operation_id replay returns duplicate=true; mismatched command is rejected.
  const replay = await client.callTool({
    name: 'bash',
    arguments: {
      workspace_id: wsA,
      command: 'printf "fast-ok"',
      background: true,
      wait_ms: 0,
      operation_id: 'fast-bg-op-01'
    }
  });
  assert.equal(replay.isError, undefined);
  assert.equal(replay.structuredContent.job_id, fast.structuredContent.job_id);
  assert.equal(replay.structuredContent.duplicate, true);

  const conflict = await client.callTool({
    name: 'bash',
    arguments: {
      workspace_id: wsA,
      command: 'printf "different"',
      background: true,
      operation_id: 'fast-bg-op-01'
    }
  });
  assert.equal(conflict.isError, true);
  assert.match(conflict.structuredContent.error, /already used for a different/);

  // 3. Slow command detaches after short wait_ms, exposes live stdout + last_output_ms_ago, then completes via status(kind='job').
  const slow = await client.callTool({
    name: 'bash',
    arguments: {
      workspace_id: wsA,
      command: 'node -e "process.stdout.write(\'step-1\\n\'); setTimeout(() => { process.stdout.write(\'step-2\\n\'); }, 450);"',
      background: true,
      wait_ms: 100
    }
  });
  assert.equal(slow.isError, undefined, slow.content[0].text);
  const slowId = slow.structuredContent.job_id;
  assert.match(slowId, /^bash_[a-f0-9]{24}$/);
  assert.equal(slow.structuredContent.status, 'running');
  assert.match(slow.content[0].text, /status\(kind='job'/);

  // Cross-workspace lookup & cancel must be denied.
  const crossGet = await client.callTool({
    name: 'status',
    arguments: { kind: 'job', workspace_id: wsB, job_id: slowId, wait_ms: 0 }
  });
  assert.equal(crossGet.isError, true);
  const crossCancel = await client.callTool({
    name: 'workspace_job',
    arguments: { action: 'cancel', workspace_id: wsB, job_id: slowId }
  });
  assert.equal(crossCancel.isError, true);

  const slowDone = await client.callTool({
    name: 'status',
    arguments: { kind: 'job', workspace_id: wsA, job_id: slowId, wait_ms: 5000 }
  });
  assert.equal(slowDone.isError, undefined, slowDone.content[0].text);
  assert.equal(slowDone.structuredContent.status, 'succeeded');
  assert.equal(slowDone.structuredContent.exit_code, 0);
  assert.match(slowDone.structuredContent.stdout, /step-1/);
  assert.match(slowDone.structuredContent.stdout, /step-2/);
  assert.equal(typeof slowDone.structuredContent.last_output_ms_ago, 'number');

  // 4. status(kind='jobs') lists bash jobs and /healthz reports jobs.bash counts.
  const jobsList = await client.callTool({
    name: 'status',
    arguments: { kind: 'jobs', workspace_id: wsA, limit: 10 }
  });
  assert.equal(jobsList.isError, undefined);
  assert.equal(jobsList.structuredContent.listing_supported, true);
  assert.deepEqual(jobsList.structuredContent.listed_job_types, ['bash']);
  assert.ok(jobsList.structuredContent.jobs.some(j => j.job_id === slowId && j.status === 'succeeded'));

  // 5. Head+Tail truncation retains head, omission marker, and latest tail while redacting secrets.
  const big = await client.callTool({
    name: 'bash',
    arguments: {
      workspace_id: wsA,
      command: 'node -e "process.stdout.write(\'HEAD_MARKER\\n\'); for (let i = 0; i < 600; i++) process.stdout.write(\'line-\' + i + \': \' + \'x\'.repeat(100) + \'\\n\'); process.stdout.write(\'Author\' + \'ization: Bear\' + \'er \' + \'fixture\' + \'Value1234567890\\nTAIL_MARKER\\n\');"',
      background: true,
      wait_ms: 10_000
    }
  });
  assert.equal(big.isError, undefined, big.content[0].text);
  assert.equal(big.structuredContent.status, 'succeeded');
  assert.equal(big.structuredContent.truncated, true);
  assert.match(big.structuredContent.stdout, /HEAD_MARKER/);
  assert.match(big.structuredContent.stdout, /\.\.\.\[omitted \d+ bytes\]\.\.\./);
  assert.match(big.structuredContent.stdout, /TAIL_MARKER/);
  assert.match(big.structuredContent.stdout, /\[REDACTED_SECRET\]/);
  assert.doesNotMatch(big.structuredContent.stdout, /fixtureValue1234567890/);

  // 6. Timeout terminates a long command with status=timed_out and reason=timeout.
  const timedOut = await client.callTool({
    name: 'bash',
    arguments: {
      workspace_id: wsA,
      command: 'node -e "setTimeout(() => {}, 10000)"',
      background: true,
      timeout_ms: 1000,
      wait_ms: 5000
    }
  });
  assert.equal(timedOut.isError, undefined);
  assert.equal(timedOut.structuredContent.status, 'timed_out');
  assert.equal(timedOut.structuredContent.reason, 'timeout');

  // 7. Concurrency limit (max 3) and workspace_job(action='cancel').
  const sleeperCmd = 'node -e "setTimeout(() => {}, 15000)"';
  const runningIds = [];
  for (let i = 0; i < 3; i += 1) {
    const started = await client.callTool({
      name: 'bash',
      arguments: { workspace_id: wsA, command: sleeperCmd, background: true, wait_ms: 0 }
    });
    assert.equal(started.isError, undefined, started.content[0].text);
    assert.equal(started.structuredContent.status, 'running');
    runningIds.push(started.structuredContent.job_id);
  }

  const healthRes = await fetch(`http://127.0.0.1:${backend.port}/healthz`, {
    headers: { Authorization: `Bearer ${backend.token}` }
  });
  const health = await healthRes.json();
  assert.equal(health.jobs.bash.running, 3);

  const fourth = await client.callTool({
    name: 'bash',
    arguments: { workspace_id: wsA, command: sleeperCmd, background: true, wait_ms: 0 }
  });
  assert.equal(fourth.isError, true);
  assert.match(fourth.structuredContent.error, /At most 3 background Bash jobs/);

  for (const id of runningIds) {
    const cancelled = await client.callTool({
      name: 'workspace_job',
      arguments: { action: 'cancel', workspace_id: wsA, job_id: id }
    });
    assert.equal(cancelled.isError, undefined, cancelled.content[0].text);
    assert.equal(cancelled.structuredContent.status, 'cancelled');
    assert.equal(cancelled.structuredContent.reason, 'cancelled');
  }
});

test('async background bash enforces dynamic bash-policy kill switch (full->safe downgrade and off revocation)', async (t) => {
  const scratch = await realpath(await mkdtemp(join(tmpdir(), 'fw-bash-jobs-policy-')));
  const root = join(scratch, 'project');
  const policyPath = join(scratch, 'bash-policy.json');
  await mkdir(root);
  await writeFile(join(root, 'package.json'), JSON.stringify({
    name: 'policy-demo',
    scripts: { test: 'node -e "setTimeout(() => console.log(\'safe-done\'), 1200)"' }
  }) + '\n');
  writeRuntimeBashPolicy(policyPath, 'full');

  const backend = await startBackend({
    root,
    write: true,
    bashFull: false,
    bashPolicyPath: policyPath
  });
  const client = await connectMcp(backend.port, backend.token);
  t.after(async () => {
    await client.close();
    await backend.close();
    await rm(scratch, { recursive: true, force: true });
  });

  const wsId = (await client.callTool({ name: 'list_workspaces' })).structuredContent.available_roots[0].workspace_id;

  // Start a full-mode background job, then downgrade policy full -> safe.
  const fullJob = await client.callTool({
    name: 'bash',
    arguments: {
      workspace_id: wsId,
      command: 'echo start && node -e "setTimeout(() => {}, 15000)"',
      background: true,
      wait_ms: 0
    }
  });
  assert.equal(fullJob.isError, undefined);
  assert.equal(fullJob.structuredContent.status, 'running');
  assert.equal(fullJob.structuredContent.bash_mode, 'full');

  writeRuntimeBashPolicy(policyPath, 'safe');
  const afterDowngrade = await client.callTool({
    name: 'status',
    arguments: { kind: 'job', workspace_id: wsId, job_id: fullJob.structuredContent.job_id, wait_ms: 5000 }
  });
  assert.equal(afterDowngrade.isError, undefined);
  assert.equal(afterDowngrade.structuredContent.status, 'cancelled');
  assert.equal(afterDowngrade.structuredContent.reason, 'policy_downgraded');

  // Start a safe-mode allowlisted background job, then disable policy safe -> off.
  const safeJob = await client.callTool({
    name: 'bash',
    arguments: {
      workspace_id: wsId,
      command: 'npm test',
      background: true,
      wait_ms: 0
    }
  });
  assert.equal(safeJob.isError, undefined, safeJob.content[0].text);
  assert.equal(safeJob.structuredContent.status, 'running');
  assert.equal(safeJob.structuredContent.bash_mode, 'safe');

  writeRuntimeBashPolicy(policyPath, 'off');
  const afterOff = await client.callTool({
    name: 'status',
    arguments: { kind: 'job', workspace_id: wsId, job_id: safeJob.structuredContent.job_id, wait_ms: 5000 }
  });
  assert.equal(afterOff.isError, undefined);
  assert.equal(afterOff.structuredContent.status, 'cancelled');
  assert.equal(afterOff.structuredContent.reason, 'policy_disabled');
});
