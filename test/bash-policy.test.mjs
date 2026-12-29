import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import fs from 'node:fs';
import { realpathSync } from 'node:fs';
import { chmod, mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import net from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { startBackend } from '../dist/http.js';
import { writeRuntimeBashPolicy } from '../dist/runtimePolicy.js';

function makePrivateDir(prefix) {
  const dir = fs.mkdtempSync(path.join(tmpdir(), prefix));
  if (process.platform !== 'win32') fs.chmodSync(dir, 0o700);
  return realpathSync.native(dir);
}

async function freePort() {
  const server = net.createServer();
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const port = server.address().port;
  await new Promise(resolve => server.close(resolve));
  return port;
}

async function connectClient(port, token) {
  const client = new Client({ name: 'test-bash-policy', version: '1.0.0' });
  await client.connect(new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${port}/mcp`), {
    requestInit: { headers: { authorization: `Bearer ${token}` } }
  }));
  return client;
}

async function readHealth(port, token) {
  const res = await fetch(`http://127.0.0.1:${port}/healthz`, {
    headers: { authorization: `Bearer ${token}` }
  });
  assert.equal(res.status, 200);
  return res.json();
}

test('bash-policy switches off -> safe -> full -> off without restarting backend', async () => {
  const workspace = makePrivateDir('fw-bash-policy-ws-');
  const privateDir = makePrivateDir('fw-bash-policy-cfg-');
  const policyPath = path.join(privateDir, 'bash-policy.json');
  try {
    await writeFile(path.join(workspace, 'package.json'), JSON.stringify({
      name: 'policy-demo',
      scripts: { test: 'node -e "process.exit(0)"' }
    }) + '\n');
    writeRuntimeBashPolicy(policyPath, 'off');

    const backend = await startBackend({
      root: workspace,
      write: true,
      bashMode: 'off',
      bashFull: false,
      bashPolicyPath: policyPath
    });
    const client = await connectClient(backend.port, backend.token);
    try {
      const opened = await client.callTool({ name: 'open_workspace', arguments: {} });
      const workspaceId = opened.structuredContent.workspace_id;

      // 1. Starts off
      let health = await readHealth(backend.port, backend.token);
      assert.equal(health.capabilities.bash_mode, 'off');
      assert.equal(health.capabilities.bash_policy, true);
      let tools = new Set((await client.listTools()).tools.map(t => t.name));
      assert.equal(tools.has('bash'), false);

      // 2. Switch to safe
      writeRuntimeBashPolicy(policyPath, 'safe');
      health = await readHealth(backend.port, backend.token);
      assert.equal(health.capabilities.bash_mode, 'safe');
      tools = new Set((await client.listTools()).tools.map(t => t.name));
      assert.equal(tools.has('bash'), true);
      const safeOpen = await client.callTool({ name: 'open_workspace', arguments: { workspace_id: workspaceId } });
      assert.equal(safeOpen.structuredContent.bash_mode, 'safe');
      assert.equal(safeOpen.structuredContent.capabilities.bash.mode, 'safe');
      const allowedSafe = await client.callTool({ name: 'bash', arguments: { workspace_id: workspaceId, command: 'npm test' } });
      assert.equal(allowedSafe.isError, undefined);
      const allowedSafeBatch = await client.callTool({ name: 'bash', arguments: { workspace_id: workspaceId, commands: ['node --version', 'npm test'] } });
      assert.equal(allowedSafeBatch.isError, undefined);
      assert.equal(allowedSafeBatch.structuredContent.status, 'ok');
      const blockedSafe = await client.callTool({ name: 'bash', arguments: { workspace_id: workspaceId, command: 'echo hi && pwd' } });
      assert.equal(blockedSafe.isError, true);
      const blockedSafeBatch = await client.callTool({ name: 'bash', arguments: { workspace_id: workspaceId, commands: ['node --version', 'echo hi && pwd'] } });
      assert.equal(blockedSafeBatch.isError, true);

      // 3. Switch to full without restart
      writeRuntimeBashPolicy(policyPath, 'full');
      health = await readHealth(backend.port, backend.token);
      assert.equal(health.capabilities.bash_mode, 'full');
      const fullOpen = await client.callTool({ name: 'open_workspace', arguments: { workspace_id: workspaceId } });
      assert.equal(fullOpen.structuredContent.bash_mode, 'full');
      assert.equal(fullOpen.structuredContent.capabilities.bash.mode, 'full');
      const allowedFull = await client.callTool({ name: 'bash', arguments: { workspace_id: workspaceId, command: 'echo hi && pwd' } });
      assert.equal(allowedFull.isError, undefined);
      assert.match(allowedFull.content[0].text, /hi/);
      const allowedFullBatch = await client.callTool({
        name: 'bash',
        arguments: { workspace_id: workspaceId, commands: ['echo batch-1 && echo batch-2', 'printf done'] }
      });
      assert.equal(allowedFullBatch.isError, undefined);
      assert.equal(allowedFullBatch.structuredContent.status, 'ok');
      assert.match(allowedFullBatch.structuredContent.results[0].stdout, /batch-2/);
      assert.equal(allowedFullBatch.structuredContent.results[1].stdout, 'done');

      // 4. Switch back to off
      writeRuntimeBashPolicy(policyPath, 'off');
      health = await readHealth(backend.port, backend.token);
      assert.equal(health.capabilities.bash_mode, 'off');
      tools = new Set((await client.listTools()).tools.map(t => t.name));
      assert.equal(tools.has('bash'), false);
    } finally {
      await client.close();
      await backend.close();
    }
  } finally {
    await rm(workspace, { recursive: true, force: true });
    await rm(privateDir, { recursive: true, force: true });
  }
});

