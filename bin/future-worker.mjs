#!/usr/bin/env node
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import fs from 'node:fs';
import { createServer } from 'node:http';
import { homedir } from 'node:os';
import path from 'node:path';
import { parseArgs } from 'node:util';

const defaultPort = 8798;
const loopback = '127.0.0.1';
const usage = `Future Worker

Usage:
  future-worker serve --workspace PATH --origin https://host
    [--state-dir PATH] [--port PORT] [--write] [--bash-full] [--images]
  future-worker enroll --origin https://host --redirect-uri URL [--state-dir PATH]

The gateway listens on ${loopback}:${defaultPort} by default. Forward the HTTPS
origin to this loopback port. Credentials are stored in ~/.future-worker by
default. Use a new --state-dir when switching projects or permissions.`;

function includesPath(parent, child) {
  const relative = path.relative(parent, child);
  return !relative || (relative !== '..' && !relative.startsWith('..' + path.sep) && !path.isAbsolute(relative));
}

function directory(filename) {
  const real = fs.realpathSync.native(filename);
  if (!fs.statSync(real).isDirectory()) throw new Error('Expected a workspace directory.');
  return real;
}

function realPathForCreation(filename) {
  try {
    return fs.realpathSync.native(filename);
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
    const parent = path.dirname(filename);
    if (filename === parent) throw error;
    return path.join(realPathForCreation(parent), path.basename(filename));
  }
}

function privateStatePath(input, root) {
  const absolute = path.resolve(input ?? path.join(homedir(), '.future-worker'));
  if (fs.lstatSync(absolute, { throwIfNoEntry: false })?.isSymbolicLink()) {
    throw new Error('The state directory must be a real directory.');
  }
  const real = realPathForCreation(absolute);
  if (root && (includesPath(root, real) || includesPath(real, root))) {
    throw new Error('The workspace and OAuth state directory must be separate.');
  }
  if (root) fs.mkdirSync(real, { recursive: true, mode: 0o700 });
  const stat = fs.lstatSync(real);
  if (!stat.isDirectory() || stat.uid !== process.getuid() || (stat.mode & 0o077) !== 0) {
    throw new Error('The OAuth state directory must be owned by this account and use mode 0700.');
  }
  return real;
}

