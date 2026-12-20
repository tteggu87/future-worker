import { createHash, randomUUID } from "node:crypto";
import { addAbortListener } from "node:events";
import fs from "node:fs";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { z } from "zod";
import { acquireLease, GEMINI_JOB_ID, readGeminiPrivateFile } from "../extensions/geminiJobState.js";
import { syncPrivateStateDirectory, taskStateDirectory, writePrivateStateFile } from "../extensions/tasksStore.js";
import { WorkspaceError } from "../guard.js";
import {
  connectVisualRcloneDrive, loadVisualDriveBinding, type ConnectVisualDrive,
  type VisualDriveAsset, type VisualDriveBinding, type VisualDriveFile, type VisualDriveSink
} from "./driveRclone.js";
import { recoverVisualProcesses } from "./process.js";
import { visualDriveDeliveryFields, visualIdSchema, visualManifest, visualResultSchema, type VisualResult } from "./types.js";
import { readNormalizedWebp, readVisualArtifact } from "./webp.js";

const jobIdSchema = z.string().regex(GEMINI_JOB_ID);
const driveIdSchema = z.string().regex(/^[A-Za-z0-9_-]{1,256}$/);
const shaSchema = z.string().regex(/^[a-f0-9]{64}$/);
const identity = z.strictObject({ id: driveIdSchema, sha256: shaSchema });
const driveDeliverySchema = z.strictObject(visualDriveDeliveryFields);
type DriveDelivery = z.infer<typeof driveDeliverySchema>;
const workspaceKeySchema = z.string().regex(/^[a-z0-9][a-z0-9_-]{0,95}$/);
const runRefSchema = z.strictObject({
  runId: z.uuid(),
  runFolder: visualResultSchema.shape.runFolder,
  folderId: driveIdSchema,
  rootId: driveIdSchema,
  suiteId: driveIdSchema
});
type RunRef = z.infer<typeof runRefSchema>;

const indexSchema = z.strictObject({
  version: z.literal(1),
  latestSuite: visualIdSchema.optional(),
  suites: z.array(z.strictObject({
    suite: visualIdSchema,
    runs: z.array(runRefSchema).min(1).max(256)
  })).max(256)
});
type WorkspaceIndex = z.infer<typeof indexSchema>;

const journalFields = {
  version: z.literal(1),
  jobId: jobIdSchema,
  workspaceKey: workspaceKeySchema,
  rootId: driveIdSchema,
  suiteId: driveIdSchema,
  prior: identity.optional(),
  result: visualResultSchema
};
const journalSchema = z.discriminatedUnion("state", [
  z.strictObject({
    ...journalFields, state: z.literal("staging"), folderId: driveIdSchema.optional(),
    mkdirAttemptedAt: z.int().positive().optional(), moveAttemptedAt: z.int().positive().optional(),
    moveConfirmed: z.literal(true).optional()
  }),
  z.strictObject({
    ...journalFields, state: z.literal("committing"), folderId: driveIdSchema, manifestFileId: driveIdSchema,
    delivery: driveDeliverySchema.optional(),
    writeAttemptedAt: z.int().positive().optional()
  }),
  z.strictObject({ ...journalFields, state: z.literal("committed") })
]);
type Journal = z.infer<typeof journalSchema>;
type Staging = Extract<Journal, { state: "staging" }>;
type Committing = Extract<Journal, { state: "committing" }>;
type Published = Extract<VisualResult["drive"], { status: "published" }>;
const publishedJournalMs = 24 * 60 * 60_000;
const commitMs = 35_000;
const writeRecoveryGraceMs = 60_000;
const maxStateBytes = 8 * 1024 * 1024;

export interface VisualPublisherOptions {
  home: string;
  allowedRoots: readonly string[];
  connect?: ConnectVisualDrive;
}

export class VisualPublicationPending extends WorkspaceError {
  constructor(message = "Visual Drive publication is awaiting recovery. The latest pointer may have been updated.") {
    super(message);
  }
}

function stateError(): WorkspaceError {
  return new WorkspaceError("Visual Drive's private publication state is unavailable or inconsistent.");
}

function conflict(): WorkspaceError {
  return new WorkspaceError("Visual Drive publication conflicts with an existing folder or latest pointer.");
}

