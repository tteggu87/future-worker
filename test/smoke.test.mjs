import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { realpathSync } from 'node:fs';
import { access, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { startBackend } from '../dist/http.js';

const readTools = ['git', 'inspect_workspace', 'list_workspaces', 'open_workspace', 'read', 'search', 'tree'];
const writeTools = ['apply_patch'];
const pixel = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aF9sAAAAASUVORK5CYII=',
  'base64'
);
const webp = Buffer.from('UklGRh4AAABXRUJQVlA4TBEAAAAvAQAAAAdQxmpXq/+BiOh/AAA=', 'base64');

async function withWorkspace(options, verify) {
  const temporary = await mkdtemp(join(tmpdir(), 'future-worker-smoke-'));
  const root = join(temporary, 'project');
  try {
    await mkdir(root);
    await writeFile(join(root, 'sample.txt'), 'first sample\n');
    await writeFile(join(root, '.env'), 'blocked fixture content\n');
    await writeFile(join(root, 'pixel.png'), pixel);
    await writeFile(join(root, 'sample.webp'), webp);
    const outside = join(temporary, 'outside');
    await mkdir(outside);
    await writeFile(join(outside, 'outside.txt'), 'outside fixture content\n');
    await symlink(outside, join(root, 'outside-link'), process.platform === 'win32' ? 'junction' : 'dir');
    const canonicalRoot = realpathSync.native(root);
    const backend = await startBackend({ root: canonicalRoot, write: false, bashFull: false, ...options });
    const endpoint = new URL(`http://127.0.0.1:${backend.port}/mcp`);
    const client = new Client({ name: 'future-worker-smoke', version: '0.1.0' });
    try {
      await client.connect(new StreamableHTTPClientTransport(endpoint, {
        requestInit: { headers: { Authorization: `Bearer ${backend.token}` } }
      }));
      await verify({ endpoint, client, root: canonicalRoot });
    } finally {
      try {
        await client.close();
      } finally {
        await backend.close();
      }
    }
  } finally {
    await rm(temporary, { recursive: true, force: true });
  }
}

function call(client, name, args = {}) {
  return client.callTool({ name, arguments: args });
}

async function workspaceId(client) {
  const result = await call(client, 'list_workspaces');
  assert.equal(result.isError, undefined);
  assert.equal(result.structuredContent.available_roots.length, 1);
  const id = result.structuredContent.available_roots[0].workspace_id;
  assert.equal(typeof id, 'string');
  return id;
}

async function toolNames(client) {
  return (await client.listTools()).tools.map(tool => tool.name).sort();
}

async function assertDenied(client, name, args) {
  const result = await call(client, name, args);
  assert.equal(result.isError, true, `${name} unexpectedly succeeded for ${JSON.stringify(args)}`);
}

test('read-only workspace requires a bearer token and blocks private paths', async () => {
  await withWorkspace({}, async ({ endpoint, client, root }) => {
    for (const authorization of [undefined, 'Bearer invalid-test-token']) {
      const response = await fetch(endpoint, {
        method: 'POST',
        headers: {
          Accept: 'application/json, text/event-stream',
          'Content-Type': 'application/json',
          ...(authorization ? { Authorization: authorization } : {})
        },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} })
      });
      try {
        assert.equal(response.status, 401);
      } finally {
        await response.body?.cancel();
      }
    }

    assert.deepEqual(await toolNames(client), readTools);
    const workspace_id = await workspaceId(client);
    const project = await call(client, 'open_workspace', { workspace_id });
    assert.equal(project.structuredContent.workspace_id, workspace_id);
    assert.equal(project.structuredContent.write_access, false);
    const tree = await call(client, 'tree', { workspace_id });
    assert.match(tree.content[0].text, /sample\.txt/);
    assert.doesNotMatch(tree.content[0].text, /\.env/);
    const read = await call(client, 'read', { workspace_id, path: 'sample.txt' });
    assert.equal(read.isError, undefined);
    assert.match(read.content[0].text, /first sample/);
    assert.match(read.structuredContent.sha256, /^[0-9a-f]{64}$/);
    assert.equal(JSON.stringify(read).includes(root), false);

    const search = await call(client, 'search', { workspace_id, query: 'first sample' });
    assert.equal(search.isError, undefined);
    assert.match(search.content[0].text, /sample\.txt/);

    for (const path of ['.env', '../outside.txt', 'outside-link.txt']) {
      await assertDenied(client, 'read', { workspace_id, path });
    }
    await assertDenied(client, 'read', { workspace_id: 'unknown-test-workspace', path: 'sample.txt' });
  });
});