test('bash-policy fails closed and enforces path and write boundaries', async () => {
  const workspace = makePrivateDir('fw-bash-policy-sec-ws-');
  const privateDir = makePrivateDir('fw-bash-policy-sec-cfg-');
  const policyPath = path.join(privateDir, 'bash-policy.json');
  try {
    // Path inside workspace is rejected at startup
    await assert.rejects(() => startBackend({
      root: workspace,
      write: true,
      bashMode: 'off',
      bashFull: false,
      bashPolicyPath: path.join(workspace, 'bash-policy.json')
    }), /outside all allowed workspace roots/);

    // Read-only server clamps to off even when policy file says full
    writeRuntimeBashPolicy(policyPath, 'full');
    const roBackend = await startBackend({
      root: workspace,
      write: false,
      bashMode: 'off',
      bashFull: false,
      bashPolicyPath: policyPath
    });
    try {
      const health = await readHealth(roBackend.port, roBackend.token);
      assert.equal(health.capabilities.bash_mode, 'off');
    } finally {
      await roBackend.close();
    }

    // Writable backend with fallback safe mode
    await rm(policyPath, { force: true });
    const rwBackend = await startBackend({
      root: workspace,
      write: true,
      bashMode: 'safe',
      bashFull: false,
      bashPolicyPath: policyPath
    });
    try {
      // Missing policy file falls back to startup bashMode
      assert.equal((await readHealth(rwBackend.port, rwBackend.token)).capabilities.bash_mode, 'safe');

      // Invalid JSON fails closed to off
      await writeFile(policyPath, '{bad json', { mode: 0o600 });
      if (process.platform !== 'win32') await chmod(policyPath, 0o600);
      assert.equal((await readHealth(rwBackend.port, rwBackend.token)).capabilities.bash_mode, 'off');

      // Invalid bashMode fails closed to off
      await writeFile(policyPath, JSON.stringify({ version: 1, bashMode: 'root' }), { mode: 0o600 });
      if (process.platform !== 'win32') await chmod(policyPath, 0o600);
      assert.equal((await readHealth(rwBackend.port, rwBackend.token)).capabilities.bash_mode, 'off');

      if (process.platform !== 'win32') {
        // World-readable file (0644) fails closed to off
        writeRuntimeBashPolicy(policyPath, 'full');
        await chmod(policyPath, 0o644);
        assert.equal((await readHealth(rwBackend.port, rwBackend.token)).capabilities.bash_mode, 'off');

        // Symlink fails closed to off
        const realTarget = path.join(privateDir, 'real-policy.json');
        writeRuntimeBashPolicy(realTarget, 'full');
        await rm(policyPath, { force: true });
        await symlink(realTarget, policyPath);
        assert.equal((await readHealth(rwBackend.port, rwBackend.token)).capabilities.bash_mode, 'off');
      }
    } finally {
      await rwBackend.close();
    }
  } finally {
    await rm(workspace, { recursive: true, force: true });
    await rm(privateDir, { recursive: true, force: true });
  }
});

test('CLI preserves existing OAuth state binding when attaching --bash-policy', async () => {
  const scratch = await mkdtemp(path.join(tmpdir(), 'fw-bash-policy-cli-'));
  const workspace = path.join(scratch, 'project');
  const stateDir = process.platform === 'win32'
    ? path.join(process.env.LOCALAPPDATA, 'FutureWorker-BashPolicyTest-' + randomUUID())
    : path.join(scratch, 'state');
  const cfgDir = path.join(scratch, 'cfg');
  const policyPath = path.join(cfgDir, 'bash-policy.json');
  const cli = fileURLToPath(new URL('../bin/future-worker.mjs', import.meta.url));
  await mkdir(workspace, { mode: 0o700 });
  await mkdir(cfgDir, { mode: 0o700 });
  writeRuntimeBashPolicy(policyPath, 'full');

  async function startCli(extraArgs) {
    const port = await freePort();
    const child = spawn(process.execPath, [
      cli, 'serve', '--workspace', workspace, '--origin', 'https://worker.example.test',
      '--port', String(port), '--state-dir', stateDir, '--write', ...extraArgs
    ], { stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', chunk => { stdout += chunk.toString(); });
    child.stderr.on('data', chunk => { stderr += chunk.toString(); });
    await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`CLI timed out. stderr=${stderr}`)), 10_000);
      const onData = () => {
        if (stdout.includes('Gemini MCP URL')) {
          clearTimeout(timer);
          resolve();
        }
      };
      child.stdout.on('data', onData);
      child.once('exit', (code) => {
        clearTimeout(timer);
        reject(new Error(`CLI exited early (${code}). stderr=${stderr}`));
      });
    });
    const exited = once(child, 'exit');
    child.kill('SIGTERM');
    await exited;
  }

  try {
    await startCli([]);
    await startCli(['--bash-policy', policyPath]);
  } finally {
    await rm(stateDir, { recursive: true, force: true, maxRetries: 3 });
    await rm(scratch, { recursive: true, force: true, maxRetries: 3 });
  }
});
