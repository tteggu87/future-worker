import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { realpathSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { createVisualQa, visualQaOptionsSchema } from '../dist/visualQa.js';

const fixtureImage = Buffer.from('UklGRh4AAABXRUJQVlA4TBEAAAAvAQAAAAdQxmpXq/+BiOh/AAA=', 'base64');
const sha256 = createHash('sha256').update(fixtureImage).digest('hex');
const requestSignal = () => new AbortController().signal;

async function withWorkspace(check) {
  const temp = await mkdtemp(path.join(tmpdir(), 'future-worker-qa-test-'));
  const root = realpathSync.native(temp);
  const workspace = path.join(root, 'workspace');
  const capture = path.join(workspace, 'qa-shots', 'fixture-run');
  const config = {
    project: 'example', preset: 'desktop', build_script: 'build', capture_script: 'check:visual',
    drive: { remote: 'drive:example', folder_id: 'controlled-folder', config: path.join(root, 'rclone.conf') }
  };
  let service;
  try {
    await mkdir(capture, { recursive: true });
    await writeFile(path.join(capture, 'desktop.webp'), fixtureImage);
    await writeFile(path.join(workspace, 'package.json'), JSON.stringify({
      scripts: { build: 'node build.mjs', 'check:visual': 'node capture.mjs' }
    }));
    await writeFile(path.join(workspace, 'build.mjs'), `import { writeFileSync } from 'node:fs'; writeFileSync('built', 'yes');`);
    await writeFile(path.join(workspace, 'capture.mjs'), `
      import { appendFileSync, readFileSync } from 'node:fs';
      readFileSync('built');
      appendFileSync('capture-count', 'called\\n');
      const report = JSON.parse(readFileSync('report.json', 'utf8'));
      console.log(JSON.stringify(report));
      process.exitCode = report.status === 'passed' ? 0 : 1;
    `);
    async function report(relative = 'qa-shots/fixture-run/desktop.webp', status = 'passed', hash = sha256) {
      await writeFile(path.join(workspace, 'report.json'), JSON.stringify({
        status, shots: [{ path: relative, bytes: fixtureImage.length, sha256: hash }]
      }));
    }
    await report();
    const runs = new Map();
    let last = null;
    let snapshot;
    const drive = {
      async completed(project, preset, runId) {
        assert.equal(project, config.project);
        assert.equal(preset, config.preset);
        return runs.get(runId) ?? null;
      },
      async publish({ runId, artifacts, status }) {
        assert.equal(artifacts.length, 1);
        const [file] = artifacts;
        assert.equal(file.sha256, sha256);
        assert.equal(file.fileName, 'desktop.webp');
        assert.equal(path.relative(root, file.filename).startsWith('..'), true);
        assert.deepEqual(await readFile(file.filename), fixtureImage);
        snapshot = file.filename;
        const published = { run_id: runId, status, folder_url: 'https://drive.google.com/drive/folders/fixture', images: [] };
        runs.set(runId, published);
        last = published;
        return published;
      },
      async latest() { return last; }
    };
    service = createVisualQa({ config, workspace }, drive);
    await check({ config, workspace, root, report, service, drive, snapshot: () => snapshot });
  } finally {
    await service?.close();
    await rm(temp, { recursive: true, force: true });
  }
}

test('Visual QA builds and stages a verified shot, then replays through Drive after restart', async () => {
  await withWorkspace(async ({ config, workspace, service, drive, snapshot }) => {
    assert.equal(await service.latest(requestSignal()), null);
    const pending = service.run('first-operation', requestSignal());
    assert.throws(() => service.run('another-operation', requestSignal()), /already active/);
    const original = await pending;
    assert.equal(original.status, 'passed');
    assert.match(original.run_id, /^[a-f\d-]{36}$/);
    assert.deepEqual(await service.latest(requestSignal()), original);
    await assert.rejects(readFile(snapshot()), { code: 'ENOENT' });
    await service.close();
    const restarted = createVisualQa({ config, workspace }, drive);
    try {
      assert.deepEqual(await restarted.run('first-operation', requestSignal()), original);
      assert.equal(await readFile(path.join(workspace, 'capture-count'), 'utf8'), 'called\n');
    } finally {
      await restarted.close();
    }
  });
});

test('Visual QA preserves a failed check but denies linked files and unmatched hashes', async () => {
  await withWorkspace(async ({ service, workspace, root, report }) => {
    await report(undefined, 'failed');
    assert.equal((await service.run('visible-check-failure', requestSignal())).status, 'failed');
    await report(undefined, 'passed', '0'.repeat(64));
    await assert.rejects(service.run('mismatched-hash', requestSignal()), /does not match/);
    const external = path.join(root, 'outside');
    await mkdir(external);
    await writeFile(path.join(external, 'desktop.webp'), fixtureImage);
    await symlink(external, path.join(workspace, 'qa-shots', 'linked'), process.platform === 'win32' ? 'junction' : 'dir');
    await report('qa-shots/linked/desktop.webp');
    await assert.rejects(service.run('workspace-escape', requestSignal()), /outside|symlink/);
    await report('qa-shots/../outside.webp');
    await assert.rejects(service.run('invalid-report-path', requestSignal()), /Capture report is invalid/);
    assert.equal((await service.latest(requestSignal())).status, 'failed');
  });
});

test('Visual QA script names cannot introduce shell syntax', () => {
  const result = visualQaOptionsSchema.safeParse({
    project: 'example', preset: 'desktop', capture_script: 'a; echo invalid',
    drive: { remote: 'drive:example', folder_id: 'controlled-folder', config: path.resolve('rclone.conf') }
  });
  assert.equal(result.success, false);
});

test('Visual QA continues after the first caller disconnects and joins the same operation', async () => {
  await withWorkspace(async ({ config, workspace, drive }) => {
    let release;
    const paused = new Promise(resolve => { release = resolve; });
    const service = createVisualQa({ config, workspace }, {
      ...drive,
      async completed(...args) {
        await paused;
        return drive.completed(...args);
      }
    });
    try {
      const caller = new AbortController();
      assert.deepEqual(await service.submit('detached', 0, caller.signal), { status: 'running', operation_id: 'detached' });
      const waiting = service.submit('detached', 8_000, caller.signal);
      caller.abort();
      await assert.rejects(waiting, { name: 'AbortError' });
      await assert.rejects(service.submit('unrelated', 0, requestSignal()), /already active/);
      release();
      const result = await service.submit('detached', 8_000, requestSignal());
      assert.equal(result.status, 'passed');
      assert.deepEqual(await service.submit('detached', 0, requestSignal()), result);
      assert.equal(await readFile(path.join(workspace, 'capture-count'), 'utf8'), 'called\n');
    } finally {
      release();
      await service.close();
    }
  });
});