function stagingPending(): VisualPublicationPending {
  return new VisualPublicationPending("Visual Drive staging cleanup is awaiting recovery.");
}

function json(value: unknown): Buffer {
  return Buffer.from(JSON.stringify(value) + "\n");
}

function sha256(bytes: Buffer): string {
  return createHash("sha256").update(bytes).digest("hex");
}

function readState<T>(filename: string, schema: z.ZodType<T>): T | undefined {
  try {
    const text = readGeminiPrivateFile(filename, maxStateBytes, stateError, 0o600);
    return schema.parse(JSON.parse(text));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw stateError();
  }
}

function writeState(filename: string, value: unknown): void {
  const bytes = json(value);
  if (bytes.length > maxStateBytes) throw stateError();
  writePrivateStateFile(filename, bytes);
}

function clearState(filename: string): void {
  fs.rmSync(filename, { force: true });
  syncPrivateStateDirectory(path.dirname(filename));
}

function matches(actual: VisualDriveFile | undefined, expected: z.infer<typeof identity> | undefined): boolean {
  if (!actual || !expected) return actual === undefined && expected === undefined;
  return actual.id === expected.id && sha256(actual.bytes) === expected.sha256;
}

function fileUrl(id: string): string {
  return `https://drive.google.com/file/d/${id}/view`;
}

function latestContents(result: VisualResult, folderId: string, manifestFileId: string,
                        { drivePath, overviewFileName, overviewFileId, overviewUrl }: DriveDelivery = {}): Buffer {
  return json({
    schemaVersion: 2,
    project: result.project,
    suite: result.suite,
    runId: result.runId,
    runFolder: result.runFolder,
    folderId,
    manifestFileId,
    drivePath,
    overviewFileName,
    overviewFileId,
    overviewUrl,
    assets: result.assets.map(({ id, driveFileId, sha256, driveUrl, diffFileName, diffDriveFileId, diffDriveUrl }) =>
      ({ id, driveFileId, sha256, driveUrl, diffFileName, diffDriveFileId, diffDriveUrl }))
  });
}

function expectedLatest(result: VisualResult | undefined): z.infer<typeof identity> | undefined {
  if (!result) return undefined;
  if (result.drive.status !== "published") throw stateError();
  return {
    id: result.drive.latestFileId,
    sha256: sha256(latestContents(result, result.drive.folderId, result.drive.manifestFileId, result.drive))
  };
}

function stagingName(runId: string): string {
  return "staging-" + runId;
}

export class VisualPublisher {
  private readonly connect: ConnectVisualDrive;

  constructor(private readonly options: VisualPublisherOptions) {
    this.connect = options.connect ?? ((binding, signal, workspace) =>
      connectVisualRcloneDrive(binding, options.allowedRoots, signal, workspace, options.home));
  }

  async withWorkspaceLock<T>(workspaceKey: string, signal: AbortSignal, work: () => Promise<T>): Promise<T> {
    return this.withLease(this.workspace(workspaceKey), signal, work);
  }

  baseline(workspaceKey: string, suite: string): { result: VisualResult; directory: string } | undefined {
    const workspace = this.existingWorkspace(workspaceKey);
    if (!workspace) return undefined;
    const ref = this.index(workspace).suites.find(entry => entry.suite === suite)?.runs[0];
    return ref ? this.readBaseline(workspace, suite, ref) : undefined;
  }

  baselines(workspaceKey: string, suite: string): { result: VisualResult; directory: string }[] {
    const workspace = this.existingWorkspace(workspaceKey);
    if (!workspace) return [];
    const refs = this.index(workspace).suites.find(entry => entry.suite === suite)?.runs ?? [];
    return refs.map(ref => this.readBaseline(workspace, suite, ref));
  }

  async recoverWorkspace(workspaceKey: string, signal?: AbortSignal): Promise<void> {
    const workspace = this.existingWorkspace(workspaceKey);
    if (!workspace) return;
    const jobId = this.pending(workspace);
    if (jobId) await this.reconcile(workspace, jobId, signal);
    else await recoverVisualProcesses(workspace, { removeReceipts: true });
  }

