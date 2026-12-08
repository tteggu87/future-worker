import { execFile, spawn } from 'node:child_process';
import { accessSync, constants, statSync } from 'node:fs';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { promisify } from 'node:util';

const exec = promisify(execFile);
const publicPorts = [443, 8443, 10000];
const statusTimeout = 4_000;
const readyTimeout = 12_000;
const capability = 'https://tailscale.com/cap/funnel-ports';
const label = '[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?';
const funnelHostname = new RegExp(`^${label}\\.${label}\\.ts\\.net$`);
const configKeys = new Set(['TCP', 'Web', 'AllowFunnel', 'Foreground', 'Services', 'Tun']);

function findTailscale() {
  const windows = process.platform === 'win32';
  const localDirectory = directory => windows ? /^[a-z]:[\\/]/i.test(directory) : path.isAbsolute(directory);
  const fromPath = (process.env.PATH ?? '').split(path.delimiter)
    .map(directory => directory.trim().replace(/^"|"$/g, ''))
    .filter(localDirectory)
    .map(directory => path.join(directory, windows ? 'tailscale.exe' : 'tailscale'));
  const programFiles = [process.env.ProgramW6432, process.env.ProgramFiles, process.env['ProgramFiles(x86)']]
    .filter(directory => directory && localDirectory(directory))
    .map(directory => path.join(directory, 'Tailscale', 'tailscale.exe'));
  const known = process.platform === 'darwin' ? [
    '/opt/homebrew/bin/tailscale', '/usr/local/bin/tailscale', '/Applications/Tailscale.app/Contents/MacOS/Tailscale'
  ] : [];
  const candidates = windows ? [...programFiles, ...fromPath] : [...fromPath, ...known];
  for (const executable of new Set(candidates)) {
    try {
      if (!statSync(executable).isFile()) continue;
      accessSync(executable, constants.X_OK);
      return executable;
    } catch (error) {
      if (!['ENOENT', 'ENOTDIR', 'EACCES', 'EPERM'].includes(error.code)) throw error;
    }
  }
  throw new Error('Tailscale CLI was not found. Install Tailscale and sign in before starting Funnel.');
}

function localCli() {
  const executable = findTailscale();
  const shared = {
    windowsHide: true,
    ...(process.platform === 'darwin' && { env: { ...process.env, TAILSCALE_BE_CLI: '1' } })
  };
  return {
    async readJson(args, { signal, timeout = statusTimeout } = {}) {
      const name = args.filter(argument => !argument.startsWith('--')).join(' ');
      let stdout;
      try {
        ({ stdout } = await exec(executable, args, { ...shared, signal, timeout, maxBuffer: 1024 * 1024 }));
      } catch {
        signal?.throwIfAborted();
        throw new Error(`Could not read Tailscale ${name}. Check that Tailscale is running and update it if needed.`);
      }
      try {
        return JSON.parse(stdout);
      } catch {
        throw new Error(`Tailscale ${name} did not return valid JSON. Check that the current CLI supports JSON status.`);
      }
    },
    launch(args) {
      return spawn(executable, args, { ...shared, stdio: 'ignore' });
    }
  };
}

function hostnameFor(status, publicPort) {
  const self = status?.Self;
  if (status?.BackendState !== 'Running' || self?.Online !== true) {
    throw new Error('Tailscale is offline. Sign in and connect this device before starting Funnel.');
  }
  const hostname = typeof self.DNSName === 'string' ? self.DNSName.toLowerCase().replace(/\.$/, '') : '';
  if (!funnelHostname.test(hostname)) throw new Error('Tailscale did not report a device .ts.net hostname. Check MagicDNS.');
  const attributes = new Set([...Object.keys(self.CapMap ?? {}), ...(Array.isArray(self.Capabilities) ? self.Capabilities : [])]);
  if (!attributes.has('https') || !attributes.has('funnel')) {
    throw new Error('Enable HTTPS and grant this device Funnel access in Tailscale before starting Future Worker.');
  }
  const portAttributes = [...attributes].filter(attribute => typeof attribute === 'string' && attribute.startsWith(`${capability}?`));
  const listedPorts = portAttributes.length === 1 ? new URL(portAttributes[0]).searchParams.getAll('ports') : [];
  const allowed = listedPorts.length === 1 && listedPorts[0].split(',').some(part => {
    if (part === String(publicPort)) return true;
    const range = /^(\d{1,5})-(\d{1,5})$/.exec(part);
    return range && Number(range[1]) <= publicPort && Number(range[2]) >= publicPort && Number(range[2]) <= 65535;
  });
  if (!allowed) throw new Error(`Tailscale policy does not authorize Funnel port ${publicPort} on this device.`);
  return hostname;
}

function configObject(value) {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error('Could not verify the existing Tailscale routes from CLI status. No Funnel was started.');
  }
  return value;
}

