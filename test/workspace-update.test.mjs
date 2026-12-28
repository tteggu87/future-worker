import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { mkdir, mkdtemp, readFile, readdir, rename, rm } from 'node:fs/promises';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';

const cli = fileURLToPath(new URL('../bin/future-worker.mjs', import.meta.url));
const origin = 'https://worker.example.test';
const resource = origin + '/mcp';
const redirect = 'https://oauth-redirect.googleusercontent.com/r/future-worker-test';
const random = () => randomBytes(32).toString('base64url');
const run = args => promisify(execFile)(process.execPath, [cli, ...args], { timeout: 60_000, windowsHide: true });

async function freePort() {
  const reserved = createServer();
  reserved.listen(0, '127.0.0.1');
  await once(reserved, 'listening');
  const { port } = reserved.address();
  await new Promise(resolve => reserved.close(resolve));
  return port;
}

async function fixture(t) {
  const dir = await mkdtemp(join(tmpdir(), 'fw-update-'));
  // The Windows launcher creates the state directory itself with a private ACL.
  const state = process.platform === 'win32'
    ? join(process.env.LOCALAPPDATA, 'FutureWorker-Test-' + randomUUID())
    : join(dir, 'state');
  const a = join(dir, 'alpha');
  const b = join(dir, 'beta');
  t.after(async () => {
    await rm(state, { force: true, recursive: true, maxRetries: 3 });
    await rm(dir, { force: true, recursive: true, maxRetries: 3 });
  });
  await Promise.all([mkdir(a), mkdir(b)]);
  const port = await freePort();
  const local = 'http://127.0.0.1:' + port;
  const args = (roots, { update = false, host = origin, listenPort = port, extra = [] } = {}) => [
    'serve', '--origin', host, '--port', String(listenPort), '--state-dir', state,
    '--write', '--checkpoint-dir', join(dir, 'history'),
    ...roots.flatMap(root => ['--workspace', root]), ...(update ? ['--update-workspaces'] : []), ...extra
  ];

  async function serve(roots, update, verify) {
    const child = spawn(process.execPath, [cli, ...args(roots, { update })], { windowsHide: true });
    const exit = once(child, 'close');
    let stderr = '';
    child.stderr.on('data', part => { stderr += part; });
    try {
      let output = '';
      for await (const chunk of child.stdout) {
        output += chunk;
        if (output.includes('Gemini MCP URL ' + resource)) break;
      }
      assert.ok(output.includes('Gemini MCP URL ' + resource), 'Startup failed: ' + stderr);
      await verify();
    } finally {
      if (child.exitCode === null && child.signalCode === null) child.kill('SIGTERM');
      await exit;
    }
  }

  return { a, b, state, local, args, port, serve, history: join(dir, 'history') };
}

// Use the actual OAuth endpoints, but only contact the loopback listener.
// Parse the generated continuation link in memory and never navigate to Google.
async function enroll({ state, local }) {
  const { stdout } = await run(['enroll', '--state-dir', state, '--origin', origin, '--redirect-uri', redirect]);
  const { clientId, clientSecret, setupKey } = JSON.parse(stdout);
  const verifier = random();
  const nonce = random();
  const query = new URLSearchParams({
    response_type: 'code', client_id: clientId, redirect_uri: redirect, resource, state: nonce,
    code_challenge: createHash('sha256').update(verifier).digest('base64url'), code_challenge_method: 'S256'
  });
  const page = await fetch(local + '/oauth/authorize?' + query, { redirect: 'manual' });
  assert.equal(page.status, 200);
  const ticket = (await page.text()).match(/name="ticket" value="([^"]+)"/)?.[1];
  assert.ok(ticket);
  const consent = await fetch(local + '/oauth/consent', {
    method: 'POST', headers: { origin }, body: new URLSearchParams({ ticket, key: setupKey }), redirect: 'manual'
  });
  assert.equal(consent.status, 200);
  const callback = new URL((await consent.text()).match(/href="([^"]+)"/)[1].replaceAll('&amp;', '&'));
  assert.equal(callback.origin + callback.pathname, redirect);
  assert.equal(callback.searchParams.get('state'), nonce);

  const tokens = async grant => {
    const response = await fetch(local + '/oauth/token', {
      method: 'POST', redirect: 'manual',
      body: new URLSearchParams({ client_id: clientId, client_secret: clientSecret, resource, ...grant })
    });
    assert.equal(response.status, 200);
    return response.json();
  };
  const initial = await tokens({
    grant_type: 'authorization_code', redirect_uri: redirect, code: callback.searchParams.get('code'), code_verifier: verifier
  });
  return {
    access: initial.access_token,
    refresh: async () => (await tokens({ grant_type: 'refresh_token', refresh_token: initial.refresh_token })).access_token
  };
}

async function useClient(local, token, verify) {
  const client = new Client({ name: 'workspace-update', version: '1' });
  const call = (name, args = {}) => client.callTool({ name, arguments: args });
  try {
    await client.connect(new StreamableHTTPClientTransport(new URL(local + '/mcp'), {
      requestInit: { headers: { authorization: 'Bearer ' + token } }
    }));
    await verify(call, (await call('list_workspaces')).structuredContent.available_roots);
  } finally {
    await client.close();
  }
}

