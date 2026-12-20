#!/usr/bin/env node
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import fs from 'node:fs';
import { createServer } from 'node:http';
import { homedir } from 'node:os';
import path from 'node:path';
import { parseArgs } from 'node:util';
import { defaultStateRoot, openPrivateState } from '../gateway/state.mjs';
import { acquireServerLease, prepareBinding, readBinding } from './instance.mjs';

const defaultPort = 8798;
const loopback = '127.0.0.1';
const usage = `Future Worker

Usage:
  future-worker visual-qa-init [--config-dir PATH]
  future-worker setup [--update-workspaces] [--state-dir PATH] [--skills-dir PATH] [--visual-qa-config PATH] [--visual-qa-full]
  future-worker serve --workspace PATH [--workspace PATH ...] (--tailscale | --origin https://host)
    [--funnel-port 443|8443|10000] [--state-dir PATH] [--port PORT]
    [--update-workspaces] [--write] [--bash-safe | --bash-full] [--images]
    [--checkpoint-dir PATH] [--skills-dir PATH] [--skills-config PATH] [--diagnostics-log PATH]
    [--visual-qa-config PATH | --visual-qa-full]
    [--codex-debate-config PATH] [--codex-task-config PATH] [--execution-config PATH] [--allow-guest-command]
  future-worker enroll (--tailscale | --origin https://host) --redirect-uri URL
    [--funnel-port 443|8443|10000] [--state-dir PATH]

The gateway listens on ${loopback}:${defaultPort} by default. Tailscale mode
uses a foreground Funnel on a free public port. Manual mode uses your HTTPS
proxy. Stop the server before changing its workspace list. --update-workspaces
replaces the entire list for all existing clients without re-enrollment.
Use a new --state-dir when changing origin or permissions.`;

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

function openState(input, tailscale, roots) {
  const fallback = defaultStateRoot() + (tailscale ? (process.platform === 'win32' ? '-Funnel' : '-funnel') : '');
  const absolute = path.resolve(input ?? fallback);
  if (fs.lstatSync(absolute, { throwIfNoEntry: false })?.isSymbolicLink()) {
    throw new Error('The state directory must be a real directory.');
  }
  const real = realPathForCreation(absolute);
  const rootList = Array.isArray(roots) ? roots : roots ? [roots] : [];
  for (const root of rootList) {
    if (includesPath(root, real) || includesPath(real, root)) {
      throw new Error('The workspace and OAuth state directory must be separate.');
    }
  }
  return openPrivateState(real, { create: rootList.length > 0 });
}

function assertSeparatePrivatePath(input, label, protectedPaths) {
  const absolute = path.resolve(input);
  if (fs.lstatSync(absolute, { throwIfNoEntry: false })?.isSymbolicLink()) {
    throw new Error(`${label} must not be a symbolic link.`);
  }
  const real = realPathForCreation(absolute);
  for (const protectedPath of protectedPaths) {
    if (includesPath(protectedPath, real) || includesPath(real, protectedPath)) {
      throw new Error(`${label} must be separate from workspaces and OAuth state.`);
    }
  }
  return real;
}

function digestPrivateFile(filename) {
  const resolved = fs.realpathSync.native(path.resolve(filename));
  const content = fs.readFileSync(resolved);
  return createHash('sha256').update(resolved).update('\0').update(content).digest('hex');
}

function defaultVisualDirectory() {
  return defaultStateRoot() + (process.platform === 'win32' ? '-Visual' : '-visual');
}

