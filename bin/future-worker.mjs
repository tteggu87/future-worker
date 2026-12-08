#!/usr/bin/env node
import { createHash, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import fs from 'node:fs';
import { createServer } from 'node:http';
import { homedir } from 'node:os';
import path from 'node:path';
import { parseArgs } from 'node:util';
import { defaultStateRoot, openPrivateState } from '../gateway/state.mjs';

const defaultPort = 8798;
const loopback = '127.0.0.1';
const usage = `Future Worker

Usage:
  future-worker visual-qa-init [--config-dir PATH]
  future-worker setup [--state-dir PATH] [--visual-qa-config PATH]
  future-worker serve --workspace PATH (--tailscale | --origin https://host)
    [--funnel-port 443|8443|10000] [--state-dir PATH] [--port PORT] [--write] [--bash-full] [--images]
    [--visual-qa-config PATH]
  future-worker enroll (--tailscale | --origin https://host) --redirect-uri URL
    [--funnel-port 443|8443|10000] [--state-dir PATH]

The gateway listens on ${loopback}:${defaultPort} by default. Tailscale mode
uses a foreground Funnel on a free public port. Manual mode uses your HTTPS
proxy. Use a new --state-dir when switching projects or permissions.`;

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

function openState(input, tailscale, root) {
  const fallback = defaultStateRoot() + (tailscale ? (process.platform === 'win32' ? '-Funnel' : '-funnel') : '');
  const absolute = path.resolve(input ?? fallback);
  if (fs.lstatSync(absolute, { throwIfNoEntry: false })?.isSymbolicLink()) {
    throw new Error('The state directory must be a real directory.');
  }
  const real = realPathForCreation(absolute);
  if (root && (includesPath(root, real) || includesPath(real, root))) {
    throw new Error('The workspace and OAuth state directory must be separate.');
  }
  return openPrivateState(real, { create: root !== undefined });
}

function defaultVisualDirectory() {
  return defaultStateRoot() + (process.platform === 'win32' ? '-Visual' : '-visual');
}

async function readVisualConfig(filename, workspace, oauthState) {
  if (!filename) return;
  if (!path.isAbsolute(filename)) throw new Error('--visual-qa-config requires an absolute path.');
  const directory = fs.realpathSync.native(path.dirname(filename));
  for (const protectedPath of [workspace, oauthState]) {
    if (includesPath(protectedPath, directory) || includesPath(directory, protectedPath)) {
      throw new Error('The Visual QA config directory must be separate from the workspace and OAuth state.');
    }
  }
  const state = openPrivateState(directory);
  const canonicalPath = path.resolve(state.root, path.basename(filename));
  const { visualQaOptionsSchema } = await import('../dist/visualQa.js');
  let config;
  try {
    config = visualQaOptionsSchema.parse(JSON.parse(state.readText(canonicalPath)));
  } catch {
    throw new Error('Could not read the private Visual QA configuration. Check its path, permissions, and JSON fields.');
  }
  const rcloneFile = config.drive.config;
  if (!path.isAbsolute(rcloneFile) || path.relative(state.root, path.dirname(rcloneFile)) !== '' ||
      path.relative(canonicalPath, rcloneFile) === '') {
    throw new Error('The absolute rclone config must be a separate file in the Visual QA config directory.');
  }
  const file = fs.lstatSync(rcloneFile);
  if (!file.isFile() || file.nlink !== 1 || (process.platform !== 'win32' && (file.uid !== process.getuid() || (file.mode & 0o077) !== 0))) {
    throw new Error('The rclone config must be a private, regular single-link file.');
  }
  const { createVisualDrive } = await import('../dist/visualDrive.js');
  createVisualDrive(config.drive, workspace);
  return { config, digest: createHash('sha256').update(JSON.stringify([canonicalPath, config])).digest('hex') };
}

function readBinding(state) {
  try {
    return JSON.parse(state.readText(path.join(state.root, 'instance.json')));
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
    return undefined;
  }
}

function bindInstance(state, binding) {
  let existing = readBinding(state);
  if (existing === undefined) {
    if (fs.readdirSync(state.root).length) {
      existing = readBinding(state);
      if (existing === undefined) throw new Error('Choose an empty state directory for the first launch.');
    } else {
      const pending = path.join(state.root, `.instance-${randomUUID()}`);
      state.writeTextExclusive(pending, JSON.stringify(binding) + '\n');
      try {
        fs.linkSync(pending, path.join(state.root, 'instance.json'));
      } catch (error) {
        if (error.code !== 'EEXIST') throw error;
      } finally {
        fs.unlinkSync(pending);
      }
      existing = readBinding(state);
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

function publicPort(value = '443') {
  if (!['443', '8443', '10000'].includes(String(value))) {
    throw new Error('--funnel-port must be 443, 8443, or 10000.');
  }
  return Number(value);
}

async function routeFor(values, requireFree, signal) {
  if (Boolean(values.tailscale) === Boolean(values.origin)) throw new Error('Choose either --tailscale or --origin.');
  if (!values.tailscale) {
    if (values['funnel-port']) throw new Error('--funnel-port requires --tailscale.');
    return { origin: httpsOrigin(values.origin) };
  }
  const { prepareTailscale } = await import('./tailscale.mjs');
  const tunnel = await prepareTailscale({ publicPort: publicPort(values['funnel-port']), requireFree, signal });
  return { origin: tunnel.origin, tunnel };
}

function closeListener(listener) {
  if (!listener?.listening) return;
  return new Promise((resolve, reject) => {
    listener.close(error => error ? reject(error) : resolve());
    listener.closeAllConnections();
  });
}

async function startRuntime({ values, signal }) {
  if (!values.workspace) throw new Error('--workspace is required to serve a project.');
  const root = directory(values.workspace);
  if (root === path.parse(root).root || includesPath(root, directory(homedir())) ||
      (process.platform === 'win32' && !/^[a-z]:\\.+/i.test(root))) {
    throw new Error('Choose one local project directory instead of a filesystem root or home directory.');
  }
  const write = values.write ?? false;
  const bashFull = values['bash-full'] ?? false;
  const images = values.images ?? false;
  if (bashFull && !write) throw new Error('--bash-full requires explicit --write.');
  if (values['visual-qa-config'] && (!write || !bashFull)) {
    throw new Error('Visual QA runs workspace scripts. Start with --write --bash-full or choose launcher permission 3.');
  }
  const portValue = values.port ?? String(defaultPort);
  const port = Number(portValue);
  if (!/^\d+$/.test(portValue) || port < 1024 || port > 65535) {
    throw new Error('--port must be an integer between 1024 and 65535.');
  }

  const { origin, tunnel } = await routeFor(values, true, signal);
  signal?.throwIfAborted();
  const privateState = openState(values['state-dir'], Boolean(tunnel), root);
  const stateDir = privateState.root;
  const visualQa = await readVisualConfig(values['visual-qa-config'], root, stateDir);
  bindInstance(privateState, { version: 1, origin, root, write, bashFull, images,
    ...(visualQa && { visualQa: visualQa.digest }) });
  const [{ startBackend }, { createGeminiGateway }] = await Promise.all([
    import('../dist/http.js'), import('../gateway/gemini.mjs')
  ]);
  let backend;
  let gateway;
  let listener;
  let activeFunnel;
  try {
    backend = await startBackend({ root, write, bashFull, images, visualQaConfig: visualQa?.config });
    gateway = createGeminiGateway({ origin, stateDir, upstreamPort: backend.port, upstreamToken: backend.token, privateState });
    listener = createServer({ headersTimeout: 10_000, requestTimeout: 30_000 }, gateway.app);
    listener.listen(port, loopback);
    await once(listener, 'listening');
    signal?.throwIfAborted();
    activeFunnel = await tunnel?.start({ localPort: port, signal });
    signal?.throwIfAborted();
  } catch (error) {
    await Promise.allSettled([closeListener(listener), backend?.close(), activeFunnel?.close()]);
    gateway?.close();
    throw error;
  }

  let finish;
  const done = new Promise(resolve => { finish = resolve; });
  let closing;
  const abort = () => { void close().catch(() => {}); };
  function close(outcome = { code: 0, signal: null }) {
    closing ??= (async () => {
      signal?.removeEventListener('abort', abort);
      const results = await Promise.allSettled([closeListener(listener), backend.close(), activeFunnel?.close()]);
      gateway.close();
      if (results.some(result => result.status === 'rejected')) throw new Error('Future Worker could not close cleanly.');
    })();
    closing.then(() => finish(outcome), error => finish({ code: 1, error }));
    return closing;
  }
  signal?.addEventListener('abort', abort, { once: true });
  if (signal?.aborted) abort();
  activeFunnel?.done.then(outcome => {
    if (!closing) void close({ ...outcome, code: outcome.code || 1, error: new Error('Tailscale Funnel stopped.') }).catch(() => {});
  }, error => {
    if (!closing) void close({ code: 1, error }).catch(() => {});
  });

  console.log(`Gemini MCP URL ${origin}/mcp`);
  console.log(`HTTPS proxy destination http://${loopback}:${port}`);
  if (visualQa) console.log('Google Drive Visual QA enabled for this project.');
  return { origin, stateDir, close: () => close(), done };
}

async function enroll({ origin, stateDir, redirectUri, privateState: openedState }) {
  if (!redirectUri) throw new Error('--redirect-uri is required to enroll Gemini.');
  const privateState = openedState ?? openPrivateState(stateDir);
  const binding = readBinding(privateState);
  if (binding?.version !== 1 || binding.origin !== origin) {
    throw new Error('Start Future Worker with this origin and state directory before enrolling.');
  }
  const { enrollGemini } = await import('../gateway/gemini.mjs');
  return enrollGemini({ origin, stateDir: privateState.root, redirectUri, privateState });
}

function parseOptions(command, args) {
  if (command === 'visual-qa-init') return parseArgs({ args, options: { 'config-dir': { type: 'string' } } }).values;
  const state = { 'state-dir': { type: 'string' } };
  const visual = { 'visual-qa-config': { type: 'string' } };
  const common = { ...state, origin: { type: 'string' }, tailscale: { type: 'boolean' }, 'funnel-port': { type: 'string' } };
  const options = command === 'serve' ? {
    ...common, ...visual, workspace: { type: 'string' }, port: { type: 'string' }, write: { type: 'boolean' },
    'bash-full': { type: 'boolean' }, images: { type: 'boolean' }
  } : command === 'enroll' ? { ...common, 'redirect-uri': { type: 'string' } } : { ...state, ...visual };
  return parseArgs({ args, options }).values;
}

async function main() {
  const [command, ...args] = process.argv.slice(2);
  if (command === undefined || command === 'help' || command === '--help' || args.includes('--help')) {
    console.log(usage);
    return;
  }
  if (!['serve', 'enroll', 'setup', 'visual-qa-init'].includes(command)) throw new Error('Unknown command. See --help.');
  if (process.platform !== 'win32') process.umask(0o077);
  const values = parseOptions(command, args);
  if (command === 'visual-qa-init') {
    const state = openPrivateState(path.resolve(values['config-dir'] ?? defaultVisualDirectory()), { create: true });
    console.log(`Visual QA JSON: ${path.join(state.root, 'visual-qa.json')}`);
    console.log(`rclone config: ${path.join(state.root, 'rclone.conf')}`);
    return;
  }
  if (command === 'enroll') {
    const { origin, tunnel } = await routeFor(values, false);
    const state = openState(values['state-dir'], Boolean(tunnel));
    console.log(JSON.stringify(await enroll({ origin, stateDir: state.root, redirectUri: values['redirect-uri'], privateState: state }), null, 2));
    return;
  }

  const controller = new AbortController();
  const stop = () => controller.abort();
  for (const signal of ['SIGINT', 'SIGTERM']) process.on(signal, stop);
  try {
    if (command === 'setup') {
      const { runSetup } = await import('./setup.mjs');
      await runSetup({
        start: ({ workspace, write, bashFull, images, publicPort: selectedPort, stateDir, signal }) => startRuntime({
          values: { workspace, write, images, tailscale: true, 'bash-full': bashFull, 'funnel-port': String(selectedPort),
            'state-dir': stateDir ?? values['state-dir'], 'visual-qa-config': values['visual-qa-config'] },
          signal: AbortSignal.any([controller.signal, signal])
        }),
        enroll
      });
    } else {
      const runtime = await startRuntime({ values, signal: controller.signal });
      const outcome = await runtime.done;
      if (outcome.error) throw outcome.error;
    }
  } catch (error) {
    if (!controller.signal.aborted || error?.name !== 'AbortError') throw error;
  } finally {
    for (const signal of ['SIGINT', 'SIGTERM']) process.removeListener(signal, stop);
  }
}

await main().catch(error => {
  console.error(`Future Worker: ${error.message}`);
  process.exitCode = 1;
});
