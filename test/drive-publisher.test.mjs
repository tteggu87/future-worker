import assert from "node:assert/strict";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { VisualPublicationPending, VisualPublisher } from "../dist/visualQa/drivePublisher.js";

// Valid 1x1 lossless WebP (RIFF + WEBP + VP8L)
const VALID_WEBP_A = Buffer.from(
  "UklGRh4AAABXRUJQVlA4TBEAAAAvAAAAAAfQ//73v/+BiOh/AAA=",
  "base64"
);
// Second distinct valid 1x1 WebP payload for diff/overview artifacts
const VALID_WEBP_B = Buffer.from(
  "UklGRiIAAABXRUJQVlA4IBYAAAAwAQCdASoBAAEADsD+JaQAA3AAAAAA",
  "base64"
);

function sha256(bytes) {
  return createHash("sha256").update(bytes).digest("hex");
}

function makeJobId() {
  return randomBytes(32).toString("base64url");
}

function makePrivateDir(parent, name) {
  const dir = name ? path.join(parent, name) : fs.mkdtempSync(path.join(os.tmpdir(), "fw-drive-pub-"));
  if (name) fs.mkdirSync(dir, { mode: 0o700 });
  if (process.platform !== "win32") fs.chmodSync(dir, 0o700);
  return fs.realpathSync.native(dir);
}

function writePrivateFile(filename, content) {
  fs.writeFileSync(filename, content, { mode: 0o600 });
  if (process.platform !== "win32") fs.chmodSync(filename, 0o600);
}

class FakeVisualDrive {
  constructor(rootId = "drive_root_0001") {
    this.rootId = rootId;
    this.seq = 0;
    this.folders = new Map();
    this.trashed = [];
    this.calls = [];
    this.hooks = {};
    this.folders.set(rootId, { id: rootId, parentId: null, name: "visual-qa", folders: new Map(), files: new Map() });
  }

  nextId(prefix) {
    this.seq += 1;
    return `${prefix}_${String(this.seq).padStart(4, "0")}`;
  }

  getFolder(id) {
    const entry = this.folders.get(id);
    if (!entry) throw new Error(`Unknown fake folder ${id}`);
    return entry;
  }

  readRemoteJson(parentId, name) {
    const file = this.getFolder(parentId).files.get(name);
    return file ? JSON.parse(file.bytes.toString("utf8")) : undefined;
  }

  findFolderByPath(...segments) {
    let currentId = this.rootId;
    for (const seg of segments) {
      const next = this.getFolder(currentId).folders.get(seg);
      if (!next) return undefined;
      currentId = next;
    }
    return currentId;
  }

