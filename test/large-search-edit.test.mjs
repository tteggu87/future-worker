import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { startBackend } from '../dist/http.js';

const digest = value => createHash('sha256').update(value).digest('hex');
const row = '.'.repeat(254) + '\r\n';

async function fixture(t, files) {
  const previous = process.env.FUTURE_WORKER_MAX_READ_SCAN_BYTES;
  delete process.env.FUTURE_WORKER_MAX_READ_SCAN_BYTES;
  const temp = await realpath(await mkdtemp(join(tmpdir(), 'fw-large-edit-')));
  const root = join(temp, 'project');
  const client = new Client({ name: 'large-search-edit', version: '1' });
  let backend;
  t.after(async () => {
    if (previous !== undefined) process.env.FUTURE_WORKER_MAX_READ_SCAN_BYTES = previous;
    await client.close();
    await backend?.close();
    await rm(temp, { recursive: true, force: true });
  });
  await mkdir(root);
  for (const [path, text] of Object.entries(files)) await writeFile(join(root, path), text);
  backend = await startBackend({ root, write: true, bashFull: false,
    checkpoints: [{ root, directory: join(temp, 'journal') }], checkpointRestoreRoots: [root] });
  await client.connect(new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${backend.port}/mcp`), {
    requestInit: { headers: { Authorization: `Bearer ${backend.token}` } }
  }));
  const workspace_id = (await client.callTool({ name: 'list_workspaces' })).structuredContent.available_roots[0].workspace_id;
  const call = (name, args) => client.callTool({ name, arguments: { workspace_id, ...args } });
  const ok = async (name, args) => {
    const result = await call(name, args);
    assert.ok(!result.isError, result.content[0].text);
    return result;
  };
  const check = async (path, expected) => assert.ok((await readFile(join(root, path))).equals(Buffer.from(expected)), path);
  return { call, ok, check };
}

test('large-file search finds deep Unicode hits and masks secrets before clipping', async t => {
  const path = 'large.txt';
  const query = '찾았다🙂';
  const content = row.repeat(24_576) + '.'.repeat(12_000) + ' Authorization: Bearer fixtureCredential123456 ' + query + '\n';
  const { ok, call } = await fixture(t, { [path]: content, '.env': query + ' private' });
  for (const scope of [{ include_hidden: true }, { path }]) {
    const result = await ok('search', { query, ...scope });
    const { matches } = result.structuredContent;
    assert.deepEqual(matches.map(m => [m.path, m.line]), [[path, 24_577]]);
    assert.ok(matches[0].text.includes(query) && result.content[0].text.includes(query));
    assert.doesNotMatch(JSON.stringify(result), /fixtureCredential|�/);
    assert.ok(matches[0].text.length < 4096);
  }
  assert.equal((await call('search', { path: '.env', query })).isError, true);
});

test('large partial edits and checkpoint restoration preserve all other bytes and reject stale changes atomically', async t => {
  const aPrefix = '\uFEFF초안🍃\r\n' + row.repeat(5200);
  const bPrefix = '검토 중\r\n' + row.repeat(24_576);
  const a = aPrefix + '초안🍃\r\nlast\n';
  const b = bPrefix + '검토 중\r\n';
  const { call, ok, check } = await fixture(t, { 'a.txt': a, 'b.txt': b });
  const edit = { old_text: '초안🍃', new_text: '승인됨🙂', start_line: 5202, end_line: 5202 };
  const changed = aPrefix + '승인됨🙂\r\nlast\n';
  assert.equal((await call('apply_patch', {
    changes: [{ path: 'a.txt', expected_sha256: digest(a), edits: [{ ...edit, start_line: 2, end_line: 2 }] }]
  })).isError, true);
  const single = await ok('apply_patch', {
    changes: [{ path: 'a.txt', expected_sha256: digest(a), edits: [edit] }]
  });
  assert.equal(single.structuredContent.files[0].sha256_after, digest(changed));
  await check('a.txt', changed);
  assert.equal((await call('apply_patch', {
    changes: [{ path: 'a.txt', expected_sha256: digest(a), edits: [{ ...edit, old_text: '승인됨🙂', new_text: 'bad' }] }]
  })).isError, true);
  const changes = [
    { path: 'a.txt', expected_sha256: digest(changed), edits: [{ old_text: 'last', new_text: 'end' }] },
    { path: 'b.txt', expected_sha256: digest(b), edits: [
      { old_text: '검토 중', new_text: '확인', start_line: 24_578, end_line: 24_578 }
    ] }
  ];
  const stale = [changes[0], { ...changes[1], expected_sha256: digest('stale') }];
  assert.equal((await call('apply_patch', { changes: stale })).isError, true);
  await check('a.txt', changed);
  await check('b.txt', b);
  const { checkpoint_id } = (await ok('apply_patch', { changes })).structuredContent;
  await check('a.txt', changed.replace('last', 'end'));
  await check('b.txt', bPrefix + '확인\r\n');
  const preview = await ok('checkpoint', { action: 'restore', checkpoint_id, dry_run: true });
  await ok('checkpoint', { action: 'restore', checkpoint_id, dry_run: false, preview_fingerprint: preview.structuredContent.fingerprint });
  await check('a.txt', changed);
  await check('b.txt', b);

  const oversized = '가'.repeat(333_334); // 1,000,002 bytes, below the HTTP body limit.
  assert.equal((await call('apply_patch', { changes: [{ path: 'new.txt', expected_sha256: null, content: oversized }] })).isError, true);
  assert.equal((await call('apply_patch', { changes: [{ ...changes[0], edits: [{ old_text: 'last', new_text: oversized }] }] })).isError, true);
  await check('a.txt', changed);
});
