import assert from 'node:assert/strict';
import path from 'node:path';
import { PassThrough, Writable } from 'node:stream';
import test from 'node:test';
import { runSetup } from '../bin/setup.mjs';

function terminal() {
  const input = new PassThrough();
  let transcript = '';
  let resolveUpdate;
  const output = new Writable({
    write(chunk, _encoding, next) {
      transcript += chunk.toString();
      resolveUpdate?.();
      next();
    }
  });
  return {
    input,
    output,
    get transcript() { return transcript; },
    async waitFor(text) {
      while (!transcript.includes(text)) {
        await new Promise(resolve => { resolveUpdate = resolve; });
      }
    },
    async answer(question, value) {
      await this.waitFor(question);
      input.write(value + '\n');
    }
  };
}

function fakeWorker() {
  const stopped = Promise.withResolvers();
  let closes = 0;
  return {
    worker: {
      origin: 'https://fixture.example.test:8443',
      stateDir: '/test/state',
      done: stopped.promise,
      async close() {
        closes += 1;
        stopped.resolve({ code: 0 });
      }
    },
    get closes() { return closes; },
    stop(outcome) { stopped.resolve(outcome); }
  };
}

const project = path.resolve('workspace with spaces');

test('launcher picks explicit permissions and enrolls Gemini in the same terminal', { timeout: 3000 }, async () => {
  const screen = terminal();
  const runtime = fakeWorker();
  const called = [];
  const redirectUri = 'https://oauth-redirect.googleusercontent.com/r/example';
  const setup = runSetup({
    ...screen,
    start({ signal, ...input }) {
      assert.equal(signal.aborted, false);
      called.push(input);
      return runtime.worker;
    },
    enroll(input) {
      called.push(input);
      return { clientId: 'fixture-id', clientSecret: 'fixture-secret', setupKey: 'fixture-key' };
    }
  });
  await screen.answer('Project folder', 'relative-path');
  await screen.answer('Enter an absolute folder path.', `"${project}"`);
  await screen.answer('Choose 1, 2, or 3', '3');
  await screen.answer('Funnel HTTPS port', '8443');
  await screen.answer('Paste the Gemini redirect URI', redirectUri);
  await screen.waitFor('Press Ctrl+C to stop.');
  assert.deepEqual(called, [
    { workspace: project, write: true, bashFull: true, images: true, publicPort: 8443 },
    { origin: runtime.worker.origin, stateDir: runtime.worker.stateDir, redirectUri }
  ]);
  assert.match(screen.transcript, /fixture\.example\.test:8443\/mcp/);
  assert.match(screen.transcript, /fixture-id[\s\S]*fixture-secret[\s\S]*fixture-key[\s\S]*Continue to Gemini/);
  screen.input.end();
  await setup;
  assert.equal(runtime.closes, 1);
});

test('launcher defaults to read-only and reports Funnel failure during enrollment prompt', { timeout: 3000 }, async () => {
  const screen = terminal();
  const runtime = fakeWorker();
  const setup = runSetup({
    ...screen,
    start({ signal, ...input }) {
      assert.equal(signal.aborted, false);
      assert.deepEqual(input, { workspace: project, write: false, bashFull: false, images: false, publicPort: 443 });
      return runtime.worker;
    },
    enroll() { assert.fail('No enrollment was requested.'); }
  });
  await screen.answer('Project folder', project);
  await screen.answer('Choose 1, 2, or 3', '');
  await screen.answer('Funnel HTTPS port', '');
  await screen.waitFor('Paste the Gemini redirect URI');
  runtime.stop({ code: 1 });
  await assert.rejects(setup, /Tailscale Funnel stopped/);
  assert.equal(runtime.closes, 1);
  screen.input.end();
});

test('EOF and Ctrl+C cancel an in-progress startup', { timeout: 3000 }, async (context) => {
  for (const outcome of ['EOF', 'SIGINT']) {
    await context.test(outcome, async () => {
      const screen = terminal();
      const started = Promise.withResolvers();
      const setup = runSetup({
        ...screen,
        start({ signal }) {
          started.resolve(signal);
          return new Promise((_, reject) => signal.addEventListener('abort', () => reject(signal.reason), { once: true }));
        },
        enroll() { assert.fail('No enrollment was requested.'); }
      });
      await screen.answer('Project folder', project);
      await screen.answer('Choose 1, 2, or 3', '');
      await screen.answer('Funnel HTTPS port', '');
      const startupSignal = await started.promise;
      if (outcome === 'EOF') screen.input.end();
      else process.emit('SIGINT');
      await setup;
      assert.equal(startupSignal.aborted, true);
      screen.input.end();
    });
  }
});

test('setup changes only the workspace after an explicit local confirmation', { timeout: 5000 }, async t => {
  for (const answer of ['', 'UPDATE']) {
    await t.test(answer || 'cancel', async () => {
      const screen = terminal();
      const runtime = fakeWorker();
      const calls = [];
      const setup = runSetup({
        ...screen,
        start(options) {
          calls.push(options);
          if (!options.updateWorkspaces) throw Object.assign(new Error('Changed project'), { code: 'WORKSPACE_UPDATE_REQUIRED' });
          return { ...runtime.worker, updateWorkspaces: true };
        },
        enroll() { assert.fail('The old enrollment should be retained.'); }
      });
      await screen.answer('Project folder', project);
      await screen.answer('Choose 1, 2, or 3', '2');
      await screen.answer('Funnel HTTPS port', '');
      await screen.answer('Type UPDATE', answer);
      if (answer) {
        await screen.answer('Paste the Gemini redirect URI', '');
        await screen.waitFor('Press Ctrl+C');
        screen.input.end();
      }
      await setup;
      assert.equal(calls.length, answer ? 2 : 1);
      if (answer) assert.deepEqual(calls[1], { ...calls[0], updateWorkspaces: true });
      assert.match(screen.transcript, answer ? /list_workspaces/ : /unchanged/);
    });
  }
});
