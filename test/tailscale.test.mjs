import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import test from 'node:test';
import { prepareTailscale } from '../bin/tailscale.mjs';

const device = 'device.tailnet.ts.net';
const localPort = 8798;
const target = `http://127.0.0.1:${localPort}`;
const nodeStatus = {
  BackendState: 'Running',
  Self: {
    Online: true,
    DNSName: `${device}.`,
    CapMap: {
      https: null,
      funnel: null,
      'https://tailscale.com/cap/funnel-ports?ports=443,8443,10000': null
    }
  }
};

function mapping(port, proxy = target) {
  const endpoint = `${device}:${port}`;
  return {
    TCP: { [port]: { HTTPS: true } },
    Web: { [endpoint]: { Handlers: { '/': { Proxy: proxy } } } },
    AllowFunnel: { [endpoint]: true }
  };
}

function fixture({ status = nodeStatus, initial = null, funnelInitial = initial, ready, onLaunch, onPoll } = {}) {
  const calls = [];
  const kills = [];
  const child = new EventEmitter();
  let running = false;
  child.kill = signal => {
    kills.push(signal);
    running = false;
    child.emit('exit', null, signal);
    return true;
  };
  return {
    calls, kills, child,
    async readJson(args) {
      calls.push(args);
      if (args[0] === 'status') return status;
      if (args[0] === 'serve') return initial;
      if (running) onPoll?.();
      return running ? ready : funnelInitial;
    },
    launch(args) {
      calls.push(args);
      running = true;
      onLaunch?.(child);
      return child;
    }
  };
}

function readOnlyCalls(calls) {
  assert.ok(calls.every(args => args[0] === 'status' || args[1] === 'status'), JSON.stringify(calls));
}

test('preparation resolves the Funnel origin and enrollment only reads connection status', async () => {
  const cli = fixture({ initial: mapping(443) });
  const enrollment = await prepareTailscale({ requireFree: false }, cli);
  assert.equal(enrollment.origin, `https://${device}`);
  assert.deepEqual(cli.calls, [['status', '--json', '--peers=false']]);
  await assert.rejects(enrollment.start({ localPort }), /port 443 is already in use/);
  readOnlyCalls(cli.calls);
});

test('preparation stops before changing Tailscale on offline, unapproved, or unverified nodes', async () => {
  for (const [status, expected] of [
    [{ ...nodeStatus, BackendState: 'NeedsLogin' }, /offline/],
    [{ ...nodeStatus, Self: { ...nodeStatus.Self, DNSName: 'device.example.com.' } }, /hostname/],
    [{ ...nodeStatus, Self: { ...nodeStatus.Self, CapMap: { https: null } } }, /grant this device Funnel/],
    [{ ...nodeStatus, Self: { ...nodeStatus.Self,
      CapMap: { https: null, funnel: null, 'https://tailscale.com/cap/funnel-ports?ports=443': null }
    } }, /does not authorize Funnel port 8443/]
  ]) {
    const cli = fixture({ status });
    await assert.rejects(prepareTailscale({ publicPort: 8443 }, cli), expected);
    readOnlyCalls(cli.calls);
  }
});

test('Serve, Funnel, and foreground routes on the selected port all block launch', async () => {
  const cases = [
    { initial: { TCP: { 443: { TCPForward: '127.0.0.1:9999' } } } },
    { initial: { Web: { [`${device}:443`]: { Handlers: { '/private': { Proxy: target } } } } } },
    { initial: null, funnelInitial: { AllowFunnel: { [`${device}:443`]: true } } },
    { initial: { Foreground: { 'session-id': mapping(443) } } },
    { initial: { Services: { 'svc:some-service': { TCP: { 443: { HTTPS: true } } } } } }
  ];
  for (const options of cases) {
    const cli = fixture(options);
    await assert.rejects(prepareTailscale({}, cli), /port 443 is already in use/);
    readOnlyCalls(cli.calls);
  }
  for (const initial of [[], { Web: { 'unexpected-endpoint': {} } }, { UnrecognizedRoutes: {} }]) {
    const cli = fixture({ initial });
    await assert.rejects(prepareTailscale({}, cli), /Could not verify/);
    readOnlyCalls(cli.calls);
  }
});

test('start checks the port again after preparation', async () => {
  const initial = {};
  const cli = fixture({ initial });
  const plan = await prepareTailscale({}, cli);
  Object.assign(initial, mapping(443));
  await assert.rejects(plan.start({ localPort }), /port 443 is already in use/);
  readOnlyCalls(cli.calls);
});

test('a foreground Funnel on a different port does not replace an existing route', async () => {
  const otherRoute = mapping(443, 'http://127.0.0.1:8001');
  const before = structuredClone(otherRoute);
  const cli = fixture({ initial: otherRoute, ready: { ...otherRoute, Foreground: { own: mapping(8443) } } });
  const plan = await prepareTailscale({ publicPort: 8443 }, cli);
  assert.equal(plan.origin, `https://${device}:8443`);
  const tunnel = await plan.start({ localPort });
  assert.deepEqual(cli.calls.filter(args => args[1]?.startsWith('--https')), [['funnel', '--https=8443', target]]);
  assert.deepEqual(otherRoute, before);
  await tunnel.close();
  await tunnel.close();
  assert.deepEqual(await tunnel.done, { code: null, signal: 'SIGINT' });
  assert.deepEqual(cli.kills, ['SIGINT']);
  assert.ok(cli.calls.every(args => !args.includes('off') && !args.includes('reset') && !args.includes('--bg')));
});

test('readiness accepts the same exact route at the top level of status', async () => {
  const cli = fixture({ ready: mapping(443) });
  const plan = await prepareTailscale({}, cli);
  const tunnel = await plan.start({ localPort });
  cli.child.emit('exit', 1, null);
  assert.deepEqual(await tunnel.done, { code: 1, signal: null });
  await tunnel.close();
  assert.deepEqual(cli.kills, []);
});

test('wrong proxy, early exit, and cancellation cannot leave a Funnel child running', async () => {
  const wrong = fixture({ ready: { Foreground: { own: mapping(443, 'http://127.0.0.1:8500') } } });
  let plan = await prepareTailscale({}, wrong);
  await assert.rejects(plan.start({ localPort }), /conflicting port 443 mapping/);
  assert.deepEqual(wrong.kills, ['SIGINT']);

  const exited = fixture({ ready: null, onLaunch: child => queueMicrotask(() => child.emit('exit', 23, null)) });
  plan = await prepareTailscale({}, exited);
  await assert.rejects(plan.start({ localPort }), /exited before it was ready/);
  assert.deepEqual(exited.kills, []);

  const abort = new AbortController();
  const cancelled = fixture({ ready: null, onPoll: () => abort.abort() });
  plan = await prepareTailscale({}, cancelled);
  await assert.rejects(plan.start({ localPort, signal: abort.signal }), { name: 'AbortError' });
  assert.deepEqual(cancelled.kills, ['SIGINT']);
});

test('a foreground child that never appears in daemon status is stopped at the readiness deadline', async () => {
  const cli = fixture({ ready: null });
  const plan = await prepareTailscale({}, { ...cli, readyTimeout: 15, pollInterval: 1 });
  await assert.rejects(plan.start({ localPort }), /startup timed out/);
  assert.deepEqual(cli.kills, ['SIGINT']);
});
