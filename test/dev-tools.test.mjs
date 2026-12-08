import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { realpathSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { startBackend } from '../dist/http.js';

async function withServer(setupOptions, verify) {
  const scratch = await mkdtemp(join(tmpdir(), 'future-worker-dev-'));
  const root = join(scratch, 'app');
  const second = join(scratch, 'lib');
  const checkpointsDir = join(scratch, 'checkpoints');
  try {
    await mkdir(root);
    await mkdir(join(root, 'src'));
    await mkdir(second);
    await writeFile(join(root, 'package.json'), JSON.stringify({ name: 'demo', scripts: { test: 'node -e "process.exit(0)"' } }, null, 2) + '\n');
    await writeFile(join(root, 'src', 'math.ts'), 'export function add(a: number, b: number) {\n  return a + b;\n}\n');
    await writeFile(join(root, 'src', 'index.ts'), 'import { add } from "./math.js";\nexport const total = add(1, 2);\n');
    await writeFile(join(second, 'README.md'), '# Library\n\n## API\n\nHello.\n');

    execFileSync('git', ['init', '-b', 'main'], { cwd: root, stdio: 'ignore' });
    execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: root, stdio: 'ignore' });
    execFileSync('git', ['config', 'user.name', 'Test'], { cwd: root, stdio: 'ignore' });
    execFileSync('git', ['add', '.'], { cwd: root, stdio: 'ignore' });
    execFileSync('git', ['commit', '-m', 'Initial commit'], { cwd: root, stdio: 'ignore' });

    const canonicalRoot = realpathSync.native(root);
    const canonicalSecond = realpathSync.native(second);
    const opts = typeof setupOptions === 'function'
      ? setupOptions({ root: canonicalRoot, second: canonicalSecond, checkpointsDir })
      : { root: canonicalRoot, write: false, bashFull: false, images: false, ...setupOptions };
    const backend = await startBackend(opts);
    const client = new Client({ name: 'future-worker-dev-test', version: '0.1.0' });
    try {
      await client.connect(new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${backend.port}/mcp`), {
        requestInit: { headers: { Authorization: `Bearer ${backend.token}` } }
      }));
      await verify({ client, root: canonicalRoot, second: canonicalSecond, checkpointsDir });
    } finally {
      await client.close();
      await backend.close();
    }
  } finally {
    await rm(scratch, { recursive: true, force: true });
  }
}

function call(client, name, args = {}) {
  return client.callTool({ name, arguments: args });
}

test('batch read, outline mode, inspect_workspace, and multi-workspace selection work', async () => {
  await withServer(({ root, second }) => ({
    root, roots: [root, second], write: false, bashFull: false, images: false
  }), async ({ client }) => {
    const listed = await call(client, 'list_workspaces');
    assert.equal(listed.isError, undefined);
    assert.equal(listed.structuredContent.available_roots.length, 2);

    const app = await call(client, 'open_workspace', { project: 'app', include_tree: true });
    assert.equal(app.isError, undefined);
    const appId = app.structuredContent.workspace_id;

    const batch = await call(client, 'read', {
      workspace_id: appId,
      files: [
        { path: 'src/math.ts', mode: 'outline' },
        { path: 'src/index.ts', start_line: 1, end_line: 2 }
      ]
    });
    assert.equal(batch.isError, undefined);
    assert.equal(batch.structuredContent.files.length, 2);
    assert.match(batch.content[0].text, /export function add/);
    assert.match(batch.content[0].text, /export const total/);

    const analysis = await call(client, 'inspect_workspace', { workspace_id: appId });
    assert.equal(analysis.isError, undefined);
    assert.ok(analysis.structuredContent.languages.includes('typescript'));
    assert.ok(analysis.structuredContent.symbols.some(s => s.name === 'add'));
    assert.ok(analysis.structuredContent.relationships.some(r => r.from === 'src/index.ts' && r.to === 'src/math.ts'));
  });
});

test('apply_patch, git status/diff/log/impact, and checkpoint list/restore work end-to-end', async () => {
  await withServer(({ root, checkpointsDir }) => ({
    root, write: true, bashFull: false, images: false,
    checkpoints: [{ root, directory: checkpointsDir }],
    checkpointRestoreRoots: [root]
  }), async ({ client, root }) => {
    const listed = await call(client, 'list_workspaces');
    const workspace_id = listed.structuredContent.available_roots[0].workspace_id;

    const batch = await call(client, 'read', {
      workspace_id,
      files: [{ path: 'src/math.ts' }, { path: 'src/index.ts' }]
    });
    const [mathFile, indexFile] = batch.structuredContent.files;

    const patched = await call(client, 'apply_patch', {
      workspace_id,
      changes: [
        {
          path: 'src/math.ts',
          expected_sha256: mathFile.sha256,
          edits: [{ old_text: 'return a + b;', new_text: 'return a + b + 1;' }]
        },
        {
          path: 'src/index.ts',
          expected_sha256: indexFile.sha256,
          edits: [{ old_text: 'add(1, 2)', new_text: 'add(2, 3)' }]
        }
      ]
    });
    assert.equal(patched.isError, undefined);
    assert.match(patched.structuredContent.checkpoint_id, /^cp_[a-f0-9]{24}$/);
    assert.match(await readFile(join(root, 'src', 'math.ts'), 'utf8'), /a \+ b \+ 1/);

    const git = await call(client, 'git', { workspace_id, include: ['status', 'diff', 'log', 'impact'] });
    assert.equal(git.isError, undefined);
    assert.match(git.content[0].text, /src\/math\.ts/);
    assert.match(git.content[0].text, /Initial commit/);

    const cpList = await call(client, 'checkpoint_list', { workspace_id });
    assert.equal(cpList.isError, undefined);
    assert.equal(cpList.structuredContent.checkpoints.length, 1);
    const cpId = cpList.structuredContent.checkpoints[0].checkpoint_id;

    const preview = await call(client, 'checkpoint_restore', { workspace_id, checkpoint_id: cpId, dry_run: true });
    assert.equal(preview.isError, undefined);
    assert.equal(preview.structuredContent.dry_run, true);
    assert.match(preview.structuredContent.fingerprint, /^[a-f0-9]{64}$/);

    const restored = await call(client, 'checkpoint_restore', {
      workspace_id,
      checkpoint_id: cpId,
      dry_run: false,
      preview_fingerprint: preview.structuredContent.fingerprint
    });
    assert.equal(restored.isError, undefined);
    assert.equal(await readFile(join(root, 'src', 'math.ts'), 'utf8'), 'export function add(a: number, b: number) {\n  return a + b;\n}\n');
  });
});

test('safe bash allows allowlisted commands and blocks arbitrary shell commands', async () => {
  await withServer(({ root }) => ({
    root, write: true, bashMode: 'safe', bashFull: false, images: false
  }), async ({ client }) => {
    const listed = await call(client, 'list_workspaces');
    const workspace_id = listed.structuredContent.available_roots[0].workspace_id;

    const allowed = await call(client, 'bash', { workspace_id, command: 'npm test' });
    assert.equal(allowed.isError, undefined);
    assert.equal(allowed.structuredContent.exitCode, 0);

    const blocked = await call(client, 'bash', { workspace_id, command: 'echo hi && pwd' });
    assert.equal(blocked.isError, true);
  });
});
