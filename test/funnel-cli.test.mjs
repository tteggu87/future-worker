import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { access, chmod, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const cli = fileURLToPath(new URL('../bin/future-worker.mjs', import.meta.url));

// The fixture is the first executable on PATH. It never contacts a Tailscale daemon.
const executable = `#!/usr/bin/env node
const fs = require('node:fs');
const [command, subcommand, target] = process.argv.slice(2);
const active = process.env.FUTURE_WORKER_TEST_FUNNEL_ACTIVE;
const host = 'fixture.example.ts.net';
fs.appendFileSync(process.env.FUTURE_WORKER_TEST_FUNNEL_LOG, JSON.stringify(process.argv.slice(2)) + '\\n');
if (command === 'status') {
  console.log(JSON.stringify({ BackendState: 'Running', Self: { Online: true, DNSName: host + '.',
    Capabilities: ['https','funnel','https://tailscale.com/cap/funnel-ports?ports=443,8443'] } }));
} else if (['serve','funnel'].includes(command) && subcommand === 'status') {
  const config = { TCP: { '443': { HTTPS: true } }, Web: { [host+':443']: { Handlers: { '/': { Proxy: 'http://127.0.0.1:31000' } } } } };
  if (fs.existsSync(active)) config.Foreground = { fixture: JSON.parse(fs.readFileSync(active, 'utf8')) };
  console.log(JSON.stringify(config));
} else if (command === 'funnel' && subcommand === '--https=8443') {
  fs.writeFileSync(active, JSON.stringify({ TCP: { '8443': { HTTPS: true } }, AllowFunnel: { [host+':8443']: true },
    Web: { [host+':8443']: { Handlers: { '/': { Proxy: target } } } } }));
  const close = () => { fs.unlinkSync(active); process.exit(0); };
  process.on('SIGINT', close);
  process.on('SIGTERM', close);
  setInterval(() => {}, 50);
} else {
  process.exitCode = 90;
}
`;

async function unusedPort() {
  const server = createServer();
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const { port } = server.address();
  await new Promise(resolve => server.close(resolve));
  return port;
}

async function waitForExit(child) {
  if (child.exitCode !== null || child.signalCode !== null) return [child.exitCode, child.signalCode];
  return once(child, 'exit');
}

test('Funnel CLI preserves an occupied port and starts and stops only its own foreground mapping',
  { skip: process.platform === 'win32', timeout: 12_000 }, async () => {
    const scratch = await mkdtemp(path.join(tmpdir(), 'future-worker-cli-funnel-'));
    const project = path.join(scratch, 'project');
    const mock = path.join(scratch, 'tailscale');
    const active = path.join(scratch, 'foreground.json');
    const log = path.join(scratch, 'calls.jsonl');
    const stateDir = path.join(scratch, 'state');
    const env = { ...process.env, PATH: [scratch, path.dirname(process.execPath), process.env.PATH].join(path.delimiter),
      FUTURE_WORKER_TEST_FUNNEL_ACTIVE: active, FUTURE_WORKER_TEST_FUNNEL_LOG: log };
    let started;
    try {
      await mkdir(project);
      await writeFile(mock, executable);
      await chmod(mock, 0o700);
      const port = await unusedPort();
      const args = [cli, 'serve', '--workspace', project, '--tailscale', '--port', String(port), '--state-dir', stateDir];
      const blocked = spawn(process.execPath, args, { env, stdio: 'pipe' });
      let stderr = '';
      blocked.stderr.setEncoding('utf8').on('data', chunk => { stderr += chunk; });
      assert.deepEqual(await waitForExit(blocked), [1, null]);
      assert.match(stderr, /port 443 is already in use/);
      await assert.rejects(access(stateDir), { code: 'ENOENT' });

      started = spawn(process.execPath, [...args, '--funnel-port', '8443'], { env, stdio: 'pipe' });
      let stdout = '';
      const ready = new Promise((resolve, reject) => {
        started.once('exit', code => reject(new Error(`Future Worker exited during startup (${code}).`)));
        started.stdout.setEncoding('utf8').on('data', chunk => {
          stdout += chunk;
          if (stdout.includes('https://fixture.example.ts.net:8443/mcp')) resolve();
        });
      });
      await ready;
      const metadata = await fetch(`http://127.0.0.1:${port}/.well-known/oauth-protected-resource/mcp`);
      assert.equal((await metadata.json()).resource, 'https://fixture.example.ts.net:8443/mcp');
      started.kill('SIGTERM');
      assert.deepEqual(await waitForExit(started), [0, null]);
      await assert.rejects(access(active), { code: 'ENOENT' });
      const calls = (await readFile(log, 'utf8')).trim().split('\n').map(line => JSON.parse(line));
      assert.deepEqual(calls.filter(args => args[0] === 'funnel' && args[1] !== 'status'), [
        ['funnel', '--https=8443', `http://127.0.0.1:${port}`]
      ]);
    } finally {
      if (started && started.exitCode === null && started.signalCode === null) {
        started.kill('SIGTERM');
        await waitForExit(started);
      }
      await rm(scratch, { recursive: true, force: true });
    }
  });
