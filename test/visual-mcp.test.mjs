import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { realpathSync } from 'node:fs';
import { access, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { createFutureWorkerServer } from '../dist/mcp.js';

const allowedTools = ['get_latest_visual_qa', 'run_visual_qa'];
const fixture = {
  run_id: 'fixture-run', status: 'failed', folder_url: 'https://drive.google.com/drive/folders/fixture',
  images: [{ file_name: 'desktop.webp', sha256: 'a'.repeat(64), url: 'https://drive.google.com/file/d/fixture/view' }]
};

async function usingProject(body) {
  const tmp = await mkdtemp(path.join(tmpdir(), 'future-worker-visual-mcp-'));
  try { await body(realpathSync.native(tmp)); }
  finally { await rm(tmp, { recursive: true, force: true }); }
}

test('Visual QA tools return Drive links as text and remain opt-in', async () => usingProject(async root => {
  const operations = [];
  let published = false;
  const visualQa = {
    async submit(operationId, waitMs) {
      operations.push(operationId);
      if (!waitMs) return { status: 'running', operation_id: operationId };
      published = true;
      return fixture;
    },
    async latest() { return published ? fixture : null; },
    async close() {}
  };
  const readOnly = { root, images: false, write: false, bashFull: false };
  assert.throws(() => createFutureWorkerServer({ ...readOnly, visualQa }), /requires write and full Bash/);
  for (const enabled of [false, true]) {
    const server = createFutureWorkerServer(enabled ? { ...readOnly, write: true, bashFull: true, visualQa } : readOnly);
    const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: 'visual-mcp-test', version: '1' });
    await server.connect(serverSide);
    await client.connect(clientSide);
    try {
      const names = (await client.listTools()).tools.map(tool => tool.name);
      assert.deepEqual(names.filter(name => allowedTools.includes(name)).sort(), enabled ? allowedTools : []);
      if (!enabled) continue;
      assert.equal(names.includes('view_image'), false);
      const noRun = await client.callTool({ name: 'get_latest_visual_qa', arguments: {} });
      assert.equal(noRun.structuredContent.published, false);
      const invalidWorkspace = await client.callTool({ name: 'run_visual_qa', arguments: { workspace_id: 'unknown', operation_id: 'first-check' } });
      assert.equal(invalidWorkspace.isError, true);
      assert.deepEqual(operations, []);
      const pending = await client.callTool({ name: 'run_visual_qa', arguments: { operation_id: 'first-check', wait_ms: 0 } });
      assert.deepEqual(pending.structuredContent, { status: 'running', operation_id: 'first-check' });
      const run = await client.callTool({ name: 'run_visual_qa', arguments: { operation_id: 'first-check' } });
      assert.equal(run.structuredContent.run_id, fixture.run_id);
      assert.match(run.content[0].text, /Capture check: failed/);
      assert.ok(run.content[0].text.includes(fixture.images[0].url));
      assert.equal(run.content.length, 1);
      const latest = await client.callTool({ name: 'get_latest_visual_qa', arguments: {} });
      assert.deepEqual(latest.structuredContent, run.structuredContent);
      assert.deepEqual(operations, ['first-check', 'first-check']);
    } finally {
      await client.close();
      await server.close();
    }
  }
}));

test('the launcher refuses Visual QA without full script permission before creating OAuth state', async () => usingProject(async root => {
  const stateDir = path.join(path.dirname(root), `${path.basename(root)}-state`);
  const cli = fileURLToPath(new URL('../bin/future-worker.mjs', import.meta.url));
  assert.throws(() => execFileSync(process.execPath, [cli, 'serve', '--workspace', root, '--origin', 'https://worker.example.test',
    '--state-dir', stateDir, '--visual-qa-config', path.join(root, 'visual.json')], { stdio: 'pipe' }), /Visual QA runs workspace scripts/);
  await assert.rejects(access(stateDir), { code: 'ENOENT' });
}));


test('invalid Drive settings do not bind a new OAuth state directory', { skip: process.platform === 'win32' }, async () => usingProject(async root => {
  const workspace = path.join(root, 'project');
  const privateConfig = path.join(root, 'visual-config');
  const stateDir = path.join(root, 'oauth');
  await mkdir(workspace);
  await mkdir(privateConfig, { mode: 0o700 });
  const rclone = path.join(privateConfig, 'rclone.conf');
  await writeFile(rclone, '# fixture\n', { mode: 0o600 });
  const filename = path.join(privateConfig, 'visual-qa.json');
  await writeFile(filename, JSON.stringify({ project: 'demo', preset: 'browser', capture_script: 'check:visual',
    drive: { remote: 'gdrive:Invalid Path', folder_id: 'fixture_root', config: rclone }
  }), { mode: 0o600 });
  const cli = fileURLToPath(new URL('../bin/future-worker.mjs', import.meta.url));
  assert.throws(() => execFileSync(process.execPath, [cli, 'serve', '--workspace', workspace, '--origin', 'https://worker.example.test',
    '--state-dir', stateDir, '--write', '--bash-full', '--visual-qa-config', filename], { stdio: 'pipe' }), /Invalid Google Drive remote/);
  await assert.rejects(access(path.join(stateDir, 'instance.json')), { code: 'ENOENT' });
}));