test('a single OAuth grant follows explicit workspace updates and keeps per-project checkpoint history', { timeout: 180_000 }, async t => {
  const f = await fixture(t);
  const { a, b, local, serve } = f;
  let grant, idA, idB, checkpointA, checkpointB;
  const create = async (call, workspace_id, content) => {
    const result = await call('apply_patch', { workspace_id, changes: [{ path: 'marker.txt', expected_sha256: null, content }] });
    assert.ok(!result.isError, result.content[0].text);
    assert.ok(result.structuredContent.checkpoint_id);
    return result.structuredContent.checkpoint_id;
  };
  const checkHistory = async (call, workspace_id, id) => {
    const list = await call('checkpoint', { workspace_id, action: 'list' });
    assert.deepEqual(list.structuredContent.checkpoints.map(item => item.checkpoint_id), [id]);
  };
  await serve([a], false, async () => {
    grant = await enroll(f);
    await useClient(local, grant.access, async (call, roots) => {
      assert.deepEqual(roots.map(r => r.name), ['alpha']);
      idA = roots[0].workspace_id;
      checkpointA = await create(call, idA, 'alpha marker');
    });
  });

  // Simulate the on-disk layout of a release that used an unprefixed base
  // for a single project. The update must not move or lose that history.
  const [prefix] = await readdir(f.history);
  assert.match(prefix, /^[a-f0-9]{16}$/);
  for (const entry of await readdir(join(f.history, prefix))) {
    await rename(join(f.history, prefix, entry), join(f.history, entry));
  }

  await serve([a, b], true, () => useClient(local, grant.access, async (call, roots) => {
    assert.deepEqual(roots.map(r => r.name), ['alpha', 'beta']);
    assert.equal(roots[0].workspace_id, idA);
    idB = roots[1].workspace_id;
    assert.equal((await call('read', { path: 'marker.txt' })).isError, true);
    assert.match((await call('read', { workspace_id: idA, path: 'marker.txt' })).content[0].text, /alpha marker/);
    await checkHistory(call, idA, checkpointA);
    checkpointB = await create(call, idB, 'beta marker');
    assert.equal(await readFile(join(b, 'marker.txt'), 'utf8'), 'beta marker');
  }));

  const betaOnly = async (call, roots) => {
    assert.deepEqual(roots.map(r => r.workspace_id), [idB]);
    await checkHistory(call, idB, checkpointB);
    assert.match((await call('read', { workspace_id: idB, path: 'marker.txt' })).content[0].text, /beta marker/);
    // Requests composed when alpha was the sole project must not silently target beta.
    assert.equal((await call('apply_patch', { changes: [{ path: 'forbidden.txt', expected_sha256: null, content: 'x' }] })).isError, true);
    const removed = { workspace_id: idA };
    assert.equal((await call('read', { ...removed, path: 'marker.txt' })).isError, true);
    assert.equal((await call('apply_patch', { ...removed, changes: [{ path: 'forbidden.txt', expected_sha256: null, content: 'x' }] })).isError, true);
    assert.equal((await call('checkpoint', { ...removed, action: 'list' })).isError, true);
    assert.equal((await call('open_workspace', { root: a })).isError, true);
  };
  await serve([b], true, () => useClient(local, grant.access, betaOnly));
  // A regular restart must remember the new binding, and the original refresh token must still work.
  await serve([b], false, async () => useClient(local, await grant.refresh(), betaOnly));
  for (const root of [a, b]) await assert.rejects(readFile(join(root, 'forbidden.txt')), { code: 'ENOENT' });
  assert.equal(await readFile(join(a, 'marker.txt'), 'utf8'), 'alpha marker');
});

test('unapproved changes and failed startup leave the old workspace binding usable', { timeout: 180_000 }, async t => {
  const { a, b, state, args, serve, port } = await fixture(t);
  await serve([a], false, async () => {});
  const binding = () => readFile(join(state, 'instance.json'), 'utf8');
  const original = await binding();
  const reject = async (options, pattern, roots = [b]) => {
    await assert.rejects(run(args(roots, options)), error => error.code === 1 && pattern.test(error.stderr));
    assert.equal(await binding(), original);
  };
  await reject({}, /bound|workspace/i);
  await reject({ update: true, host: 'https://different.example.test' }, /bound|origin/i);
  await reject({ update: true, extra: ['--visual-qa'] }, /bound|permission/i);
  const child = join(a, 'nested');
  await mkdir(child);
  await reject({ update: true }, /overlap|nested|contain/i, [a, child]);
  await serve([a], false, async () => {
    await reject({ update: true, listenPort: await freePort() }, /already.*(running|use)|in use/i);
  });
  const busy = createServer();
  try {
    busy.listen(port, '127.0.0.1');
    await once(busy, 'listening');
    await reject({ update: true }, /EADDRINUSE|already in use/i);
  } finally {
    busy.close();
  }
  await serve([a], false, async () => {});
});