async function readVisualConfig(filename, roots, oauthState) {
  if (!filename) return;
  if (roots.length > 1) {
    throw new Error('Legacy --visual-qa-config supports a single workspace. Use --visual-qa-full for multiple workspaces.');
  }
  const workspace = roots[0];
  if (!path.isAbsolute(filename)) throw new Error('--visual-qa-config requires an absolute path.');
  const directory = fs.realpathSync.native(path.dirname(filename));
  for (const protectedPath of [...roots, oauthState]) {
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
  const workspaceInputs = Array.isArray(values.workspace)
    ? values.workspace
    : values.workspace ? [values.workspace] : [];
  if (!workspaceInputs.length) throw new Error('--workspace is required to serve a project.');
  const homeReal = directory(homedir());
  const roots = [...new Set(workspaceInputs.map(ws => {
    const resolved = directory(ws);
    if (resolved === path.parse(resolved).root || includesPath(resolved, homeReal) ||
        (process.platform === 'win32' && !/^[a-z]:\\.+/i.test(resolved))) {
      throw new Error('Choose one local project directory instead of a filesystem root or home directory.');
    }
    return resolved;
  }))];
  const updateWorkspaces = Boolean(values['update-workspaces']);
  if (roots.some((parent, i) => roots.some((child, j) => i !== j && includesPath(parent, child)))) {
    throw new Error('Choose non-overlapping workspace directories.');
  }
  const root = roots[0];
  const write = values.write ?? false;
  const bashFull = values['bash-full'] ?? false;
  const bashSafe = values['bash-safe'] ?? false;
  if (bashFull && bashSafe) throw new Error('Choose either --bash-safe or --bash-full, not both.');
  const bashMode = values.bashMode ?? (bashFull ? 'full' : bashSafe ? 'safe' : 'off');
  const images = values.images ?? false;
  if (bashMode === 'full' && !write) throw new Error('--bash-full requires explicit --write.');
  if (bashMode === 'safe' && !write) throw new Error('--bash-safe requires explicit --write.');
  if (values['visual-qa-config'] && (!write || bashMode !== 'full')) {
    throw new Error('Visual QA runs workspace scripts. Start with --write --bash-full or choose launcher permission 3.');
  }
  const visualQaFull = Boolean(values['visual-qa-full']);
  if (visualQaFull && values['visual-qa-config']) {
    throw new Error('Choose either --visual-qa-config or --visual-qa-full, not both.');
  }
  if (visualQaFull && !write) {
    throw new Error('--visual-qa-full requires explicit --write.');
  }
  if (values['codex-task-config'] && !write) {
    throw new Error('--codex-task-config requires explicit --write.');
  }
  const portValue = values.port ?? String(defaultPort);
  const port = Number(portValue);
  if (!/^\d+$/.test(portValue) || port < 1024 || port > 65535) {
    throw new Error('--port must be an integer between 1024 and 65535.');
  }

  const { origin, tunnel } = await routeFor(values, true, signal);
  signal?.throwIfAborted();
  const privateState = openState(values['state-dir'], Boolean(tunnel), roots);
  const stateDir = privateState.root;
  const visualQa = await readVisualConfig(values['visual-qa-config'], roots, stateDir);
  const checkpointBase = values['checkpoint-dir']
    ? assertSeparatePrivatePath(values['checkpoint-dir'], 'The checkpoint directory', [...roots, stateDir])
    : undefined;
  let checkpoints;
  if (checkpointBase) {
    const { checkpointDirectoryForRoot } = await import('../dist/extensions/checkpoint.js');
    checkpoints = roots.map(root => ({ root, directory: checkpointDirectoryForRoot(checkpointBase, root) }));
  }
  const diagnosticsPath = values['diagnostics-log']
    ? assertSeparatePrivatePath(values['diagnostics-log'], 'The diagnostics log path', [...roots, stateDir])
    : undefined;
  let skillsDir;
  if (values['skills-dir']) {
    const raw = values['skills-dir'];
    const expanded = raw === '~'
      ? homedir()
      : raw.startsWith('~/') || (process.platform === 'win32' && raw.startsWith('~\\'))
        ? path.join(homedir(), raw.slice(2))
        : raw;
    const absolute = path.resolve(expanded);
    let stat;
    try {
      stat = fs.lstatSync(absolute);
    } catch {
      throw new Error('The skills directory does not exist.');
    }
    if (stat.isSymbolicLink() || !stat.isDirectory()) {
      throw new Error('The skills directory must be a real directory.');
    }
    skillsDir = directory(absolute);
    if (skillsDir === path.parse(skillsDir).root || includesPath(skillsDir, homeReal) ||
        (process.platform === 'win32' && !/^[a-z]:\\.+/i.test(skillsDir))) {
      throw new Error('Choose a dedicated skills directory instead of a filesystem root or home directory.');
    }
    if (includesPath(stateDir, skillsDir) || includesPath(skillsDir, stateDir)) {
      throw new Error('The skills directory must be separate from OAuth state.');
    }
    for (const root of roots) {
      if (includesPath(root, skillsDir) || includesPath(skillsDir, root)) {
        throw new Error('The skills directory must be separate from registered workspaces.');
      }
    }
  }
  const allowGuestCommand = Boolean(values['allow-guest-command']);
  if (allowGuestCommand && !values['execution-config']) {
    throw new Error('--allow-guest-command requires --execution-config.');
  }
  const sortedRoots = [...roots].sort();
  const binding = {
    version: 1,
    origin,
    root,
    ...(roots.length > 1 && { roots: sortedRoots.join('\0') }),
    write,
    bashFull,
    ...(bashMode === 'safe' && { bashSafe: true }),
    images,
    ...(checkpointBase && { checkpointDir: checkpointBase }),
    ...(visualQa && { visualQa: visualQa.digest }),
    ...(visualQaFull && { visualQaFull: true }),
    ...(values['codex-debate-config'] && { codexDebate: digestPrivateFile(values['codex-debate-config']) }),
    ...(values['codex-task-config'] && { codexTasks: digestPrivateFile(values['codex-task-config']) }),
    ...(values['execution-config'] && { execution: digestPrivateFile(values['execution-config']) }),
    ...(allowGuestCommand && { allowGuestCommand: true })
  };
  const [{ startBackend }, { createGeminiGateway }] = await Promise.all([
    import('../dist/http.js'), import('../gateway/gemini.mjs')
  ]);
  const lease = acquireServerLease(privateState);
  let backend;
  let gateway;
  let listener;
  let activeFunnel;
  try {
    const pending = prepareBinding(privateState, binding, updateWorkspaces);
    backend = await startBackend({
      requireWorkspaceId: pending.requireWorkspaceId,
      root,
      roots,
      write,
      bashMode,
      bashFull: bashMode === 'full',
      images,
      checkpoints,
      skillCatalogFile: values['skills-config'],
      skillsDir,
      diagnosticsPath,
      visualQaConfig: visualQa?.config,
      visualQaFull,
      visualQaRoots: visualQaFull ? roots : undefined,
      codexDebateConfig: values['codex-debate-config'] ? path.resolve(values['codex-debate-config']) : undefined,
      codexTaskConfig: values['codex-task-config'] ? path.resolve(values['codex-task-config']) : undefined,
      executionConfig: values['execution-config'] ? path.resolve(values['execution-config']) : undefined,
      allowGuestCommand
    });
    gateway = createGeminiGateway({ origin, stateDir, upstreamPort: backend.port, upstreamToken: backend.token, privateState });
    let ready = false;
    listener = createServer({ keepAliveTimeout: 70_000, headersTimeout: 75_000, requestTimeout: 135_000 }, (req, res) => {
      if (!ready) return res.writeHead(503, { 'Retry-After': '1' }).end();
      gateway.app(req, res);
    });
    listener.listen(port, loopback);
    await once(listener, 'listening');
    signal?.throwIfAborted();
    activeFunnel = await tunnel?.start({ localPort: port, signal });
    signal?.throwIfAborted();
    pending.commit();
    ready = true;
  } catch (error) {
    await Promise.allSettled([closeListener(listener), backend?.close(), activeFunnel?.close()]);
    try { gateway?.close(); } finally { lease.close(); }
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
      try { gateway.close(); } finally { lease.close(); }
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
  return { origin, stateDir, close: () => close(), done, updateWorkspaces };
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
  const visual = {
    'update-workspaces': { type: 'boolean' },
    'skills-dir': { type: 'string' },
    'skills-config': { type: 'string' },
    'visual-qa-config': { type: 'string' },
    'visual-qa-full': { type: 'boolean' }
  };
  const common = { ...state, origin: { type: 'string' }, tailscale: { type: 'boolean' }, 'funnel-port': { type: 'string' } };
  const options = command === 'serve' ? {
    ...common, ...visual,
    workspace: { type: 'string', multiple: true },
    port: { type: 'string' },
    write: { type: 'boolean' },
    'bash-safe': { type: 'boolean' },
    'bash-full': { type: 'boolean' },
    images: { type: 'boolean' },
    'checkpoint-dir': { type: 'string' },
    'diagnostics-log': { type: 'string' },
    'codex-debate-config': { type: 'string' },
    'codex-task-config': { type: 'string' },
    'execution-config': { type: 'string' },
    'allow-guest-command': { type: 'boolean' }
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
        start: ({ workspace, write, bashMode, bashFull, images, publicPort: selectedPort, stateDir, signal, updateWorkspaces }) => startRuntime({
          values: { workspace, write, images, tailscale: true, bashMode, 'bash-full': bashFull,
            'update-workspaces': updateWorkspaces ?? values['update-workspaces'],
            'bash-safe': bashMode === 'safe', 'funnel-port': String(selectedPort),
            'state-dir': stateDir ?? values['state-dir'], 'skills-dir': values['skills-dir'],
            'skills-config': values['skills-config'], 'visual-qa-config': values['visual-qa-config'],
            'visual-qa-full': values['visual-qa-full'] },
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