  private readBaseline(workspace: string, suite: string, ref: RunRef): { result: VisualResult; directory: string } {
    const runs = this.existingDirectory(workspace, "runs");
    const directory = runs && this.existingDirectory(runs, ref.runId);
    if (!directory) throw stateError();
    const result = readState(path.join(directory, "result.json"), visualResultSchema);
    if (!result || result.runId !== ref.runId || result.suite !== suite || result.drive.status !== "published" ||
        result.drive.folderId !== ref.folderId) throw stateError();
    return { result, directory };
  }

  latest(workspaceKey: string, suite?: string): VisualResult | undefined {
    const workspace = this.existingWorkspace(workspaceKey);
    if (!workspace) return undefined;
    const selectedSuite = suite ?? this.index(workspace).latestSuite;
    return selectedSuite ? this.baseline(workspaceKey, selectedSuite)?.result : undefined;
  }

  async publish(input: {
    workspaceKey: string;
    jobId: string;
    directory: string;
    result: VisualResult;
    artifacts?: readonly VisualDriveAsset[];
    signal: AbortSignal;
  }): Promise<VisualResult> {
    const { workspaceKey, directory, signal } = input;
    const jobId = jobIdSchema.parse(input.jobId);
    const result = visualResultSchema.parse(input.result);
    const extras = new Map(input.artifacts?.map(artifact => [artifact.fileName, artifact]));
    const overviewName = `00-overview-${result.project}.webp`;
    const overviewFileName = extras.has(overviewName) ? overviewName : undefined;
    const expectedExtras = result.assets.flatMap(({ id, diffFileName }) => {
      if (!diffFileName) return [];
      if (diffFileName !== `diff-${id}.webp`) throw stateError();
      return [diffFileName];
    });
    if (overviewFileName) expectedExtras.push(overviewFileName);
    const fileNames = [...result.assets.map(({ fileName }) => fileName), ...expectedExtras];
    if (extras.size !== (input.artifacts?.length ?? 0) || extras.size !== expectedExtras.length ||
        expectedExtras.some(name => !extras.has(name)) || new Set(fileNames).size !== fileNames.length) throw stateError();
    const workspace = this.workspace(workspaceKey);
    await this.recoverWorkspace(workspaceKey, signal);
    const binding = this.binding();
    const drivePath = `${binding.remote.split(":")[1]}/${result.project}/${result.suite}/${result.runFolder}`;
    if (!driveDeliverySchema.shape.drivePath.safeParse(drivePath).success) {
      throw new WorkspaceError("The Visual Drive path is too long. Use a shorter binding path, project, or suite name.");
    }
    const sink = await this.connect(binding, signal, workspace);
    const projectId = await this.claimWorkspace(sink, binding, result.project, workspaceKey, workspace, signal);
    const suiteId = await sink.ensureFolder(projectId, result.suite, signal);
    const current = this.index(workspace).suites.find(entry => entry.suite === result.suite)?.runs ?? [];
    if (current.length >= 256) throw new WorkspaceError("Visual Drive retention has too many pending runs to publish safely.");
    if (current.some(ref => ref.rootId !== binding.folderId || ref.suiteId !== suiteId)) throw conflict();
    const prior = expectedLatest(this.baseline(workspaceKey, result.suite)?.result);
    if (!matches(await sink.read(suiteId, "latest.json", signal), prior)) throw conflict();
    const publishedFolder = await sink.folder(suiteId, result.runFolder, signal);
    const stagedFolder = await sink.folder(suiteId, stagingName(result.runId), signal);
    if (publishedFolder || stagedFolder) throw conflict();

    const run = this.runDirectory(workspace, result.runId);
    const record: Staging = {
      version: 1, state: "staging", jobId, workspaceKey, rootId: binding.folderId, suiteId, prior, result
    };
    this.save(record);
    writeState(this.pendingFilename(workspace), jobId);
    let commitStarted = false;
    try {
      for (const asset of result.assets) {
        const bytes = await readNormalizedWebp(path.join(directory, asset.fileName), asset, signal);
        writePrivateStateFile(path.join(run, asset.fileName), bytes);
      }
      for (const artifact of extras.values()) {
        const bytes = await readVisualArtifact(path.join(directory, artifact.fileName), artifact, signal);
        writePrivateStateFile(path.join(run, artifact.fileName), bytes);
      }
      const stagedName = stagingName(result.runId);
      record.mkdirAttemptedAt = Date.now();
      this.save(record);
      record.folderId = await sink.ensureFolder(suiteId, stagedName, signal);
      this.save(record);
      const ids = await sink.uploadAssets(record.folderId, run, [...result.assets, ...extras.values()], signal);
      const verifiedIds = new Map(fileNames.map(name => [name, driveIdSchema.parse(ids[name])]));
      if (Object.keys(ids).length !== verifiedIds.size || new Set(verifiedIds.values()).size !== verifiedIds.size) throw stateError();
      const assets = result.assets.map(asset => {
        const driveFileId = verifiedIds.get(asset.fileName)!;
        const diffDriveFileId = asset.diffFileName ? verifiedIds.get(asset.diffFileName) : undefined;
        return { ...asset, driveFileId, driveUrl: fileUrl(driveFileId),
          ...(diffDriveFileId && { diffDriveFileId, diffDriveUrl: fileUrl(diffDriveFileId) }) };
      });
      const overviewFileId = overviewFileName ? verifiedIds.get(overviewFileName) : undefined;
      const delivery: DriveDelivery = { drivePath,
        ...(overviewFileId && { overviewFileName, overviewFileId, overviewUrl: fileUrl(overviewFileId) }) };
      const publication = { ...result, assets };
      const manifest = path.join(run, "manifest.json");
      writeState(manifest, visualManifest(publication));
      const manifestFileId = await sink.write(record.folderId, "manifest.json", manifest, undefined, signal);
      record.moveAttemptedAt = Date.now();
      this.save(record);
      await sink.moveFolder(suiteId, stagedName, result.runFolder, record.folderId, signal);
      record.moveConfirmed = true;
      this.save(record);
      signal.throwIfAborted();
      const intent: Committing = {
        ...this.jobFields(record), state: "committing", result: publication, folderId: record.folderId, manifestFileId, delivery
      };
      this.save(intent);
      commitStarted = true;
      return await this.commit(workspace, intent, sink, binding, AbortSignal.timeout(commitMs));
    } catch (error) {
      if (commitStarted) {
        try {
          const recovered = await this.reconcile(workspace, jobId);
          if (recovered) return recovered;
        } catch {
          // Keep the durable intent for the next recovery pass.
        }
        throw new VisualPublicationPending();
      }
      try {
        await this.rollback(workspace, record, sink, AbortSignal.timeout(commitMs));
      } catch (cleanupError) {
        if (cleanupError instanceof VisualPublicationPending) throw cleanupError;
      }
      throw error;
    }
  }