  createSink() {
    const drive = this;
    return {
      async folder(parentId, name, signal) {
        signal.throwIfAborted();
        drive.calls.push({ op: "folder", parentId, name });
        if (drive.hooks.folder) return drive.hooks.folder({ parentId, name, signal, drive });
        return drive.getFolder(parentId).folders.get(name);
      },

      async ensureFolder(parentId, name, signal) {
        signal.throwIfAborted();
        drive.calls.push({ op: "ensureFolder", parentId, name });
        if (drive.hooks.ensureFolder) return drive.hooks.ensureFolder({ parentId, name, signal, drive });
        const parent = drive.getFolder(parentId);
        const existing = parent.folders.get(name);
        if (existing) return existing;
        const id = drive.nextId("fld");
        parent.folders.set(name, id);
        drive.folders.set(id, { id, parentId, name, folders: new Map(), files: new Map() });
        return id;
      },

      async read(parentId, name, signal) {
        signal.throwIfAborted();
        drive.calls.push({ op: "read", parentId, name });
        if (drive.hooks.read) return drive.hooks.read({ parentId, name, signal, drive });
        const file = drive.getFolder(parentId).files.get(name);
        return file ? { id: file.id, bytes: Buffer.from(file.bytes) } : undefined;
      },

      async write(parentId, name, filename, expected, signal) {
        signal.throwIfAborted();
        drive.calls.push({ op: "write", parentId, name });
        if (drive.hooks.write) {
          return drive.hooks.write({ parentId, name, filename, expected, signal, drive, commitWrite: () => {
            const bytes = fs.readFileSync(filename);
            const parent = drive.getFolder(parentId);
            const existing = parent.files.get(name);
            const id = existing?.id ?? drive.nextId("fil");
            parent.files.set(name, { id, bytes: Buffer.from(bytes) });
            return id;
          } });
        }
        const bytes = fs.readFileSync(filename);
        const parent = drive.getFolder(parentId);
        const existing = parent.files.get(name);
        const id = existing?.id ?? drive.nextId("fil");
        parent.files.set(name, { id, bytes: Buffer.from(bytes) });
        return id;
      },

      async uploadAssets(parentId, directory, assets, signal) {
        signal.throwIfAborted();
        drive.calls.push({ op: "uploadAssets", parentId, files: assets.map(a => a.fileName) });
        if (drive.hooks.uploadAssets) return drive.hooks.uploadAssets({ parentId, directory, assets, signal, drive });
        const parent = drive.getFolder(parentId);
        const ids = {};
        for (const asset of assets) {
          signal.throwIfAborted();
          const bytes = fs.readFileSync(path.join(directory, asset.fileName));
          assert.equal(bytes.length, asset.bytes, `Uploaded byte length mismatch for ${asset.fileName}`);
          assert.equal(sha256(bytes), asset.sha256, `Uploaded sha256 mismatch for ${asset.fileName}`);
          const id = drive.nextId("ast");
          parent.files.set(asset.fileName, { id, bytes: Buffer.from(bytes) });
          ids[asset.fileName] = id;
        }
        return ids;
      },

      async moveFolder(parentId, from, to, expectedId, signal) {
        signal.throwIfAborted();
        drive.calls.push({ op: "moveFolder", parentId, from, to, expectedId });
        if (drive.hooks.moveFolder) {
          return drive.hooks.moveFolder({ parentId, from, to, expectedId, signal, drive, commitMove: () => {
            const parent = drive.getFolder(parentId);
            const currentId = parent.folders.get(from);
            assert.equal(currentId, expectedId);
            parent.folders.delete(from);
            parent.folders.set(to, expectedId);
            drive.getFolder(expectedId).name = to;
          } });
        }
        const parent = drive.getFolder(parentId);
        const currentId = parent.folders.get(from);
        if (currentId !== expectedId) throw new Error(`moveFolder expected ${expectedId}, saw ${currentId}`);
        parent.folders.delete(from);
        parent.folders.set(to, expectedId);
        drive.getFolder(expectedId).name = to;
      },

      async trashFolder(parentId, name, expectedId, signal) {
        signal.throwIfAborted();
        drive.calls.push({ op: "trashFolder", parentId, name, expectedId });
        if (drive.hooks.trashFolder) return drive.hooks.trashFolder({ parentId, name, expectedId, signal, drive });
        const parent = drive.getFolder(parentId);
        const currentId = parent.folders.get(name);
        if (currentId !== expectedId) throw new Error(`trashFolder expected ${expectedId}, saw ${currentId}`);
        parent.folders.delete(name);
        drive.folders.delete(expectedId);
        drive.trashed.push({ parentId, name, id: expectedId });
      }
    };
  }
}

