import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { createFutureWorkerServer } from '../dist/mcp.js';
import { workspaceIdForRoot } from '../dist/guard.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { parseGeminiDebateSettings } from '../dist/extensions/geminiCodexDebate.js';
import { parseCodexTaskSettings } from '../dist/extensions/geminiCodexTasks.js';
import { parseGeminiExecutionSettings } from '../dist/extensions/geminiJobs.js';
import { startBackend } from '../dist/http.js';

function makePrivateDir(prefix) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  if (process.platform !== 'win32') fs.chmodSync(dir, 0o700);
  return fs.realpathSync.native(dir);
}

function writePrivateJson(filePath, data) {
  fs.writeFileSync(filePath, JSON.stringify(data, null, 2), { mode: 0o600 });
  if (process.platform !== 'win32') fs.chmodSync(filePath, 0o600);
}

async function connectClient(port, token) {
  const client = new Client({ name: 'test-optin-extensions', version: '1.0.0' });
  const transport = new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${port}/mcp`), {
    requestInit: { headers: { authorization: `Bearer ${token}` } }
  });
  await client.connect(transport);
  return { client, close: () => client.close() };
}

test('Phase 4 extensions remain strictly opt-in and register cleanly when configured alongside Visual QA', async () => {
  const workspace = makePrivateDir('fw-optin-ws-');
  const configDir = makePrivateDir('fw-optin-cfg-');
  const fakeRunner = path.join(configDir, 'vm-runner.sh');
  const fakeCodex = path.join(configDir, 'codex-bin.sh');
  const fakeSocket = path.join(configDir, 'worker.sock');
  fs.writeFileSync(path.join(workspace, 'index.ts'), 'export const ok = true;\n');
  fs.writeFileSync(fakeRunner, '#!/bin/sh\necho \'{"status":"ready","backend":"mock","version":1}\'\n', { mode: 0o700 });
  fs.writeFileSync(fakeCodex, '#!/bin/sh\nexit 0\n', { mode: 0o700 });
  if (process.platform !== 'win32') {
    fs.chmodSync(fakeRunner, 0o700);
    fs.chmodSync(fakeCodex, 0o700);
  }

  try {
    // 1. Default backend has zero Phase 4 tools
    const defaultBackend = await startBackend({
      root: workspace,
      write: true,
      bashFull: false
    });
    try {
      const conn = await connectClient(defaultBackend.port, defaultBackend.token);
      try {
        const { tools } = await conn.client.listTools();
        const names = new Set(tools.map(t => t.name));
        for (const optIn of [
          'codex_debate', 'get_codex_debate', 'cancel_codex_debate',
          'run_codex_task', 'apply_job_changes', 'git_publish',
          'run_validation_preset', 'run_workspace_command', 'apply_vm_review_diff',
          'status', 'checkpoint_list', 'get_latest_visual_qa'
        ]) {
          assert.equal(names.has(optIn), false, `${optIn} should not be registered by default`);
        }
      } finally {
        await conn.close();
      }
    } finally {
      await defaultBackend.close();
    }

    // 2. Settings parsers validate schema and workspace isolation
    const debateCfg = {
      version: 1,
      binary: fakeCodex,
      allowedWorkspaces: [workspace],
      defaultModel: 'gpt-5-codex',
      allowedModels: ['gpt-5-codex']
    };
    assert.equal(parseGeminiDebateSettings({ allowedRoots: [workspace] }, debateCfg).defaultModel, 'gpt-5-codex');
    assert.throws(() => parseGeminiDebateSettings({ allowedRoots: [workspace] }, { ...debateCfg, defaultModel: 'other-model' }));

    const taskCfg = {
      version: 1,
      defaultModel: 'gpt-5-codex',
      workspaces: [{ root: workspace, socket: fakeSocket }]
    };
    assert.equal(parseCodexTaskSettings({ allowedRoots: [workspace] }, taskCfg).workspaces.length, 1);

    const execCfg = {
      version: 1,
      runner: fakeRunner,
      presets: [{ id: 'src-check', kind: 'source-check', workspaceRoot: workspace, paths: ['.'] }]
    };
    assert.equal(parseGeminiExecutionSettings({ allowedRoots: [workspace] }, execCfg).presets[0].id, 'src-check');

    // 3. Configured backend registers all Phase 4 + Visual QA tools without conflicts
    const debatePath = path.join(configDir, 'debate.json');
    const taskPath = path.join(configDir, 'tasks.json');
    const execPath = path.join(configDir, 'execution.json');
    writePrivateJson(debatePath, debateCfg);
    writePrivateJson(taskPath, taskCfg);
    writePrivateJson(execPath, execCfg);

    const fullBackend = await startBackend({
      root: workspace,
      write: true,
      bashFull: false,
      visualQa: true,
      codexDebateConfig: debatePath,
      codexTaskConfig: taskPath,
      executionConfig: execPath,
      allowGuestCommand: true
    });
    try {
      const healthRes = await fetch(`http://127.0.0.1:${fullBackend.port}/healthz`, {
        headers: { authorization: `Bearer ${fullBackend.token}` }
      });
      assert.equal(healthRes.status, 200);
      const health = await healthRes.json();
      assert.equal(health.capabilities.codex_debate, true);
      assert.equal(health.capabilities.codex_tasks, true);
      assert.equal(health.capabilities.vm_execution, true);
      assert.equal(health.capabilities.visual_qa, true);
      assert.equal(health.capabilities.visual_qa_engine, undefined);
      assert.equal(health.capabilities.images, undefined);

      const conn = await connectClient(fullBackend.port, fullBackend.token);
      try {
        const { tools } = await conn.client.listTools();
        const names = new Set(tools.map(t => t.name));
        for (const expected of [
          'codex_debate', 'get_codex_debate', 'cancel_codex_debate',
          'run_codex_task', 'apply_job_changes',
          'run_validation_preset', 'run_workspace_command', 'apply_vm_review_diff',
          'visual_qa', 'status', 'workspace_job'
        ]) {
          assert.equal(names.has(expected), true, `Expected ${expected} to be registered`);
        }

        assert.equal(names.has('write'), false);
        assert.equal(names.has('checkpoint_list'), false);
        assert.equal(names.has('get_latest_visual_qa'), false);
        const debateTool = tools.find(t => t.name === 'codex_debate');
        const getDebateTool = tools.find(t => t.name === 'get_codex_debate');
        assert.equal(debateTool.inputSchema.properties.wait_ms.maximum, 45_000);
        assert.equal(getDebateTool.inputSchema.properties.wait_ms.maximum, 45_000);
        assert.match(debateTool.description, /Waits up to 45000 ms by default/);
        assert.match(getDebateTool.description, /Waits up to 45000 ms by default/);
        assert.match(debateTool.inputSchema.properties.wait_ms.description, /defaults to 45000 ms/);

        const applyPatchTool = tools.find(t => t.name === 'apply_patch');
        assert.match(applyPatchTool.description, /expected_sha256: null \(do not omit\)/);
        assert.match(applyPatchTool.inputSchema.properties.changes.description, /"expected_sha256":null/);

        const openTool = tools.find(t => t.name === 'open_workspace');
        assert.match(openTool.inputSchema.properties.read_files.description, /sha256 ready for apply_patch/);

        const visualQaTool = tools.find(t => t.name === 'visual_qa');
        assert.match(visualQaTool.description, /^Run a Visual QA capture preset/);
        for (const prop of ['preset', 'shots', 'routes', 'force_build', 'operation_id']) {
          assert.ok(visualQaTool.inputSchema.properties[prop].description?.length > 10, `Expected description on visual_qa.${prop}`);
        }

        const jobTool = tools.find(t => t.name === 'workspace_job');
        assert.match(jobTool.description, /^Cancel a pending or running/);
        assert.deepEqual(jobTool.inputSchema.properties.action.enum, ['cancel', 'list', 'get']);

        const statusTool = tools.find(t => t.name === 'status');
        assert.deepEqual(statusTool.inputSchema.properties.kind.enum,
          ['visual_qa_latest', 'visual_qa_presets', 'jobs', 'job']);
        assert.equal(statusTool.inputSchema.properties.wait_ms.maximum, 25_000);
        assert.match(statusTool.description, /get_codex_debate/);
        assert.match(statusTool.inputSchema.properties.job_id.description, /get_codex_debate/);

        const opened = await conn.client.callTool({ name: 'open_workspace', arguments: {} });
        assert.equal(opened.isError, undefined);
        const workspaceId = opened.structuredContent.workspace_id;

        const jobsRes = await conn.client.callTool({
          name: 'workspace_job',
          arguments: { workspace_id: workspaceId, action: 'list' }
        });
        assert.equal(jobsRes.isError, undefined);
        assert.deepEqual(jobsRes.structuredContent.jobs, []);
        assert.equal(jobsRes.structuredContent.listing_supported, true);
        assert.deepEqual(jobsRes.structuredContent.listed_job_types, ['visual_qa', 'codex_task']);
        assert.deepEqual(jobsRes.structuredContent.unlisted_job_types, ['vm']);
        const statusRes = await conn.client.callTool({
          name: 'status',
          arguments: { workspace_id: workspaceId, kind: 'jobs' }
        });
        assert.deepEqual(statusRes, jobsRes);
      } finally {
        await conn.close();
      }
    } finally {
      await fullBackend.close();
    }
  } finally {
    fs.rmSync(workspace, { recursive: true, force: true });
    fs.rmSync(configDir, { recursive: true, force: true });
  }
});