  async recover(jobId: string, cancelled?: AbortSignal): Promise<VisualResult | undefined> {
    cancelled?.throwIfAborted();
    const record = this.journal(jobId);
    if (!record) return undefined;
    if (record.state === "committed") return record.result;
    const budget = AbortSignal.timeout(commitMs);
    const signal = cancelled ? AbortSignal.any([cancelled, budget]) : budget;
    return this.withWorkspaceLock(record.workspaceKey, signal, () =>
      this.reconcile(this.workspace(record.workspaceKey), jobId, signal));
  }

  private async reconcile(workspace: string, jobId: string, cancelled?: AbortSignal): Promise<VisualResult | undefined> {
    cancelled?.throwIfAborted();
    await recoverVisualProcesses(workspace, { removeReceipts: true });
    cancelled?.throwIfAborted();
    const record = this.journal(jobId);
    if (!record) throw stateError();
    if (record.state === "committed") {
      this.clearPending(workspace, jobId);
      return record.result;
    }
    const binding = this.binding();
    if (binding.folderId !== record.rootId) throw conflict();
    const budget = AbortSignal.timeout(commitMs);
    const signal = cancelled ? AbortSignal.any([cancelled, budget]) : budget;
    const sink = await this.connect(binding, signal, workspace);
    const projectId = await sink.folder(binding.folderId, record.result.project, signal);
    if (!projectId || await sink.folder(projectId, record.result.suite, signal) !== record.suiteId) throw conflict();
    if (record.state === "staging") {
      await this.rollback(workspace, record, sink, signal);
      return undefined;
    }
    return this.commit(workspace, record, sink, binding, signal);
  }