function createFixture(t, { defaultRetention = 2, connectWrapper } = {}) {
  const scratch = makePrivateDir(null);
  const workspaceRoot = makePrivateDir(scratch, "workspace");
  const home = makePrivateDir(scratch, "home");
  const visualDriveDir = makePrivateDir(home, "visual-drive");
  const drive = new FakeVisualDrive("drive_root_0001");
  const binding = {
    schemaVersion: 1,
    sink: "gdrive-rclone",
    remote: "gdrive:visual-qa",
    folderId: drive.rootId,
    defaultRetention
  };
  writePrivateFile(path.join(visualDriveDir, "binding.json"), JSON.stringify(binding, null, 2) + "\n");

  const connect = async (b, signal, stateDirectory) => {
    if (connectWrapper) return connectWrapper(b, signal, stateDirectory, drive);
    return drive.createSink();
  };
  const publisher = new VisualPublisher({
    home,
    allowedRoots: [workspaceRoot],
    connect
  });

  t.after(() => {
    fs.rmSync(scratch, { recursive: true, force: true, maxRetries: 3 });
  });

  function stageCapture({
    project = "demo-app",
    suite = "main",
    shotId = "home-desktop",
    webpBytes = VALID_WEBP_A,
    includeOverview = true,
    includeDiff = false,
    diffFileNameOverride,
    runFolderPrefix = "20261229-1830"
  } = {}) {
    const runId = randomUUID();
    const runFolder = `${runFolderPrefix}-${runId.replace(/-/g, "").slice(0, 8)}`;
    const captureDir = makePrivateDir(scratch, `capture-${runId.slice(0, 8)}`);
    const shotFile = `${shotId}.webp`;
    writePrivateFile(path.join(captureDir, shotFile), webpBytes);

    const artifacts = [];
    let diffFileName;
    if (includeDiff) {
      diffFileName = diffFileNameOverride ?? `diff-${shotId}.webp`;
      writePrivateFile(path.join(captureDir, diffFileName), VALID_WEBP_B);
      artifacts.push({ fileName: diffFileName, bytes: VALID_WEBP_B.length, sha256: sha256(VALID_WEBP_B) });
    }
    if (includeOverview) {
      const overviewName = `00-overview-${project}.webp`;
      writePrivateFile(path.join(captureDir, overviewName), VALID_WEBP_B);
      artifacts.push({ fileName: overviewName, bytes: VALID_WEBP_B.length, sha256: sha256(VALID_WEBP_B) });
    }

    const result = {
      project,
      suite,
      adapter: "command",
      runId,
      runFolder,
      gitCommit: "a".repeat(40),
      buildSkipped: false,
      runtimeAudit: { consoleErrors: 0, pageErrors: 0, overflowXRoutes: [], status: "available" },
      drive: { status: "skipped" },
      assets: [{
        id: shotId,
        fileName: shotFile,
        viewport: { name: shotId, width: 1, height: 1, deviceScaleFactor: 1 },
        bytes: webpBytes.length,
        quality: 85,
        sha256: sha256(webpBytes),
        changed: true,
        ...(diffFileName ? { diffFileName } : {})
      }]
    };
    return { runId, runFolder, captureDir, result, artifacts };
  }

  return { scratch, home, visualDriveDir, workspaceRoot, drive, publisher, stageCapture };
}

function backdateJournalField(visualDriveDir, jobId, field, ageMs = 120_000) {
  const filename = path.join(visualDriveDir, "journals", `${jobId}.json`);
  const record = JSON.parse(fs.readFileSync(filename, "utf8"));
  record[field] = Date.now() - ageMs;
  writePrivateFile(filename, JSON.stringify(record) + "\n");
}

