import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { appendFile, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { startBackend } from '../dist/http.js';

async function fixture(t, scanLimit) {
  const previous = process.env.FUTURE_WORKER_MAX_READ_SCAN_BYTES;
  if (scanLimit === undefined) delete process.env.FUTURE_WORKER_MAX_READ_SCAN_BYTES;
  else process.env.FUTURE_WORKER_MAX_READ_SCAN_BYTES = String(scanLimit);
  const root = await realpath(await mkdtemp(join(tmpdir(), 'future-worker-read-')));
  const client = new Client({ name: 'smart-read-test', version: '1' });
  let backend;
  t.after(async () => {
    if (previous === undefined) delete process.env.FUTURE_WORKER_MAX_READ_SCAN_BYTES;
    else process.env.FUTURE_WORKER_MAX_READ_SCAN_BYTES = previous;
    await client.close();
    await backend?.close();
    await rm(root, { recursive: true, force: true });
  });
  backend = await startBackend({ root, write: false, bashFull: false, images: false });
  await client.connect(new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${backend.port}/mcp`), {
    requestInit: { headers: { Authorization: `Bearer ${backend.token}` } }
  }));
  const listed = await client.callTool({ name: 'list_workspaces', arguments: {} });
  const workspace_id = listed.structuredContent.available_roots[0].workspace_id;
  const call = args => client.callTool({ name: 'read', arguments: { workspace_id, ...args } });
  async function read(args) {
    const result = await call(args);
    assert.ok(!result.isError, result.content[0].text);
    return result;
  }
  return { root, call, read };
}

test('automatic and explicit views retain source coordinates, masked text and the original hash', async t => {
  const { root, read, call } = await fixture(t);
  const path = 'large.md';
  const rows = Array.from({ length: 10_001 }, (_, i) => `Long numbered source line ${i + 1}`);
  rows[0] = '# Intro';
  rows[5000] = '## Center';
  rows[9998] = 'Authorization: Bearer';
  rows[9999] = 'fixtureCredential123456';
  rows[10000] = '마지막 줄 🙂';
  const source = rows.join('\r\n') + '\r\n';
  await writeFile(join(root, path), source);
  const digest = createHash('sha256').update(source).digest('hex');
  const view = async options => {
    const result = await read({ path, ...options });
    const data = result.structuredContent;
    assert.equal(data.sha256, digest);
    assert.ok(result.content[0].text.includes(digest) && result.content[0].text.includes(data.text));
    assert.doesNotMatch(JSON.stringify(result), /fixtureCredential/);
    assert.equal(data.returned_bytes, Buffer.byteLength(data.text));
    assert.ok(data.returned_bytes <= 64_000);
    return data;
  };
  const auto = await view();
  assert.deepEqual(auto.sections.map(s => [s.start_line, s.end_line]), [[1, 21], [4991, 5011], [9981, 10001]]);
  assert.match(auto.text, /# Intro[\s\S]*## Center[\s\S]*마지막 줄 🙂/);
  const lines = await view({ mode: 'lines', max_bytes: 200_000 });
  assert.equal(lines.start_line, 1);
  assert.ok(lines.truncated && lines.returned_bytes > 63_900 && !lines.sections);
  assert.equal((await view({ mode: 'outline' })).outline_matches, 2);
  for (const [mode, line] of [['head', 1], ['middle', 5001], ['tail', 10001]]) {
    assert.equal((await view({ mode, line_count: 1 })).text, `${line} | ${rows[line - 1]}`);
  }
  const around = await view({ around_line: 5001, line_count: 3 });
  assert.deepEqual([around.start_line, around.end_line], [5000, 5002]);
  const ranges = [{ start_line: 10000, end_line: 10000 }, { start_line: 2, end_line: 3 }];
  const selected = await view({ ranges });
  assert.match(selected.text, /^10000 \| \[REDACTED_SECRET\]/);
  assert.deepEqual(selected.sections.map(s => s.start_line), [10000, 2]);
  const batch = await read({ files: [{ path, mode: 'overview', line_count: 1 }] });
  assert.equal(batch.structuredContent.scanned_bytes, Buffer.byteLength(source));
  assert.equal(batch.structuredContent.files[0].sha256, digest);
  assert.match(batch.content[0].text, /Head[\s\S]*Middle[\s\S]*Tail[\s\S]*마지막 줄/);
  assert.equal((await call({ path, mode: 'tail', start_line: 2 })).isError, true);
  assert.equal((await call({ path, ranges, around_line: 3 })).isError, true);
});

test('long Unicode rows cannot hide the requested anchor or starve later ranges', async t => {
  const { root, read } = await fixture(t);
  const path = 'wide.txt';
  const wide = '🙂'.repeat(50_000);
  await writeFile(join(root, path), ['first', wide, 'center', wide, 'last'].join('\n'));
  const sample = async fields => (await read({ path, max_bytes: 1000, ...fields })).structuredContent;
  assert.match((await sample({ around_line: 3 })).text, /3 \| center/);
  assert.match((await sample({ mode: 'tail' })).text, /5 \| last$/);
  const parts = await sample({ ranges: [{ start_line: 2, end_line: 2 }, { start_line: 5, end_line: 5 }] });
  assert.ok(Buffer.byteLength(parts.text) <= 1000 && !parts.text.includes('�'));
  assert.equal(parts.sections[0].clipped_line.source_bytes, Buffer.byteLength(wide));
  assert.match(parts.text, /5 \| last$/);
});

for (const mib of [8, 32]) {
  test(`single-file scan limit is ${mib} MiB ${mib === 8 ? 'by default' : 'with an oversized setting'}`, async t => {
    const size = mib * 1024 * 1024;
    const { root, read, call } = await fixture(t, mib === 8 ? undefined : size + 1);
    const path = 'boundary.txt';
    const line = '.'.repeat(127) + '\n';
    await writeFile(join(root, path), line.repeat(size / line.length - 1) + '.'.repeat(124) + '\nEND');
    const result = await read({ path, mode: 'tail', line_count: 1 });
    assert.equal(result.structuredContent.bytes, size);
    assert.match(result.structuredContent.text, / \| END$/);
    if (mib === 32) {
      const batch = await read({ files: [{ path, mode: 'tail' }] });
      assert.equal(batch.structuredContent.files[0].reason, 'scan_budget');
    }
    await appendFile(join(root, path), '!');
    const denied = await call({ path, start_line: 1, end_line: 1 });
    assert.equal(denied.isError, true);
    assert.match(denied.content[0].text, /too large to scan/);
    const batch = await read({ files: [{ path, start_line: 1, end_line: 1 }] });
    assert.equal(batch.structuredContent.files[0].reason, 'file_too_large');
  });
}