  private async commit(workspace: string, record: Committing, sink: VisualDriveSink, binding: VisualDriveBinding, signal: AbortSignal): Promise<VisualResult> {
    const run = this.runDirectory(workspace, record.result.runId);
    const pointer = latestContents(record.result, record.folderId, record.manifestFileId, record.delivery);
    const current = await sink.read(record.suiteId, "latest.json", signal);
    if (await sink.folder(record.suiteId, record.result.runFolder, signal) !== record.folderId) throw conflict();
    let latestFileId: string;
    if (current && current.bytes.equals(pointer) && (!record.prior || record.prior.id === current.id)) {
      latestFileId = current.id;
    } else {
      if (!matches(current, record.prior)) throw conflict();
      if (record.writeAttemptedAt && Date.now() - record.writeAttemptedAt < writeRecoveryGraceMs) {
        throw new VisualPublicationPending();
      }
      const manifest = await sink.read(record.folderId, "manifest.json", signal);
      if (!manifest || manifest.id !== record.manifestFileId || !manifest.bytes.equals(fs.readFileSync(path.join(run, "manifest.json")))) {
        throw conflict();
      }
      const pointerFile = path.join(run, "latest.json");
      writePrivateStateFile(pointerFile, pointer);
      this.save({ ...record, writeAttemptedAt: Date.now() });
      latestFileId = await sink.write(record.suiteId, "latest.json", pointerFile, current, signal);
      const confirmed = await sink.read(record.suiteId, "latest.json", signal);
      if (!confirmed || confirmed.id !== latestFileId || !confirmed.bytes.equals(pointer)) throw conflict();
    }
    const published: VisualResult & { drive: Published } = {
      ...record.result,
      drive: {
        status: "published",
        folderId: record.folderId,
        folderUrl: "https://drive.google.com/drive/folders/" + record.folderId,
        latestFileId,
        manifestFileId: record.manifestFileId,
        ...record.delivery,
        retention: { status: "pending", retired: [] }
      }
    };
    const index = this.index(workspace);
    let suite = index.suites.find(entry => entry.suite === published.suite);
    if (!suite) {
      suite = { suite: published.suite, runs: [] };
      index.suites.push(suite);
    }
    if (suite.runs[0]?.runId !== published.runId) {
      suite.runs.unshift(runRefSchema.parse({
        runId: published.runId,
        runFolder: published.runFolder,
        folderId: record.folderId,
        rootId: record.rootId,
        suiteId: record.suiteId
      }));
    }
    index.latestSuite = published.suite;
    this.saveResult(run, published);
    this.saveIndex(workspace, index);
    this.save({ ...this.jobFields(record), state: "committed", result: published });
    this.clearPending(workspace, record.jobId);

    const retired: RunRef[] = [];
    const retentionSignal = AbortSignal.timeout(5_000);
    let onRetentionTimeout: Disposable | undefined;
    const deadline = new Promise<never>((_resolve, reject) => {
      onRetentionTimeout = addAbortListener(retentionSignal, () => reject(retentionSignal.reason));
    });
    try {
      for (const ref of suite.runs.slice(binding.defaultRetention)) {
        if (ref.rootId !== record.rootId || ref.suiteId !== record.suiteId || ref.folderId === record.folderId) break;
        retentionSignal.throwIfAborted();
        await Promise.race([sink.trashFolder(ref.suiteId, ref.runFolder, ref.folderId, retentionSignal), deadline]);
        retired.push(ref);
      }
    } catch {
      // Keep unverified folders in the index so a later run can finish retention.
    } finally {
      onRetentionTimeout?.[Symbol.dispose]();
    }
    const retiredIds = new Set(retired.map(({ runId }) => runId));
    suite.runs = suite.runs.filter(({ runId }) => !retiredIds.has(runId));
    published.drive.retention = {
      status: suite.runs.length <= binding.defaultRetention ? "complete" : "pending",
      retired: retired.map(({ folderId }) => folderId)
    };
    try {
      this.saveResult(run, published);
      this.saveIndex(workspace, index);
      this.save({ ...this.jobFields(record), state: "committed", result: published });
      for (const ref of retired) {
        fs.rmSync(this.runDirectory(workspace, ref.runId), { recursive: true, force: true });
      }
      this.pruneJournals();
    } catch {
      return { ...published, drive: { ...published.drive, retention: { status: "pending", retired: [] } } };
    }
    return published;
  }