test("VisualPublisher publishes runs with overview/diff/manifest integrity, updates baselines, and retires old runs per retention", async (t) => {
  const { visualDriveDir, drive, publisher, stageCapture } = createFixture(t, { defaultRetention: 2 });
  const workspaceKey = "demo-ws";

  // 1. Initial publish with overview artifact
  const run1 = stageCapture({ includeOverview: true, includeDiff: false, runFolderPrefix: "20261229-1801" });
  const job1 = makeJobId();
  const published1 = await publisher.publish({
    workspaceKey,
    jobId: job1,
    directory: run1.captureDir,
    result: run1.result,
    artifacts: run1.artifacts,
    signal: new AbortController().signal
  });

  assert.equal(published1.drive.status, "published");
  assert.equal(published1.drive.drivePath, `visual-qa/demo-app/main/${run1.runFolder}`);
  assert.equal(published1.drive.overviewFileName, "00-overview-demo-app.webp");
  assert.match(published1.drive.overviewUrl, /^https:\/\/drive\.google\.com\/file\/d\/ast_\d+\/view$/);
  assert.equal(published1.drive.retention.status, "complete");
  assert.deepEqual(published1.drive.retention.retired, []);
  assert.equal(published1.assets[0].driveFileId !== undefined, true);

  // Verify local baseline() and latest()
  assert.equal(publisher.latest(workspaceKey)?.runId, run1.runId);
  assert.equal(publisher.latest(workspaceKey, "main")?.runId, run1.runId);
  const base1 = publisher.baseline(workspaceKey, "main");
  assert.equal(base1?.result.runId, run1.runId);
  assert.equal(fs.existsSync(path.join(base1.directory, "home-desktop.webp")), true);

  // Verify remote manifest.json, latest.json, overview, and workspace-owner.json
  const suiteFolderId = drive.findFolderByPath("demo-app", "main");
  const run1FolderId = drive.findFolderByPath("demo-app", "main", run1.runFolder);
  assert.equal(run1FolderId, published1.drive.folderId);
  const remoteManifest1 = drive.readRemoteJson(run1FolderId, "manifest.json");
  assert.equal(remoteManifest1.schemaVersion, 2);
  assert.equal(remoteManifest1.runId, run1.runId);
  assert.equal(remoteManifest1.assets[0].driveFileId, published1.assets[0].driveFileId);
  const remoteLatest1 = drive.readRemoteJson(suiteFolderId, "latest.json");
  assert.equal(remoteLatest1.schemaVersion, 2);
  assert.equal(remoteLatest1.runId, run1.runId);
  assert.equal(remoteLatest1.overviewFileName, "00-overview-demo-app.webp");
  assert.equal(drive.getFolder(run1FolderId).files.has("00-overview-demo-app.webp"), true);

  // 2. Second publish with diff + overview artifacts
  const run2 = stageCapture({ includeOverview: true, includeDiff: true, runFolderPrefix: "20261229-1802" });
  const published2 = await publisher.publish({
    workspaceKey,
    jobId: makeJobId(),
    directory: run2.captureDir,
    result: run2.result,
    artifacts: run2.artifacts,
    signal: new AbortController().signal
  });
  assert.equal(published2.drive.status, "published");
  assert.equal(published2.assets[0].diffFileName, "diff-home-desktop.webp");
  assert.match(published2.assets[0].diffDriveUrl, /^https:\/\/drive\.google\.com\/file\/d\/ast_\d+\/view$/);
  assert.equal(drive.getFolder(published2.drive.folderId).files.has("diff-home-desktop.webp"), true);
  assert.deepEqual(publisher.baselines(workspaceKey, "main").map(b => b.result.runId), [run2.runId, run1.runId]);

  // 3. Third publish triggers retention=2 retirement of run1
  const run3 = stageCapture({ includeOverview: false, includeDiff: false, runFolderPrefix: "20261229-1803" });
  const published3 = await publisher.publish({
    workspaceKey,
    jobId: makeJobId(),
    directory: run3.captureDir,
    result: run3.result,
    artifacts: run3.artifacts,
    signal: new AbortController().signal
  });
  assert.equal(published3.drive.retention.status, "complete");
  assert.deepEqual(published3.drive.retention.retired, [published1.drive.folderId]);
  assert.equal(drive.trashed.some(item => item.id === published1.drive.folderId && item.name === run1.runFolder), true);
  assert.deepEqual(publisher.baselines(workspaceKey, "main").map(b => b.result.runId), [run3.runId, run2.runId]);
  assert.equal(fs.existsSync(path.join(visualDriveDir, "workspaces", workspaceKey, "runs", run1.runId)), false);
  assert.equal(fs.existsSync(path.join(visualDriveDir, "workspaces", workspaceKey, "pending-job.json")), false);
});

