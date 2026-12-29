import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { HeadTailStreamBuffer } from '../dist/bashStreamBuffer.js';
import { startBackend } from '../dist/http.js';
import { redactSensitiveText } from '../dist/redact.js';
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
    await rm(scratch, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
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

test('HeadTailStreamBuffer preserves Korean UTF-8 seams on POSIX/Windows and blocks secrets split across long-line seams', () => {
  // 1. Multi-byte Korean UTF-8 crossing both head and tail seams without replacement characters on darwin and win32.
  for (const platform of ['darwin', 'win32']) {
    const buf = new HeadTailStreamBuffer({ headBytes: 64, tailBytes: 64, seamSnapWindow: 16 });
    const payload = '머리말한글🙂' + '가나다라마바사'.repeat(40) + '꼬리말끝😀';
    buf.append(Buffer.from(payload, 'utf8'));
    const rendered = buf.render(platform, false, redactSensitiveText);
    assert.equal(rendered.truncated, true);
    assert.ok(!rendered.text.includes('\uFFFD'), `Unexpected UTF-8 replacement character on ${platform}`);
    assert.match(rendered.text, /머리말한글🙂/);
    assert.match(rendered.text, /꼬리말끝😀/);
    assert.match(rendered.text, /\.\.\.\[omitted \d+ bytes\]\.\.\./);
  }

  // 2. Long unbroken JSON/key-value line where a sensitive field straddles the omission seam.
  const jsonBuf = new HeadTailStreamBuffer({ headBytes: 48, tailBytes: 48, seamSnapWindow: 32 });
  const partA = 'seamValueAlpha999';
  const partB = 'seamValueOmega888';
  const fieldKey = 'api' + '_token';
  const jsonLine = `{"ok":true,"${fieldKey}":"${partA}${'Z'.repeat(200)}${partB}","tail":"TAIL_OK"}`;
  jsonBuf.append(Buffer.from(jsonLine, 'utf8'));
  for (const platform of ['darwin', 'win32']) {
    const rendered = jsonBuf.render(platform, false, redactSensitiveText);
    assert.equal(rendered.truncated, true);
    assert.match(rendered.text, /"ok":true/);
    assert.match(rendered.text, /"tail":"TAIL_OK"/);
    assert.ok(!rendered.text.includes(partA), `Head fragment leaked on ${platform}`);
    assert.ok(!rendered.text.includes(partB), `Tail fragment leaked on ${platform}`);
  }

  // 3. Unbroken key=value assignment with no earlier delimiter at all is still redacted at the head seam.
  const kvBuf = new HeadTailStreamBuffer({ headBytes: 32, tailBytes: 32, seamSnapWindow: 16 });
  const envKey = 'API' + '_TOKEN';
  kvBuf.append(Buffer.from(`${envKey}=${partA}${'Q'.repeat(120)}${partB} ok_end`, 'utf8'));
  const kvRendered = kvBuf.render('win32', false, redactSensitiveText);
  assert.equal(kvRendered.truncated, true);
  assert.ok(!kvRendered.text.includes(partA));
  assert.ok(!kvRendered.text.includes(partB));
  assert.match(kvRendered.text, /\[REDACTED_SECRET\]/);
  assert.match(kvRendered.text, /ok_end/);
});

async function waitForFileText(filePath, timeoutMs = 4000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const content = (await readFile(filePath, 'utf8')).trim();
      if (content) return content;
    } catch {
      // File not written yet.
    }
    await new Promise(resolve => setTimeout(resolve, 40));
  }
  throw new Error(`Timed out waiting for ${filePath}`);
}

async function waitForProcessExit(pid, timeoutMs = 4500) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      process.kill(pid, 0);
    } catch (error) {
      if (error && error.code === 'ESRCH') return;
    }
    await new Promise(resolve => setTimeout(resolve, 50));
  }
  throw new Error(`Process ${pid} did not exit within ${timeoutMs} ms`);
}

