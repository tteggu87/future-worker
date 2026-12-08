import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { createVisualDrive } from '../dist/visualDrive.js';

const root = 'approved_root';
const folderMime = 'application/vnd.google-apps.folder';
const signal = new AbortController().signal;
const runOne = '00000000-0000-4000-8000-000000000001';
const runTwo = '00000000-0000-4000-8000-000000000002';
const sha = bytes => createHash('sha256').update(bytes).digest('hex');

function fixture({ expected = root, shortcut = false } = {}) {
  const calls = [];
  const nodes = [{ id: root, name: 'visual', mimeType: folderMime, parents: ['top_folder'], ...(shortcut && { shortcutDetails: {} }) }];
  let counter = 0;
  let dropLatest = false;
  const directory = (name, parent) => ({ id: `folder_${++counter}`, name, mimeType: folderMime, parents: [parent] });
  const child = (parent, name) => nodes.find(node => node.parents[0] === parent && node.name === name);
  const run = async args => {
    calls.push(args[0]);
    if (args[0] === 'lsjson') return Buffer.from(JSON.stringify([{ Name: 'visual', IsDir: true, ID: root }, { Name: 'unrelated', IsDir: true, ID: 'shortcut\ttarget' }]));
    if (args[0] === 'backend') {
      const [, , , filter] = args;
      const parent = filter.match(/^'([^']+)' in parents and /)?.[1];
      const name = filter.match(/name = '([^']+)'/)[1];
      return Buffer.from(JSON.stringify(nodes.filter(node => node.name === name && (!parent || node.parents[0] === parent))));
    }
    const target = args[0] === 'copyto' ? args[2] : args[1];
    const name = target.split(':')[1];
    const parent = args[args.indexOf('--drive-root-folder-id') + 1];
    if (args[0] === 'mkdir') {
      assert.ok(nodes.some(node => node.id === parent));
      nodes.push(directory(name, parent));
      return Buffer.alloc(0);
    }
    if (args[0] === 'cat') return child(parent, name).bytes;
    if (args[0] === 'copyto') {
      if (name === 'latest.json' && dropLatest) {
        dropLatest = false;
        throw new Error('interrupted publication');
      }
      const bytes = await fs.readFile(args[1]);
      const old = child(parent, name);
      if (old) assert.ok(args.includes('--ignore-times'));
      const node = { id: old?.id ?? `file_${++counter}`, name, parents: [parent], bytes,
        mimeType: name.endsWith('.webp') ? 'image/webp' : 'application/json', size: String(bytes.length), sha256Checksum: sha(bytes) };
      if (old) Object.assign(old, node);
      else nodes.push(node);
      return Buffer.alloc(0);
    }
    assert.fail(`unexpected command ${args[0]}`);
  };
  const drive = createVisualDrive({ remote: 'fixture:visual', folder_id: expected, config: '/unread/fixture.conf' }, '/isolated/workspace', run);
  return { drive, calls, nodes, interruptLatest: () => { dropLatest = true; } };
}

async function withArtifact(work) {
  const temp = await fs.mkdtemp(path.join(os.tmpdir(), 'future-worker-drive-fixture-'));
  try {
    const filename = path.join(temp, 'capture.webp');
    const bytes = Buffer.from('synthetic prevalidated capture');
    await fs.writeFile(filename, bytes);
    const artifact = { fileName: 'capture.webp', filename, sha256: sha(bytes) };
    return await work(artifact);
  } finally { await fs.rm(temp, { force: true, recursive: true }); }
}

function publication(artifact, runId = runOne) {
  return { project: 'demo', preset: 'browser', runId, status: 'failed', artifacts: [artifact], signal };
}

test('publishes private links and loads the latest completed run from Drive', () => withArtifact(async artifact => {
  const { drive, nodes, calls } = fixture();
  assert.equal(await drive.latest('demo', 'browser', signal), null);
  const first = await drive.publish(publication(artifact));
  assert.equal(first.status, 'failed');
  assert.equal(first.run_id, runOne);
  assert.match(first.folder_url, /^https:\/\/drive\.google\.com\/drive\/folders\//);
  assert.deepEqual(first.images.map(({ file_name, sha256 }) => ({ file_name, sha256 })), [{ file_name: 'capture.webp', sha256: artifact.sha256 }]);
  assert.match(first.images[0].url, /^https:\/\/drive\.google\.com\/file\/d\/file_\d+\/view$/);
  assert.deepEqual(await drive.latest('demo', 'browser', signal), first);
  const second = await drive.publish({ ...publication(artifact, runTwo), status: 'passed' });
  const uploadCount = calls.filter(call => call === 'copyto').length;
  assert.deepEqual(await drive.completed('demo', 'browser', runOne, signal), first);
  assert.deepEqual(await drive.publish(publication(artifact)), first);
  assert.deepEqual(await drive.latest('demo', 'browser', signal), second);
  assert.equal(calls.filter(call => call === 'copyto').length, uploadCount);
  assert.equal(nodes.filter(node => node.name === 'latest.json').length, 1);
}));

test('recovers a completed run after interruption before the latest pointer', () => withArtifact(async artifact => {
  const { drive, interruptLatest } = fixture();
  interruptLatest();
  await assert.rejects(drive.publish(publication(artifact)), /interrupted publication/);
  assert.equal(await drive.latest('demo', 'browser', signal), null);
  const recovered = await drive.completed('demo', 'browser', runOne, signal);
  assert.equal(recovered.run_id, runOne);
  assert.deepEqual(await drive.latest('demo', 'browser', signal), recovered);
}));

test('rejects an unexpected root ID, shortcuts, and changed artifact bytes', () => withArtifact(async artifact => {
  for (const options of [{ expected: 'incorrect_id' }, { shortcut: true }]) {
    const { drive, calls } = fixture(options);
    await assert.rejects(drive.publish(publication(artifact)), /approved folder ID|Shortcuts/);
    assert.equal(calls.some(call => ['mkdir', 'copyto'].includes(call)), false);
  }
  const { drive, calls } = fixture();
  await fs.writeFile(artifact.filename, 'changed fixture');
  await assert.rejects(drive.publish(publication(artifact)), /changed before Google Drive upload/);
  assert.equal(calls.includes('copyto'), false);
}));


test('checks image ancestry and digest before latest or replay links are returned', () => withArtifact(async artifact => {
  const { drive, nodes } = fixture();
  const result = await drive.publish(publication(artifact));
  const remoteImage = nodes.find(node => node.mimeType === 'image/webp');
  delete remoteImage.sha256Checksum;
  remoteImage.md5Checksum = createHash('md5').update(remoteImage.bytes).digest('hex');
  assert.deepEqual(await drive.latest('demo', 'browser', signal), result);
  remoteImage.bytes = Buffer.from('different valid-sized fixture');
  remoteImage.size = String(remoteImage.bytes.length);
  remoteImage.md5Checksum = createHash('md5').update(remoteImage.bytes).digest('hex');
  await assert.rejects(drive.latest('demo', 'browser', signal), /no longer matches its SHA-256/);
  remoteImage.parents = ['different_folder'];
  await assert.rejects(drive.completed('demo', 'browser', runOne, signal), /missing or has moved/);
}));