test("VisualPublisher handles staging upload failure, AbortSignal interruption, and idempotent recoverWorkspace() cleanup", async (t) => {
  const { visualDriveDir, drive, publisher, stageCapture } = createFixture(t);
  const workspaceKey = "staging-ws";

  // 1. Upload failure with working rollback cleans remote staging and local pending state immediately
  const run1 = stageCapture({ includeOverview: false, runFolderPrefix: "20261229-1810" });
  const job1 = makeJobId();
  drive.hooks.uploadAssets = async () => {
    throw new Error("simulated upload failure");
  };
  await assert.rejects(
    () => publisher.publish({
      workspaceKey,
      jobId: job1,
      directory: run1.captureDir,
      result: run1.result,
      signal: new AbortController().signal
    }),
    /simulated upload failure/
  );
  delete drive.hooks.uploadAssets;
  const suiteId = drive.findFolderByPath("demo-app", "main");
  assert.equal(drive.getFolder(suiteId).folders.has(`staging-${run1.runId}`), false);
  assert.equal(fs.existsSync(path.join(visualDriveDir, "workspaces", workspaceKey, "pending-job.json")), false);
  assert.equal(fs.existsSync(path.join(visualDriveDir, "journals", `${job1}.json`)), false);

  // 2. Upload failure + rollback trashFolder failure leaves staging-<runId> and pending journal -> recoverWorkspace() cleans it idempotently
  const run2 = stageCapture({ includeOverview: false, runFolderPrefix: "20261229-1811" });
  const job2 = makeJobId();
  drive.hooks.uploadAssets = async () => {
    throw new Error("upload network drop");
  };
  drive.hooks.trashFolder = async () => {
    throw new Error("trash temporarily unavailable");
  };
  await assert.rejects(
    () => publisher.publish({
      workspaceKey,
      jobId: job2,
      directory: run2.captureDir,
      result: run2.result,
      signal: new AbortController().signal
    }),
    /upload network drop/
  );
  delete drive.hooks.uploadAssets;
  delete drive.hooks.trashFolder;

  // Pending staging state & remote staging-<runId> must remain recorded for recovery
  const pendingPath = path.join(visualDriveDir, "workspaces", workspaceKey, "pending-job.json");
  const journal2Path = path.join(visualDriveDir, "journals", `${job2}.json`);
  assert.equal(JSON.parse(fs.readFileSync(pendingPath, "utf8")), job2);
  assert.equal(JSON.parse(fs.readFileSync(journal2Path, "utf8")).state, "staging");
  assert.equal(drive.getFolder(suiteId).folders.has(`staging-${run2.runId}`), true);

  // recoverWorkspace() cleans remote staging folder and local pending/journal state
  await publisher.recoverWorkspace(workspaceKey, new AbortController().signal);
  assert.equal(drive.getFolder(suiteId).folders.has(`staging-${run2.runId}`), false);
  assert.equal(fs.existsSync(pendingPath), false);
  assert.equal(fs.existsSync(journal2Path), false);
  assert.equal(fs.existsSync(path.join(visualDriveDir, "workspaces", workspaceKey, "runs", run2.runId)), false);

  // Repeated recoverWorkspace() is an idempotent no-op
  await publisher.recoverWorkspace(workspaceKey, new AbortController().signal);
  assert.equal(publisher.latest(workspaceKey), undefined);

  // 3. AbortSignal triggered right after moveFolder (before committing) rolls back moved folder or recovers via recoverWorkspace()
  const run3 = stageCapture({ includeOverview: false, runFolderPrefix: "20261229-1812" });
  const job3 = makeJobId();
  const controller = new AbortController();
  drive.hooks.moveFolder = async ({ commitMove }) => {
    commitMove();
    controller.abort(new Error("user cancelled publish"));
  };
  // Force immediate rollback to fail so staging journal (moveConfirmed: true) persists and must be recovered
  drive.hooks.trashFolder = async () => {
    throw new Error("trash unavailable during abort");
  };
  await assert.rejects(
    () => publisher.publish({
      workspaceKey,
      jobId: job3,
      directory: run3.captureDir,
      result: run3.result,
      signal: controller.signal
    }),
    /user cancelled publish/
  );
  delete drive.hooks.moveFolder;
  delete drive.hooks.trashFolder;

  assert.equal(drive.getFolder(suiteId).folders.has(run3.runFolder), true);
  assert.equal(JSON.parse(fs.readFileSync(path.join(visualDriveDir, "journals", `${job3}.json`), "utf8")).moveConfirmed, true);

  await publisher.recoverWorkspace(workspaceKey, new AbortController().signal);
  assert.equal(drive.getFolder(suiteId).folders.has(run3.runFolder), false);
  assert.equal(fs.existsSync(pendingPath), false);
  assert.equal(fs.existsSync(path.join(visualDriveDir, "journals", `${job3}.json`)), false);

  // 4. Ambiguous mkdirAttemptedAt without folderId blocks cleanup inside grace window, then completes after grace window
  const run4 = stageCapture({ includeOverview: false, runFolderPrefix: "20261229-1813" });
  const job4 = makeJobId();
  drive.hooks.ensureFolder = async ({ parentId, name }) => {
    if (name === `staging-${run4.runId}`) throw new Error("ambiguous mkdir timeout");
    const parent = drive.getFolder(parentId);
    const existing = parent.folders.get(name);
    if (existing) return existing;
    const id = drive.nextId("fld");
    parent.folders.set(name, id);
    drive.folders.set(id, { id, parentId, name, folders: new Map(), files: new Map() });
    return id;
  };
  await assert.rejects(
    () => publisher.publish({
      workspaceKey,
      jobId: job4,
      directory: run4.captureDir,
      result: run4.result,
      signal: new AbortController().signal
    }),
    VisualPublicationPending
  );
  delete drive.hooks.ensureFolder;
  // Still inside grace window -> recoverWorkspace() keeps pending
  await assert.rejects(
    () => publisher.recoverWorkspace(workspaceKey, new AbortController().signal),
    VisualPublicationPending
  );
  // After grace window passes -> recoverWorkspace() clears staging journal cleanly
  backdateJournalField(visualDriveDir, job4, "mkdirAttemptedAt", 120_000);
  await publisher.recoverWorkspace(workspaceKey, new AbortController().signal);
  assert.equal(fs.existsSync(pendingPath), false);
  assert.equal(fs.existsSync(path.join(visualDriveDir, "journals", `${job4}.json`)), false);
});