function routesOnPort(config, port) {
  if (config === null) return [];
  const matching = [];
  const root = configObject(config);
  const layers = [root, ...Object.values(configObject(root.Foreground ?? {})), ...Object.values(configObject(root.Services ?? {}))];
  for (const candidate of layers) {
    const layer = configObject(candidate);
    if (Object.keys(layer).some(key => !configKeys.has(key)) ||
      (layer !== root && (Object.keys(configObject(layer.Foreground ?? {})).length || Object.keys(configObject(layer.Services ?? {})).length))) {
      throw new Error('Could not verify the existing Tailscale routes from CLI status. No Funnel was started.');
    }
    const tcp = configObject(layer.TCP ?? {});
    const web = configObject(layer.Web ?? {});
    const allowed = configObject(layer.AllowFunnel ?? {});
    const tcpPorts = Object.keys(tcp).map(key => /^\d{1,5}$/.test(key) && Number(key));
    const hostPorts = [...Object.keys(web), ...Object.keys(allowed)].map(key => Number(/^[^\s]+:(\d{1,5})$/.exec(key)?.[1]));
    if ([...tcpPorts, ...hostPorts].some(value => !value || value > 65535)) {
      throw new Error('Could not verify the existing Tailscale ports from CLI status. No Funnel was started.');
    }
    if (tcpPorts.includes(port) || hostPorts.includes(port)) matching.push(layer);
  }
  return matching;
}

function routeReady(config, port, hostname, target) {
  const matches = routesOnPort(config, port);
  if (matches.length === 0) return false;
  const layer = matches[0];
  const endpoint = `${hostname}:${port}`;
  const handlers = layer.Web?.[endpoint]?.Handlers;
  const otherEndpoint = [...Object.keys(layer.Web ?? {}), ...Object.keys(layer.AllowFunnel ?? {})]
    .some(key => key.endsWith(`:${port}`) && key !== endpoint);
  if (matches.length !== 1 || otherEndpoint || layer.TCP?.[port]?.HTTPS !== true || layer.AllowFunnel?.[endpoint] !== true ||
    handlers?.['/']?.Proxy !== target || Object.keys(handlers).length !== 1) {
    throw new Error(`Tailscale reported a conflicting port ${port} mapping. Future Worker closed its Funnel process.`);
  }
  return true;
}

function watchChild(child) {
  let exit;
  const done = new Promise(resolve => {
    const finish = (code, signal) => {
      exit ??= { code, signal };
      resolve(exit);
    };
    child.on('error', () => {
      if (child.pid === undefined) finish(null, null);
    });
    child.once('exit', finish);
  });
  let closing;
  return {
    get exited() { return exit !== undefined; },
    done,
    close() {
      return closing ??= (async () => {
        if (exit) return;
        child.kill('SIGINT');
        await Promise.race([done, delay(1_000, undefined, { ref: false })]);
        if (exit) return;
        child.kill('SIGKILL');
        await Promise.race([done, delay(1_000, undefined, { ref: false })]);
        if (!exit) throw new Error('Could not close the Future Worker Funnel process.');
      })();
    }
  };
}

export async function prepareTailscale({ publicPort = 443, requireFree = true, signal } = {}, injected = {}) {
  if (!publicPorts.includes(publicPort)) throw new Error('Choose a Funnel port of 443, 8443, or 10000.');
  signal?.throwIfAborted();
  const cli = injected.readJson && injected.launch ? injected : localCli();
  const { readJson, launch } = cli;
  const connection = ['status', '--json', '--peers=false'];
  const funnelStatus = ['funnel', 'status', '--json'];
  const serveStatus = ['serve', 'status', '--json'];
  const hostname = hostnameFor(await readJson(connection, { signal }), publicPort);
  const origin = new URL(`https://${hostname}:${publicPort}`).origin;

  async function checkFree(signal) {
    const configs = await Promise.all([readJson(serveStatus, { signal }), readJson(funnelStatus, { signal })]);
    if (configs.some(config => routesOnPort(config, publicPort).length > 0)) {
      throw new Error(`Tailscale port ${publicPort} is already in use by Serve or Funnel. Choose a free port or a different device.`);
    }
  }

  if (requireFree) await checkFree(signal);

  return {
    origin,
    async start({ localPort, signal }) {
      if (!Number.isInteger(localPort) || localPort < 1024 || localPort > 65535) throw new Error('Invalid local gateway port.');
      if (hostnameFor(await readJson(connection, { signal }), publicPort) !== hostname) {
        throw new Error('The Tailscale device changed during setup. Start Future Worker again.');
      }
      await checkFree(signal);
      signal?.throwIfAborted();

      const target = `http://127.0.0.1:${localPort}`;
      const tunnel = watchChild(launch(['funnel', `--https=${publicPort}`, target]));
      const deadline = performance.now() + (injected.readyTimeout ?? readyTimeout);
      const failIfExited = () => {
        if (tunnel.exited) throw new Error('Tailscale Funnel exited before it was ready. Check the port and device permissions.');
      };
      try {
        while (performance.now() < deadline) {
          failIfExited();
          const config = await readJson(funnelStatus, { signal, timeout: Math.min(statusTimeout, Math.max(1, Math.ceil(deadline - performance.now()))) });
          signal?.throwIfAborted();
          failIfExited();
          if (routeReady(config, publicPort, hostname, target)) return { close: tunnel.close, done: tunnel.done };
          await Promise.race([tunnel.done, delay(injected.pollInterval ?? 150, undefined, { signal })]);
        }
        throw new Error('Tailscale did not report the expected Funnel mapping before the startup timed out.');
      } catch (error) {
        await tunnel.close();
        throw error;
      }
    }
  };
}