  private async rollback(workspace: string, record: Staging, sink: VisualDriveSink, signal: AbortSignal): Promise<void> {
    await recoverVisualProcesses(workspace, { removeReceipts: true });
    signal.throwIfAborted();
    const stagedName = stagingName(record.result.runId);
    const runName = record.result.runFolder;
    const readFolders = async () => ({
      stageId: await sink.folder(record.suiteId, stagedName, signal),
      runId: await sink.folder(record.suiteId, runName, signal)
    });
    const trash = async (name: string, id: string) => {
      if (!matches(await sink.read(record.suiteId, "latest.json", signal), record.prior)) throw conflict();
      await sink.trashFolder(record.suiteId, name, id, signal);
    };
    const first = await readFolders();
    if ((first.stageId && record.folderId && first.stageId !== record.folderId) ||
        (first.runId && first.runId !== record.folderId) || (first.stageId && first.runId)) throw conflict();
    if (first.stageId) await trash(stagedName, first.stageId);
    else if (first.runId) await trash(runName, first.runId);
    let after = await readFolders();
    let observedRun = Boolean(first.runId);
    if (after.runId && !after.stageId && !observedRun) {
      if (after.runId !== record.folderId) throw conflict();
      await trash(runName, after.runId);
      observedRun = true;
      after = await readFolders();
    }
    if (after.stageId || after.runId) throw stagingPending();
    const ambiguousMkdir = !first.stageId && !record.folderId && record.mkdirAttemptedAt;
    const ambiguousMove = !observedRun && !record.moveConfirmed && record.moveAttemptedAt;
    if ((ambiguousMkdir && Date.now() - ambiguousMkdir < writeRecoveryGraceMs) ||
        (ambiguousMove && Date.now() - ambiguousMove < writeRecoveryGraceMs)) throw stagingPending();
    fs.rmSync(this.runDirectory(workspace, record.result.runId), { recursive: true, force: true });
    this.clearPending(workspace, record.jobId);
    clearState(this.journalFilename(record.jobId));
  }

  private async claimWorkspace(sink: VisualDriveSink, binding: VisualDriveBinding, project: string, workspaceKey: string,
                               workspace: string, signal: AbortSignal): Promise<string> {
    const aliases = this.stateDirectory(this.base(), "aliases");
    const alias = this.stateDirectory(aliases, visualIdSchema.parse(project));
    return this.withLease(alias, signal, async () => {
      const instanceId = await this.withLease(this.base(), signal, async () => {
        const filename = path.join(this.base(), "instance.json");
        const saved = readState(filename, z.uuid());
        if (saved) return saved;
        const created = randomUUID();
        writeState(filename, created);
        return created;
      });
      const owner = json({ schemaVersion: 1, instanceId, workspaceKey });
      const claimPath = path.join(alias, "claim.json");
      const claimSchema = z.strictObject({ rootId: driveIdSchema, workspaceKey: workspaceKeySchema });
      const claim = readState(claimPath, claimSchema);
      if (claim && (claim.rootId !== binding.folderId || claim.workspaceKey !== workspaceKey)) throw conflict();
      const existing = await sink.folder(binding.folderId, project, signal);
      if (existing) {
        const remote = await sink.read(existing, "workspace-owner.json", signal);
        if (remote) {
          if (!remote.bytes.equals(owner)) throw conflict();
          return existing;
        }
        if (!claim) throw conflict();
      } else if (!claim) {
        writeState(claimPath, { rootId: binding.folderId, workspaceKey });
      }
      const projectId = existing ?? await sink.ensureFolder(binding.folderId, project, signal);
      const filename = path.join(workspace, "workspace-owner.json");
      writePrivateStateFile(filename, owner);
      await sink.write(projectId, "workspace-owner.json", filename, undefined, signal);
      const confirmed = await sink.read(projectId, "workspace-owner.json", signal);
      if (!confirmed?.bytes.equals(owner)) throw conflict();
      return projectId;
    });
  }