test("VisualPublisher recovers committing journals both when latest.json write never landed and when it already landed remotely", async (t) => {
  let failConnectCount = 0;
  const { visualDriveDir, drive, publisher, stageCapture } = createFixture(t, {
    connectWrapper: async (_b, _s, _dir, d) => {
      if (failConnectCount > 0) {
        failConnectCount -= 1;
        throw new Error("transient reconnect failure");
      }
      return d.createSink();
    }
  });
  const workspaceKey = "commit-ws";
  const pendingPath = path.join(visualDriveDir, "workspaces", workspaceKey, "pending-job.json");

  // Case A: write("latest.json") fails BEFORE remote write -> VisualPublicationPending -> grace window -> recoverWorkspace() resumes commit
  const run1 = stageCapture({ includeOverview: true, runFolderPrefix: "20261229-1820" });
  const job1 = makeJobId();
  drive.hooks.write = async ({ name, commitWrite }) => {
    if (name === "latest.json") throw new Error("latest.json write dropped");
    return commitWrite();
  };
  await assert.rejects(
    () => publisher.publish({
      workspaceKey,
      jobId: job1,
      directory: run1.captureDir,
      result: run1.result,
      artifacts: run1.artifacts,
      signal: new AbortController().signal
    }),
    VisualPublicationPending
  );
  delete drive.hooks.write;

  assert.equal(JSON.parse(fs.readFileSync(pendingPath, "utf8")), job1);
  assert.equal(JSON.parse(fs.readFileSync(path.join(visualDriveDir, "journals", `${job1}.json`), "utf8")).state, "committing");
  assert.equal(publisher.latest(workspaceKey), undefined);

  // Within writeRecoveryGraceMs (60s), recoverWorkspace() refuses to blindly overwrite latest.json
  await assert.rejects(
    () => publisher.recoverWorkspace(workspaceKey, new AbortController().signal),
    VisualPublicationPending
  );

  // Once writeRecoveryGraceMs elapses, recoverWorkspace() resumes and commits idempotently
  backdateJournalField(visualDriveDir, job1, "writeAttemptedAt", 120_000);
  await publisher.recoverWorkspace(workspaceKey, new AbortController().signal);
  assert.equal(fs.existsSync(pendingPath), false);
  assert.equal(publisher.latest(workspaceKey)?.runId, run1.runId);
  const recovered1 = await publisher.recover(job1, new AbortController().signal);
  assert.equal(recovered1?.runId, run1.runId);
  assert.equal(recovered1?.drive.status, "published");

  // Case B: write("latest.json") ACTUALLY writes on remote, then response is lost and immediate reconcile cannot reconnect ->
  // subsequent recoverWorkspace() detects matching remote pointer immediately (without grace wait or extra write!)
  const run2 = stageCapture({ includeOverview: false, runFolderPrefix: "20261229-1821" });
  const job2 = makeJobId();
  drive.hooks.write = async ({ name, commitWrite }) => {
    const id = commitWrite();
    if (name === "latest.json") {
      failConnectCount = 1; // make publish()'s inline reconcile fail so VisualPublicationPending is thrown
      throw new Error("response lost after remote commit");
    }
    return id;
  };
  await assert.rejects(
    () => publisher.publish({
      workspaceKey,
      jobId: job2,
      directory: run2.captureDir,
      result: run2.result,
      signal: new AbortController().signal
    }),
    VisualPublicationPending
  );
  delete drive.hooks.write;

  const writesBeforeRecover = drive.calls.filter(c => c.op === "write" && c.name === "latest.json").length;
  await publisher.recoverWorkspace(workspaceKey, new AbortController().signal);
  const writesAfterRecover = drive.calls.filter(c => c.op === "write" && c.name === "latest.json").length;
  assert.equal(writesAfterRecover, writesBeforeRecover, "should finalize without rewriting already-committed latest.json");
  assert.equal(fs.existsSync(pendingPath), false);
  assert.equal(publisher.latest(workspaceKey)?.runId, run2.runId);
});