test('write tools require explicit opt-in and native image tools are unavailable', async () => {
  await withWorkspace({ write: true }, async ({ client }) => {
    const names = await toolNames(client);
    assert.deepEqual(names, [...readTools, ...writeTools].sort());
    assert.equal(names.includes('view_image'), false);
    assert.equal(names.includes('inspect_image'), false);
  });
});

test('writable workspace rejects stale edits and supports full Bash', async () => {
  await withWorkspace({ write: true, bashFull: true }, async ({ client, root }) => {
    assert.deepEqual(await toolNames(client), [...readTools, ...writeTools, 'bash', 'status', 'workspace_job'].sort());
    const workspace_id = await workspaceId(client);
    const read = await call(client, 'read', { workspace_id, path: 'sample.txt' });
    const patchArguments = {
      workspace_id,
      changes: [{
        path: 'sample.txt',
        expected_sha256: read.structuredContent.sha256,
        edits: [{ old_text: 'first', new_text: 'second' }]
      }]
    };
    const patched = await call(client, 'apply_patch', patchArguments);
    assert.equal(patched.isError, undefined);
    assert.equal(await readFile(join(root, 'sample.txt'), 'utf8'), 'second sample\n');
    await assertDenied(client, 'apply_patch', patchArguments);
    await assertDenied(client, 'apply_patch', {
      workspace_id,
      changes: [{
        path: 'outside-link/outside.txt',
        expected_sha256: read.structuredContent.sha256,
        edits: [{ old_text: 'first', new_text: 'second' }]
      }]
    });

    const createArgs = {
      workspace_id,
      changes: [{ path: 'nested/new.txt', expected_sha256: null, content: 'new sample\n' }]
    };
    const created = await call(client, 'apply_patch', createArgs);
    assert.equal(created.isError, undefined);
    assert.equal(created.structuredContent.files[0].status, 'created');
    assert.equal(await readFile(join(root, 'nested', 'new.txt'), 'utf8'), 'new sample\n');
    // Re-creating an existing file with expected_sha256: null must fail.
    await assertDenied(client, 'apply_patch', {
      workspace_id,
      changes: [{ path: 'nested/new.txt', expected_sha256: null, content: 'unexpected overwrite\n' }]
    });
    assert.equal(await readFile(join(root, 'nested', 'new.txt'), 'utf8'), 'new sample\n');
    // Reject edits with null SHA, or both edits and content, or neither.
    await assertDenied(client, 'apply_patch', {
      workspace_id,
      changes: [{ path: 'another.txt', expected_sha256: null, edits: [{ old_text: 'a', new_text: 'b' }] }]
    });
    await assertDenied(client, 'apply_patch', {
      workspace_id,
      changes: [{
        path: 'nested/new.txt',
        expected_sha256: created.structuredContent.files[0].sha256_after,
        content: 'both\n',
        edits: [{ old_text: 'new', new_text: 'both' }]
      }]
    });
    await assertDenied(client, 'apply_patch', {
      workspace_id,
      changes: [{ path: 'nested/new.txt', expected_sha256: created.structuredContent.files[0].sha256_after }]
    });
    // Full replacement + partial edit + new file creation in one atomic batch.
    const mixed = await call(client, 'apply_patch', {
      workspace_id,
      changes: [
        { path: 'nested/new.txt', expected_sha256: created.structuredContent.files[0].sha256_after, content: 'updated sample\n' },
        { path: 'sample.txt', expected_sha256: patched.structuredContent.files[0].sha256_after, edits: [{ old_text: 'second', new_text: 'third' }] },
        { path: 'empty.txt', expected_sha256: null, content: '' }
      ]
    });
    assert.equal(mixed.isError, undefined);
    assert.deepEqual(mixed.structuredContent.files.map(f => [f.path, f.status]), [
      ['nested/new.txt', 'updated'],
      ['sample.txt', 'updated'],
      ['empty.txt', 'created']
    ]);
    assert.equal(await readFile(join(root, 'nested', 'new.txt'), 'utf8'), 'updated sample\n');
    assert.equal(await readFile(join(root, 'sample.txt'), 'utf8'), 'third sample\n');
    assert.equal(await readFile(join(root, 'empty.txt'), 'utf8'), '');
    // Stale full replacement must fail.
    await assertDenied(client, 'apply_patch', {
      workspace_id,
      changes: [{ path: 'nested/new.txt', expected_sha256: created.structuredContent.files[0].sha256_after, content: 'stale\n' }]
    });

    const bash = await call(client, 'bash', { workspace_id, command: 'printf future-worker-full-bash' });
    assert.equal(bash.isError, undefined);
    assert.equal(bash.structuredContent.exitCode, 0);
    assert.equal(bash.structuredContent.stdout, 'future-worker-full-bash');
    // Full Bash batch execution runs ordered shell commands and stops after first failure.
    const batchOk = await call(client, 'bash', {
      workspace_id,
      commands: ['printf step-1', 'echo step-2 | cat']
    });
    assert.equal(batchOk.isError, undefined);
    assert.equal(batchOk.structuredContent.status, 'ok');
    assert.deepEqual(batchOk.structuredContent.results.map(r => [r.status, r.exit_code]), [['ok', 0], ['ok', 0]]);
    assert.match(batchOk.structuredContent.results[1].stdout, /step-2/);

    const batchStop = await call(client, 'bash', {
      workspace_id,
      commands: ['printf before-fail', 'exit 7', 'printf should-skip']
    });
    assert.equal(batchStop.isError, undefined);
    assert.equal(batchStop.structuredContent.status, 'failed');
    assert.deepEqual(batchStop.structuredContent.results.map(r => [r.status, r.exit_code]), [
      ['ok', 0],
      ['failed', 7],
      ['skipped', null]
    ]);
    await assertDenied(client, 'bash', { workspace_id, command: 'pwd', commands: ['pwd'] });
    await assertDenied(client, 'bash', { workspace_id, cwd: '..', command: 'pwd' });
  });
});


test('the CLI rejects OAuth state nested inside a case alias of the workspace', async (testContext) => {
  const scratch = await mkdtemp(join(tmpdir(), 'future-worker-case-'));
  try {
    const workspace = join(scratch, 'Workspace');
    await mkdir(workspace);
    const alias = join(scratch, 'workspace');
    if (!(await access(alias).then(() => true, () => false))) {
      testContext.skip('Case-sensitive filesystem');
      return;
    }
    const state = join(alias, 'private-state');
    const cli = fileURLToPath(new URL('../bin/future-worker.mjs', import.meta.url));
    assert.throws(() => execFileSync(process.execPath, [cli, 'serve', '--workspace', workspace,
      '--origin', 'https://worker.example.test', '--state-dir', state], { timeout: 3_000, stdio: 'pipe' }),
    /workspace and OAuth state directory must be separate/);
    await assert.rejects(access(state), { code: 'ENOENT' });
  } finally {
    await rm(scratch, { recursive: true, force: true });
  }
});