  private async withLease<T>(directory: string, signal: AbortSignal, work: () => Promise<T>): Promise<T> {
    const busy = new WorkspaceError("A Visual QA operation already owns the workspace publication lock.");
    const timeout = AbortSignal.any([signal, AbortSignal.timeout(30_000)]);
    let release: (() => void) | undefined;
    while (!release) {
      timeout.throwIfAborted();
      try {
        release = acquireLease(directory, () => busy);
      } catch (error) {
        if (error !== busy) throw error;
        await delay(100 + Math.random() * 100, undefined, { signal: timeout });
      }
    }
    try {
      signal.throwIfAborted();
      return await work();
    } finally {
      release();
    }
  }

  private base(): string {
    const requested = path.resolve(this.options.home);
    if (!fs.existsSync(requested)) taskStateDirectory(requested, this.options.allowedRoots);
    return this.stateDirectory(requested, "visual-drive");
  }

  private workspace(workspaceKey: string): string {
    return this.stateDirectory(this.stateDirectory(this.base(), "workspaces"), workspaceKeySchema.parse(workspaceKey));
  }

  private existingWorkspace(workspaceKey: string): string | undefined {
    const key = workspaceKeySchema.parse(workspaceKey);
    const base = this.existingDirectory(path.resolve(this.options.home), "visual-drive");
    const workspaces = base && this.existingDirectory(base, "workspaces");
    return workspaces && this.existingDirectory(workspaces, key);
  }

  private existingDirectory(parent: string, name: string): string | undefined {
    return fs.lstatSync(path.join(parent, name), { throwIfNoEntry: false }) ? this.stateDirectory(parent, name) : undefined;
  }

  private stateDirectory(parent: string, name: string): string {
    return taskStateDirectory(path.join(parent, name), this.options.allowedRoots);
  }

  private runDirectory(workspace: string, runId: string): string {
    return this.stateDirectory(this.stateDirectory(workspace, "runs"), z.uuid().parse(runId));
  }

  private binding(): VisualDriveBinding {
    return loadVisualDriveBinding(path.join(this.base(), "binding.json"));
  }

  private index(workspace: string): WorkspaceIndex {
    return readState(path.join(workspace, "index.json"), indexSchema) ?? { version: 1, suites: [] };
  }

  private saveIndex(workspace: string, index: WorkspaceIndex): void {
    writeState(path.join(workspace, "index.json"), indexSchema.parse(index));
  }

  private saveResult(run: string, result: VisualResult): void {
    writeState(path.join(run, "result.json"), visualResultSchema.parse(result));
  }

  private journalDirectory(): string {
    return this.stateDirectory(this.base(), "journals");
  }

  private journalFilename(jobId: string): string {
    return path.join(this.journalDirectory(), jobIdSchema.parse(jobId) + ".json");
  }

  private journal(jobId: string): Journal | undefined {
    const record = readState(this.journalFilename(jobId), journalSchema);
    if (record && record.jobId !== jobId) throw stateError();
    return record;
  }

  private save(journal: Journal): void {
    writeState(this.journalFilename(journal.jobId), journalSchema.parse(journal));
  }

  private jobFields({ version, jobId, workspaceKey, rootId, suiteId, prior }: Journal) {
    return { version, jobId, workspaceKey, rootId, suiteId, prior };
  }

  private pendingFilename(workspace: string): string {
    return path.join(workspace, "pending-job.json");
  }

  private pending(workspace: string): string | undefined {
    return readState(this.pendingFilename(workspace), jobIdSchema);
  }

  private clearPending(workspace: string, jobId: string): void {
    if (this.pending(workspace) === jobId) clearState(this.pendingFilename(workspace));
  }

  private pruneJournals(): void {
    const directory = this.journalDirectory();
    const cutoff = Date.now() - publishedJournalMs;
    for (const entry of fs.readdirSync(directory)) {
      const jobId = entry.slice(0, -5);
      if (!entry.endsWith(".json") || !GEMINI_JOB_ID.test(jobId)) continue;
      const filename = path.join(directory, entry);
      const metadata = fs.lstatSync(filename, { throwIfNoEntry: false });
      if (!metadata || metadata.mtimeMs >= cutoff) continue;
      if (this.journal(jobId)?.state === "committed") clearState(filename);
    }
  }
}