function readBinding(stateDir) {
  const { O_RDONLY, O_NONBLOCK, O_NOFOLLOW } = fs.constants;
  let file;
  try {
    file = fs.openSync(path.join(stateDir, 'instance.json'), O_RDONLY | O_NOFOLLOW | O_NONBLOCK);
    const stat = fs.fstatSync(file);
    if (!stat.isFile() || stat.uid !== process.getuid() || (stat.mode & 0o077) !== 0 || stat.size > 16_384) {
      throw new Error('The state directory has an unsafe instance configuration.');
    }
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch (error) {
    if (error.code === 'ENOENT') return;
    throw error;
  } finally {
    if (file !== undefined) fs.closeSync(file);
  }
}

function bindInstance(stateDir, binding) {
  let existing = readBinding(stateDir);
  if (existing === undefined) {
    if (fs.readdirSync(stateDir).length) {
      existing = readBinding(stateDir);
      if (existing === undefined) throw new Error('Choose an empty state directory for the first launch.');
    } else {
      const pending = path.join(stateDir, `.instance-${randomUUID()}`);
      const file = fs.openSync(pending, 'wx', 0o600);
      try {
        try {
          fs.writeFileSync(file, JSON.stringify(binding) + '\n');
        } finally {
          fs.closeSync(file);
        }
        try {
          fs.linkSync(pending, path.join(stateDir, 'instance.json'));
        } catch (error) {
          if (error.code !== 'EEXIST') throw error;
        }
      } finally {
        fs.unlinkSync(pending);
      }
      existing = readBinding(stateDir);
    }
  }
  if (!existing || Object.keys(existing).length !== Object.keys(binding).length ||
      Object.entries(binding).some(([key, value]) => existing[key] !== value)) {
    throw new Error('This state directory is bound to another origin, workspace, or permission set. Choose a new --state-dir.');
  }
}

function httpsOrigin(value) {
  const parsed = value && URL.parse(value);
  if (!parsed || parsed.protocol !== 'https:' || !parsed.hostname ||
      (value !== parsed.origin && value !== parsed.origin + '/')) {
    throw new Error('An HTTPS origin without a path, query, credentials, or fragment is required.');
  }
  return parsed.origin;
}

async function serve({ values, origin }) {
  if (!values.workspace) throw new Error('--workspace is required to serve a project.');
  const root = directory(values.workspace);
  if (root === path.parse(root).root || includesPath(root, directory(homedir()))) {
    throw new Error('Choose one explicit project directory instead of a filesystem root or home directory.');
  }
  const write = values.write ?? false;
  const bashFull = values['bash-full'] ?? false;
  const images = values.images ?? false;
  if (bashFull && !write) throw new Error('--bash-full requires explicit --write.');
  const portValue = values.port ?? String(defaultPort);
  const port = Number(portValue);
  if (!/^\d+$/.test(portValue) || port < 1024 || port > 65535) {
    throw new Error('--port must be an integer between 1024 and 65535.');
  }
  const stateDir = privateStatePath(values['state-dir'], root);
  bindInstance(stateDir, { version: 1, origin, root, write, bashFull, images });

  const [{ startBackend }, { createGeminiGateway }] = await Promise.all([
    import('../dist/http.js'), import('../gateway/gemini.mjs')
  ]);
  const backend = await startBackend({ root, write, bashFull, images });
  let gateway;
  let listener;
  try {
    gateway = await createGeminiGateway({ origin, stateDir, upstreamPort: backend.port, upstreamToken: backend.token });
    listener = createServer({ headersTimeout: 10_000, requestTimeout: 30_000 }, gateway.app);
    listener.listen(port, loopback);
    await once(listener, 'listening');
  } catch (error) {
    await Promise.allSettled([backend.close(), gateway?.close()]);
    throw error;
  }
  console.log(`Gemini MCP URL ${origin}/mcp`);
  console.log(`HTTPS proxy destination http://${loopback}:${port}`);
  let stopping = false;
  const shutdown = async () => {
    if (stopping) return;
    stopping = true;
    const closed = new Promise((resolve, reject) => listener.close(error => error ? reject(error) : resolve()));
    listener.closeAllConnections();
    const results = await Promise.allSettled([closed, backend.close()]);
    await gateway.close();
    if (results.some(result => result.status === 'rejected')) throw new Error('A listener could not close cleanly.');
  };
  for (const signal of ['SIGINT', 'SIGTERM']) process.once(signal, () => void shutdown().catch(fail));
}

async function enroll({ values, origin }) {
  if (!values['redirect-uri']) throw new Error('--redirect-uri is required to enroll Gemini.');
  const stateDir = privateStatePath(values['state-dir']);
  const binding = readBinding(stateDir);
  if (binding?.version !== 1 || binding.origin !== origin) {
    throw new Error('Start Future Worker with this origin and state directory before enrolling.');
  }
  const { enrollGemini } = await import('../gateway/gemini.mjs');
  const result = await enrollGemini({ origin, stateDir, redirectUri: values['redirect-uri'] });
  console.log(JSON.stringify(result, null, 2));
}

async function main() {
  const [command, ...args] = process.argv.slice(2);
  if (command === undefined || command === 'help' || command === '--help' || args.includes('--help')) {
    console.log(usage);
    return;
  }
  if (command !== 'serve' && command !== 'enroll') throw new Error('Use the serve or enroll command. See --help.');
  if (typeof process.getuid !== 'function') throw new Error('Future Worker requires an owner-only POSIX state directory.');
  process.umask(0o077);
  const common = { origin: { type: 'string' }, 'state-dir': { type: 'string' } };
  const options = command === 'serve' ? {
    ...common, workspace: { type: 'string' }, port: { type: 'string' },
    write: { type: 'boolean' }, 'bash-full': { type: 'boolean' }, images: { type: 'boolean' }
  } : { ...common, 'redirect-uri': { type: 'string' } };
  const { values } = parseArgs({ args, options });
  const input = { values, origin: httpsOrigin(values.origin) };
  if (command === 'serve') await serve(input);
  else await enroll(input);
}

function fail(error) {
  console.error(`Future Worker: ${error.message}`);
  process.exitCode = 1;
}

await main().catch(fail);