test('status registration follows enabled backends and keeps checkpoint-only workspace selection in mixed environments', async () => {
  const workspace = makePrivateDir('fw-status-mixed-');
  const workspaceId = workspaceIdForRoot(workspace);
  const vmJobs = { waitLimit: 0 };
  const checkpointStore = {
    appliesTo: () => true,
    async list(ws, limit, options) {
      assert.equal(ws.id, workspaceId);
      assert.equal(limit, 30);
      assert.equal(options.restrictPaths, true);
      return [];
    }
  };

  async function withClient(options, callback) {
    const server = createFutureWorkerServer({ root: workspace, write: true, bashFull: false, ...options });
    const client = new Client({ name: 'status-optin-test', version: '1.0.0' });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
    try {
      const { tools } = await client.listTools();
      assert.equal(tools.some(t => t.name === 'checkpoint_list' || t.name === 'get_latest_visual_qa'), false);
      await callback(client, tools.find(t => t.name === 'status'), tools);
    } finally {
      await client.close();
      await server.close();
    }
  }

  try {
    await withClient({}, async (_client, status) => assert.equal(status, undefined));
    await withClient({ vmJobs }, async (client, status) => {
      assert.deepEqual(status.inputSchema.properties.kind.enum, ['jobs', 'job']);
      assert.doesNotMatch(status.description, /get_codex_debate/);
      const result = await client.callTool({ name: 'status', arguments: { kind: 'jobs', workspace_id: workspaceId } });
      assert.equal(result.isError, undefined);
      assert.deepEqual(result.structuredContent, {
        workspace_id: workspaceId,
        jobs: [],
        listing_supported: false,
        listed_job_types: [],
        unlisted_job_types: ['vm']
      });
    });
    await withClient({ vmJobs, checkpointStore }, async (client, status, tools) => {
      const checkpointTool = tools.find(t => t.name === 'checkpoint');
      assert.match(checkpointTool.description, /^Preview or apply a rollback/);
      assert.deepEqual(checkpointTool.inputSchema.properties.action.enum, ['restore', 'list']);
      assert.deepEqual(status.inputSchema.properties.kind.enum, ['checkpoints', 'jobs', 'job']);
      assert.equal(status.inputSchema.required.includes('workspace_id'), false);
      const checkpoints = await client.callTool({ name: 'status', arguments: { kind: 'checkpoints', limit: 30 } });
      assert.equal(checkpoints.isError, undefined);
      assert.deepEqual(checkpoints.structuredContent.checkpoints, []);
      const invalidLimit = await client.callTool({
        name: 'status',
        arguments: { kind: 'jobs', workspace_id: workspaceId, limit: 21 }
      });
      assert.equal(invalidLimit.isError, true);
      assert.match(invalidLimit.structuredContent.error, /between 1 and 20/);
      const missingWorkspace = await client.callTool({ name: 'status', arguments: { kind: 'jobs' } });
      assert.equal(missingWorkspace.isError, true);
      assert.match(missingWorkspace.structuredContent.error, /workspace_id is required/);
    });

    // Verify codex_debate and get_codex_debate default to waiting up to waitLimit, while wait_ms=0 returns immediately.
    const waitCalls = [];
    const jobId = 'AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA';
    const mockDebate = {
      waitLimit: 45_000,
      capability: () => ({ enabled: true, available: true }),
      submit: () => ({ job_id: jobId, status: 'running' }),
      get: () => ({ job_id: jobId, status: 'running' }),
      async wait(_ws, id, ms) {
        waitCalls.push({ id, ms });
        return { job_id: id, status: 'succeeded', response: 'Critique complete.' };
      },
      cancel: () => ({ job_id: jobId, status: 'cancelled' })
    };
    await withClient({ codexDebate: mockDebate }, async (client) => {
      const immediate = await client.callTool({
        name: 'codex_debate',
        arguments: {
          workspace_id: workspaceId,
          operation_id: 'debate-immediate-1',
          topic: 'Check wait_ms=0',
          gemini_position: 'Return immediately.',
          snapshot_paths: ['.'],
          wait_ms: 0
        }
      });
      assert.equal(immediate.isError, undefined);
      assert.equal(immediate.structuredContent.status, 'running');
      assert.equal(waitCalls.length, 0);

      const defaulted = await client.callTool({
        name: 'codex_debate',
        arguments: {
          workspace_id: workspaceId,
          operation_id: 'debate-default-1',
          topic: 'Check default wait',
          gemini_position: 'Wait by default.',
          snapshot_paths: ['.']
        }
      });
      assert.equal(defaulted.isError, undefined);
      assert.equal(defaulted.structuredContent.status, 'succeeded');
      assert.deepEqual(waitCalls[0], { id: jobId, ms: 45_000 });

      const pollImmediate = await client.callTool({
        name: 'get_codex_debate',
        arguments: { workspace_id: workspaceId, job_id: jobId, wait_ms: 0 }
      });
      assert.equal(pollImmediate.isError, undefined);
      assert.equal(pollImmediate.structuredContent.status, 'running');
      assert.equal(waitCalls.length, 1);

      const pollDefault = await client.callTool({
        name: 'get_codex_debate',
        arguments: { workspace_id: workspaceId, job_id: jobId }
      });
      assert.equal(pollDefault.isError, undefined);
      assert.equal(pollDefault.structuredContent.status, 'succeeded');
      assert.deepEqual(waitCalls[1], { id: jobId, ms: 45_000 });
    });
  } finally {
    fs.rmSync(workspace, { recursive: true, force: true });
  }
});