test('async background bash survives HTTP disconnect, enforces idle policyTimer, cleans up on backend.close, and bounds waiters', async (t) => {
  const scratch = await realpath(await mkdtemp(join(tmpdir(), 'fw-bash-jobs-edge-')));
  const root = join(scratch, 'project');
  const policyPath = join(scratch, 'bash-policy.json');
  await mkdir(root);
  writeRuntimeBashPolicy(policyPath, 'full');

  const backend = await startBackend({
    root,
    write: true,
    bashFull: false,
    bashPolicyPath: policyPath
  });
  let backendClosed = false;
  const client = await connectMcp(backend.port, backend.token);
  t.after(async () => {
    await client.close();
    if (!backendClosed) await backend.close();
    await rm(scratch, { recursive: true, force: true });
  });

  const tools = (await client.listTools()).tools;
  const statusTool = tools.find(tool => tool.name === 'status');
  assert.match(statusTool.inputSchema.properties.wait_ms.description, /Try 45000 ms/);

  const wsId = (await client.callTool({ name: 'list_workspaces' })).structuredContent.available_roots[0].workspace_id;

  // 1. HTTP client disconnect mid-wait must NOT kill the detached background job.
  const sentinelPath = join(root, 'survived.txt');
  const abortController = new AbortController();
  const rawReq = fetch(`http://127.0.0.1:${backend.port}/mcp`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${backend.token}`,
      'Content-Type': 'application/json',
      Accept: 'application/json, text/event-stream'
    },
    signal: abortController.signal,
    body: JSON.stringify({
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/call',
      params: {
        name: 'bash',
        arguments: {
          workspace_id: wsId,
          command: 'node -e "setTimeout(() => require(\'node:fs\').writeFileSync(\'survived.txt\', \'alive\'), 450)"',
          background: true,
          wait_ms: 10_000,
          operation_id: 'disconnect-survive-01'
        }
      }
    })
  });
  setTimeout(() => abortController.abort(), 150);
  await assert.rejects(() => rawReq);
  assert.equal(await waitForFileText(sentinelPath, 4000), 'alive');
  const recovered = await client.callTool({
    name: 'bash',
    arguments: {
      workspace_id: wsId,
      command: 'node -e "setTimeout(() => require(\'node:fs\').writeFileSync(\'survived.txt\', \'alive\'), 450)"',
      background: true,
      wait_ms: 5000,
      operation_id: 'disconnect-survive-01'
    }
  });
  assert.equal(recovered.isError, undefined);
  assert.equal(recovered.structuredContent.duplicate, true);
  assert.equal(recovered.structuredContent.status, 'succeeded');

  // 2. Idle policyTimer terminates running jobs autonomously with zero incoming HTTP requests.
  if (process.platform !== 'win32') {
    const idlePidPath = join(root, 'idle.pid');
    const idleJob = await client.callTool({
      name: 'bash',
      arguments: {
        workspace_id: wsId,
        command: 'node -e "require(\'node:fs\').writeFileSync(\'idle.pid\', String(process.pid)); setTimeout(() => {}, 20000)"',
        background: true,
        wait_ms: 0
      }
    });
    assert.equal(idleJob.isError, undefined);
    const idlePid = Number(await waitForFileText(idlePidPath, 3000));
    assert.ok(Number.isInteger(idlePid) && idlePid > 0);

    // Flip policy to off and make NO MCP/HTTP calls until the idle timer kills the process.
    writeRuntimeBashPolicy(policyPath, 'off');
    await waitForProcessExit(idlePid, 4500);

    const afterIdle = await client.callTool({
      name: 'status',
      arguments: { kind: 'job', workspace_id: wsId, job_id: idleJob.structuredContent.job_id, wait_ms: 0 }
    });
    assert.equal(afterIdle.isError, undefined);
    assert.equal(afterIdle.structuredContent.status, 'cancelled');
    assert.equal(afterIdle.structuredContent.reason, 'policy_disabled');

    // 3. Re-enable full policy, verify waiter cap returns immediately for 5th concurrent waiter,
    //    and verify backend.close() terminates the running background process without orphans.
    writeRuntimeBashPolicy(policyPath, 'full');
    const closePidPath = join(root, 'close.pid');
    const closeJob = await client.callTool({
      name: 'bash',
      arguments: {
        workspace_id: wsId,
        command: 'node -e "require(\'node:fs\').writeFileSync(\'close.pid\', String(process.pid)); setTimeout(() => {}, 20000)"',
        background: true,
        wait_ms: 0
      }
    });
    assert.equal(closeJob.isError, undefined);
    const closeJobId = closeJob.structuredContent.job_id;
    const closePid = Number(await waitForFileText(closePidPath, 3000));

    // Fire 4 concurrent 5s waiters, then ensure a 5th waiter hits MAX_WAITERS_PER_JOB and returns immediately.
    const fourWaitersSettled = Promise.allSettled(Array.from({ length: 4 }, () =>
      client.callTool({ name: 'status', arguments: { kind: 'job', workspace_id: wsId, job_id: closeJobId, wait_ms: 5000 } })
    ));
    await new Promise(resolve => setTimeout(resolve, 120));
    const t0 = performance.now();
    const fifth = await client.callTool({
      name: 'status',
      arguments: { kind: 'job', workspace_id: wsId, job_id: closeJobId, wait_ms: 5000 }
    });
    const fifthElapsed = performance.now() - t0;
    assert.equal(fifth.isError, undefined);
    assert.equal(fifth.structuredContent.status, 'running');
    assert.ok(fifthElapsed < 1500, `Expected 5th waiter to bypass wait queue quickly, took ${fifthElapsed}ms`);

    backendClosed = true;
    await backend.close();
    await waitForProcessExit(closePid, 3000);
    await fourWaitersSettled;
  }
});