test("VisualPublisher rejects remote conflicts, invalid artifacts, duplicate drive IDs, and corrupted local state", async (t) => {
  const { visualDriveDir, drive, publisher, stageCapture } = createFixture(t);
  const workspaceKey = "conflict-ws";

  // Seed one valid baseline first
  const baseRun = stageCapture({ includeOverview: false, runFolderPrefix: "20261229-1830" });
  await publisher.publish({
    workspaceKey,
    jobId: makeJobId(),
    directory: baseRun.captureDir,
    result: baseRun.result,
    signal: new AbortController().signal
  });
  const suiteId = drive.findFolderByPath("demo-app", "main");
  const originalLatest = Buffer.from(drive.getFolder(suiteId).files.get("latest.json").bytes);

  // 1. Remote latest.json SHA-256 mismatch -> conflict()
  drive.getFolder(suiteId).files.get("latest.json").bytes = Buffer.from('{"tampered":true}\n');
  const conflictRun = stageCapture({ includeOverview: false, runFolderPrefix: "20261229-1831" });
  await assert.rejects(
    () => publisher.publish({
      workspaceKey,
      jobId: makeJobId(),
      directory: conflictRun.captureDir,
      result: conflictRun.result,
      signal: new AbortController().signal
    }),
    /conflicts with an existing folder or latest pointer/
  );
  // Restore valid latest.json
  drive.getFolder(suiteId).files.get("latest.json").bytes = originalLatest;

  // 2. Pre-existing remote staging-<runId> folder -> conflict()
  const dupStageRun = stageCapture({ includeOverview: false, runFolderPrefix: "20261229-1832" });
  const preExistingId = drive.nextId("fld");
  drive.getFolder(suiteId).folders.set(`staging-${dupStageRun.runId}`, preExistingId);
  drive.folders.set(preExistingId, { id: preExistingId, parentId: suiteId, name: `staging-${dupStageRun.runId}`, folders: new Map(), files: new Map() });
  await assert.rejects(
    () => publisher.publish({
      workspaceKey,
      jobId: makeJobId(),
      directory: dupStageRun.captureDir,
      result: dupStageRun.result,
      signal: new AbortController().signal
    }),
    /conflicts with an existing folder or latest pointer/
  );
  drive.getFolder(suiteId).folders.delete(`staging-${dupStageRun.runId}`);
  drive.folders.delete(preExistingId);

  // 3. Another workspace trying to claim the same project alias -> conflict()
  const hijackRun = stageCapture({ includeOverview: false, runFolderPrefix: "20261229-1833" });
  await assert.rejects(
    () => publisher.publish({
      workspaceKey: "other-ws",
      jobId: makeJobId(),
      directory: hijackRun.captureDir,
      result: hijackRun.result,
      signal: new AbortController().signal
    }),
    /conflicts with an existing folder or latest pointer/
  );

  // 4. Unexpected diffFileName or extraneous artifact -> stateError()
  const badDiffRun = stageCapture({ includeOverview: false, includeDiff: true, diffFileNameOverride: "diff-wrong-shot.webp", runFolderPrefix: "20261229-1834" });
  await assert.rejects(
    () => publisher.publish({
      workspaceKey,
      jobId: makeJobId(),
      directory: badDiffRun.captureDir,
      result: badDiffRun.result,
      artifacts: badDiffRun.artifacts,
      signal: new AbortController().signal
    }),
    /Asset filename does not match|private publication state is unavailable or inconsistent/
  );

  const extraArtifactRun = stageCapture({ includeOverview: false, includeDiff: false, runFolderPrefix: "20261229-1835" });
  await assert.rejects(
    () => publisher.publish({
      workspaceKey,
      jobId: makeJobId(),
      directory: extraArtifactRun.captureDir,
      result: extraArtifactRun.result,
      artifacts: [{ fileName: "diff-home-desktop.webp", bytes: VALID_WEBP_B.length, sha256: sha256(VALID_WEBP_B) }],
      signal: new AbortController().signal
    }),
    /private publication state is unavailable or inconsistent/
  );

  // 5. Duplicate drive file IDs returned by uploadAssets -> stateError() and clean rollback
  const dupIdRun = stageCapture({ includeOverview: true, runFolderPrefix: "20261229-1836" });
  drive.hooks.uploadAssets = async ({ assets }) => Object.fromEntries(assets.map(a => [a.fileName, "same_drive_id_0001"]));
  await assert.rejects(
    () => publisher.publish({
      workspaceKey,
      jobId: makeJobId(),
      directory: dupIdRun.captureDir,
      result: dupIdRun.result,
      artifacts: dupIdRun.artifacts,
      signal: new AbortController().signal
    }),
    /private publication state is unavailable or inconsistent/
  );
  delete drive.hooks.uploadAssets;

  // 6. Corrupted result.json on disk -> baseline() rejects with stateError()
  const resultPath = path.join(visualDriveDir, "workspaces", workspaceKey, "runs", baseRun.runId, "result.json");
  const savedResult = fs.readFileSync(resultPath, "utf8");
  writePrivateFile(resultPath, "{not-valid-json\n");
  assert.throws(() => publisher.baseline(workspaceKey, "main"), /private publication state is unavailable or inconsistent/);

  // 7. Corrupted index.json on disk -> latest() rejects with stateError()
  writePrivateFile(resultPath, savedResult);
  const indexPath = path.join(visualDriveDir, "workspaces", workspaceKey, "index.json");
  writePrivateFile(indexPath, JSON.stringify({ version: 99, suites: [] }) + "\n");
  assert.throws(() => publisher.latest(workspaceKey), /private publication state is unavailable or inconsistent/);
});
