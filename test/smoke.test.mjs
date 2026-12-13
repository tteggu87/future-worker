import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { realpathSync } from 'node:fs';
import { access, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { startBackend } from '../dist/http.js';

const readTools = ['git', 'inspect_workspace', 'list_workspaces', 'open_workspace', 'read', 'search', 'tree', 'workspace_snapshot'];
const writeTools = ['apply_patch', 'edit', 'write'];
const imageTools = ['inspect_image', 'view_image'];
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
    const backend = await startBackend({ root: canonicalRoot, write: false, bashFull: false, images: false, ...options });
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

test('each capability appears only when explicitly enabled', async () => {
  for (const [options, extraTools] of [
    [{ write: true }, writeTools],
    [{ images: true }, imageTools]
  ]) {
    await withWorkspace(options, async ({ client }) => {
      assert.deepEqual(await toolNames(client), [...readTools, ...extraTools].sort());
    });
  }
});

test('writable workspace rejects stale edits and supports full Bash and image bytes', async () => {
  await withWorkspace({ write: true, bashFull: true, images: true }, async ({ client, root }) => {
    assert.deepEqual(await toolNames(client), [...readTools, ...writeTools, ...imageTools, 'bash'].sort());
    const workspace_id = await workspaceId(client);
    const read = await call(client, 'read', { workspace_id, path: 'sample.txt' });
    const editArguments = {
      workspace_id,
      path: 'sample.txt',
      old_text: 'first',
      new_text: 'second',
      expected_sha256: read.structuredContent.sha256
    };
    const edit = await call(client, 'edit', editArguments);
    assert.equal(edit.isError, undefined);
    assert.equal(await readFile(join(root, 'sample.txt'), 'utf8'), 'second sample\n');
    await assertDenied(client, 'edit', editArguments);
    await assertDenied(client, 'edit', { ...editArguments, path: 'outside-link/outside.txt' });

    const file = { workspace_id, path: 'new.txt', content: 'new sample\n' };
    const created = await call(client, 'write', file);
    assert.equal(created.isError, undefined);
    assert.equal(await readFile(join(root, 'new.txt'), 'utf8'), file.content);
    await assertDenied(client, 'write', { ...file, content: 'unexpected overwrite\n' });
    assert.equal(await readFile(join(root, 'new.txt'), 'utf8'), file.content);
    const updated = { ...file, expected_sha256: created.structuredContent.sha256, content: 'updated sample\n' };
    assert.equal((await call(client, 'write', updated)).isError, undefined);
    assert.equal(await readFile(join(root, 'new.txt'), 'utf8'), updated.content);
    await assertDenied(client, 'write', updated);

    const bash = await call(client, 'bash', { workspace_id, command: 'printf future-worker-full-bash' });
    assert.equal(bash.isError, undefined);
    assert.equal(bash.structuredContent.exitCode, 0);
    assert.equal(bash.structuredContent.stdout, 'future-worker-full-bash');
    await assertDenied(client, 'bash', { workspace_id, cwd: '..', command: 'pwd' });

    const image = await call(client, 'view_image', {
      images: ['pixel.png', 'sample.webp'].map(path => ({ workspace_id, path }))
    });
    const blocks = image.content.filter(item => item.type === 'image');
    assert.equal(image.isError, undefined);
    assert.deepEqual(blocks.map(block => block.mimeType), ['image/png', 'image/webp']);
    assert.deepEqual(blocks.map(block => Buffer.from(block.data, 'base64')), [pixel, webp]);
    const inspected = await call(client, 'inspect_image', { workspace_id, path: 'pixel.png' });
    assert.equal(inspected.isError, undefined);
    assert.match(inspected.content[0].text, /pixel\.png.*1×1/);
    assert.equal(inspected.structuredContent.sha256, createHash('sha256').update(pixel).digest('hex'));
    await assertDenied(client, 'view_image', { workspace_id, path: '../outside.txt' });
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

test('after a workspace change image batches use per-item IDs, including for a single remaining project', async () => {
  await withWorkspace({ images: true, requireWorkspaceId: true }, async ({ client }) => {
    const workspace_id = await workspaceId(client);
    const path = 'pixel.png';
    await assertDenied(client, 'view_image', { path });
    await assertDenied(client, 'view_image', { images: [{ path }] });
    await assertDenied(client, 'view_image', { images: [{ path, workspace_id: 'removed' }] });
    const view = await call(client, 'view_image', { images: [{ path, workspace_id }] });
    assert.ok(!view.isError);
    assert.equal(view.structuredContent.workspace_id, workspace_id);
  });
});
