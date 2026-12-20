import { createHash, randomBytes } from "node:crypto";
import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";
import { z } from "zod";
import type { WorkspaceConfig } from "../config.js";
import { WorkspaceError, isSubpath, workspaceIdForRoot, type Workspace } from "../guard.js";
import { pathRedactions, redactPathsInText } from "../pathLabels.js";
import { redactSensitiveText } from "../redact.js";
import { takeGeminiSnapshot } from "./geminiSnapshot.js";
import { syncPrivateStateDirectory, taskStateDirectory } from "./tasksStore.js";
import { finishGeminiRecord, GEMINI_JOB_ID, geminiJobStageSchema, geminiJobSummary, GeminiJobState, type GeminiJobRecord, type GeminiJobResult } from "./geminiJobState.js";

const MAX_WAITING = 4;
const MAX_WAIT_GROUPS = 8;
const MAX_WAITERS_PER_JOB = 4;
const SNAPSHOT_TIMEOUT_MS = 40_000;
const RETENTION_SWEEP_MS = 60_000;
const HOST_RECOVERY_DELAYS_MS = [5_000, 15_000, 30_000] as const;
export const MAX_SERIALIZED_OUTPUT_TEXT = 128 * 1024;
const MAX_SERIALIZED_MESSAGE = 4 * 1024;
const TRUNCATED_OUTPUT = "\n[output truncated]";
export const GEMINI_OPERATION_ID = /^[A-Za-z0-9][A-Za-z0-9_.-]{7,127}$/;
export const GEMINI_DEFAULT_WAIT_MS = 5_000;
export const GEMINI_MAX_WAIT_MS = 25_000;
export { GEMINI_JOB_ID, readGeminiPrivateFile, type GeminiJobResult } from "./geminiJobState.js";

let waitGroupCount = 0;

export type GeminiJobCompletion = Pick<GeminiJobResult, "exit_code" | "stderr" | "message" | "output_truncated" | "cleanup_failed"> & {
  status: Exclude<GeminiJobResult["status"], "queued" | "running">;
};
export type GeminiJobErrorReporter = (reason: "state_write_failed" | "cleanup_failed" | "interrupted", jobId?: string) => void;

type SnapshotSelection = Parameters<typeof takeGeminiSnapshot>[4];
type LegacyReplay = { duplicate: true; reason: "legacy_result_unavailable" };
export interface GeminiJobProgress {
  queue_position?: number;
  queue_elapsed_ms?: number;
  running_elapsed_ms?: number;
  runner_timeout_ms?: number;
  cancellation_requested?: boolean;
}
type JobResponse<Output extends object> = GeminiJobResult & Partial<Output> & GeminiJobProgress;
type JsonValue = GeminiJobRecord["output"][string];

interface BackendOptions<Request, Output extends object> {
  name: string;
  statePath: string;
  allowedWorkspaces?: readonly string[];
  maxQueueWaitMs: number;
  waitMaxMs?: number;
  runnerTimeoutMs?(request: Request): number;
  outputSchema: z.ZodType<Partial<Output>>;
  statusDetails?(record: GeminiJobRecord, directory: string): Partial<Output>;
  recordError?: GeminiJobErrorReporter;
  ready(): boolean;
  validateNew?(request: Request): void;
  fingerprintInput?(request: Request): unknown;
}

interface SnapshotBackend<Request, Output extends object> {
  runHost?: never;
  recoverHost?: never;
  deferCompletion?: never;
  selection(request: Request, snapshotPaths?: string[]): SnapshotSelection;
  run(
    request: Request, jobDir: string, signal: AbortSignal, workspace: Workspace,
    snapshot: Awaited<ReturnType<typeof takeGeminiSnapshot>>
  ): Promise<GeminiJobCompletion & Partial<Output>>;
}

export interface GeminiHostJobProgress {
  jobId: string;
  setStage(stage: string): void;
}

interface HostBackend<Request, Output extends object> {
  runHost(request: Request, jobDir: string, signal: AbortSignal, workspace: Workspace,
          progress: GeminiHostJobProgress): Promise<GeminiJobCompletion & Partial<Output>>;
  recoverHost?(record: GeminiJobRecord, signal: AbortSignal): Promise<(GeminiJobCompletion & Partial<Output>) | undefined>;
  deferCompletion?(error: unknown): boolean;
  selection?: never;
  run?: never;
}

type Backend<Request, Output extends object> = BackendOptions<Request, Output> &
  (SnapshotBackend<Request, Output> | HostBackend<Request, Output>);

interface Job<Request> {
  workspace: Workspace;
  record: GeminiJobRecord;
  request: Request;
  snapshotPaths?: string[];
  abort: AbortController;
  cancellationRequested?: true;
}

interface PendingHostJob {
  record: GeminiJobRecord;
  scratch?: string;
  attempt: number;
  nextAttemptAt: number;
}

const hash = (value: string) => createHash("sha256").update(value, "utf8").digest("hex");

function requestFingerprint(value: unknown): string {
  return hash(JSON.stringify(value, (_key, data: unknown) =>
    data && typeof data === "object" && !Array.isArray(data)
      ? Object.fromEntries(Object.entries(data).sort(([a], [b]) => a < b ? -1 : a === b ? 0 : 1))
      : data));
}

function cleanJson(value: JsonValue, clean: (text: string) => string): JsonValue {
  if (typeof value === "string") return clean(value);
  if (Array.isArray(value)) return value.map(entry => cleanJson(entry, clean));
  if (value && typeof value === "object") {
    return Object.fromEntries(Object.entries(value).map(([key, entry]) => [key, cleanJson(entry, clean)]));
  }
  return value;
}

function capDisplayText(text: string, maxBytes: number, onClip: () => void): string {
  if (Buffer.byteLength(JSON.stringify(text)) <= maxBytes) return text;
  onClip();
  let lower = 0;
  let upper = Math.min(text.length, maxBytes) + 1;
  while (upper - lower > 1) {
    const middle = Math.floor((upper + lower) / 2);
    if (Buffer.byteLength(JSON.stringify(text.slice(0, middle) + TRUNCATED_OUTPUT)) <= maxBytes) lower = middle;
    else upper = middle;
  }
  if (/[\uD800-\uDBFF]/.test(text.charAt(lower - 1))) lower--;
  return text.slice(0, lower) + TRUNCATED_OUTPUT;
}

export function geminiPrivatePath(filename: string, roots: readonly string[], unavailable: () => Error): string {
  if (!path.isAbsolute(filename)) throw unavailable();
  const directory = fs.realpathSync.native(path.dirname(filename));
  const parent = fs.statSync(directory);
  if (typeof process.getuid === "function" && (parent.uid !== process.getuid() || (parent.mode & 0o022))) {
    throw unavailable();
  }
  const canonical = path.join(directory, path.basename(filename));
  if (roots.some((root) => isSubpath(canonical, root) || isSubpath(root, canonical))) throw unavailable();
  return canonical;
}

export function validGeminiSnapshotTarget(value: string): boolean {
  if (value === ".") return true;
  return !path.posix.isAbsolute(value) && !/[\\:\x00-\x1f\x7f]/.test(value) &&
    value.split("/").every((part) => part && !part.startsWith(".") && !part.startsWith("-"));
}

export function validateGeminiSnapshotPaths(paths: string[]): string[] {
  if (!Array.isArray(paths) || paths.length < 1 || paths.length > 16 ||
      paths.some((entry) => typeof entry !== "string" || entry.length > 512 || !validGeminiSnapshotTarget(entry)) ||
      new Set(paths).size !== paths.length || (paths.length > 1 && paths.includes("."))) {
    throw new WorkspaceError("snapshot_paths must contain 1–16 distinct literal relative paths, or a single '.' to copy the workspace.");
  }
  return [...paths].sort();
}

export function cleanGeminiJobOutput(config: WorkspaceConfig, data: string, replacements: ReadonlyArray<readonly [string, string]>): string {
  let output = data.replace(/[\x00-\x08\x0b-\x1f\x7f]/g, "");
  for (const [filename, label] of replacements) output = output.replaceAll(filename, label);
  if (config.authToken) output = output.replaceAll(config.authToken, "[REDACTED_SECRET]");
  return redactSensitiveText(redactPathsInText(output, pathRedactions(config)));
}

export class GeminiJobQueue<Request, Output extends object> {
  readonly directory: string;
  readonly waitLimit: number;
  private readonly store: GeminiJobState;
  private readonly jobs = new Map<string, Job<Request>>();
  private readonly undurable = new Map<string, GeminiJobRecord>();
  private readonly scratchJobs = new Set<string>();
  private readonly waiters = new Map<string, Set<() => void>>();
  private readonly pendingHostJobs = new Map<string, PendingHostJob>();
  private readonly hostRecoveryAbort = new AbortController();
  private readonly sweep: NodeJS.Timeout;
  private active?: Promise<void>;
  private recoveringScratch?: Promise<void>;
  private hostRecoveryTimer?: NodeJS.Timeout;
  private hostRecoveryInFlight?: Promise<void>;
  private closing?: Promise<void>;
  private stopping = false;
  private blocked = false;

  constructor(private readonly config: WorkspaceConfig, private readonly backend: Backend<Request, Output>) {
    const waitLimit = backend.waitMaxMs ?? GEMINI_DEFAULT_WAIT_MS;
    this.waitLimit = Math.min(config.geminiWaitMaxMs ?? waitLimit, backend.waitMaxMs ?? GEMINI_MAX_WAIT_MS, GEMINI_MAX_WAIT_MS);
    const unavailable = () => this.unavailable();
    const state = geminiPrivatePath(backend.statePath, config.allowedRoots, unavailable);
    this.directory = taskStateDirectory(state, config.allowedRoots);
    this.store = new GeminiJobState(this.directory, config.allowedRoots, unavailable);
    try {
      const scratch = this.scratchEntries();
      for (const id of scratch.keys()) this.scratchJobs.add(id);
      const pending = this.store.recoverable();
      if (backend.recoverHost && pending.length) {
        this.recoveringScratch = this.recoverHostJobs(pending, scratch);
      } else {
        for (const record of pending) this.recordInterrupted(record, scratch.has(record.result.job_id));
        this.store.prune(Date.now(), this.scratchJobs);
        if (scratch.size) this.recoveringScratch = this.recoverScratch(scratch);
      }
      if (this.recoveringScratch) {
        this.recoveringScratch = this.recoveringScratch.finally(() => {
          this.recoveringScratch = undefined;
          this.prune();
          this.scheduleHostRecovery();
        });
      }
    } catch {
      this.report("state_write_failed");
      this.store.close();
      throw unavailable();
    }
    this.sweep = setInterval(() => this.prune(), RETENTION_SWEEP_MS).unref();
  }

  isClosed(): boolean {
    return this.stopping || this.blocked || this.recoveringScratch !== undefined;
  }

  activity(): { queued: number; running: number } {
    const counts = { queued: 0, running: 0 };
    for (const job of this.jobs.values()) {
      const status = job.record.result.status;
      if (status === "queued" || status === "running") counts[status]++;
    }
    if (this.active && !counts.running && !this.pendingHostJobs.size) counts.running = 1;
    return { queued: counts.queued, running: counts.running + this.pendingHostJobs.size };
  }

  private scratchEntries(): Map<string, string> {
    const entries = new Map<string, string>();
    for (const name of fs.readdirSync(this.directory)) {
      if (!name.startsWith("job-")) continue;
      const id = name.slice(4);
      if (GEMINI_JOB_ID.test(id)) entries.set(id, path.join(this.directory, name));
      else if (/^[A-Za-z0-9]{6}$/.test(id)) {
        this.blocked = true;
        this.report("cleanup_failed");
      }
    }
    return entries;
  }

  private recordInterrupted(record: GeminiJobRecord, scratchExists: boolean): void {
    this.store.save(finishGeminiRecord(record, {
      ...record.result, status: "failed", reason: "interrupted",
      message: "The server stopped before recording a final result. The job will not be rerun automatically.",
      ...(scratchExists && { cleanup_failed: true })
    }));
    this.report("interrupted", record.result.job_id);
    this.wakeWaiters(record.result.job_id);
  }

  private async recoverHostJobs(records: GeminiJobRecord[], scratch: ReadonlyMap<string, string>): Promise<void> {
    const cleanable = new Map(scratch);
    for (const record of records) {
      if (this.stopping) return;
      const id = record.result.job_id;
      const directory = scratch.get(id);
      const outcome = await this.reconcileHostJob(record, directory);
      if (outcome !== "terminal") cleanable.delete(id);
      if (outcome === "retry") this.deferHostCompletion(record, directory);
    }
    await this.recoverScratch(cleanable);
  }

  private async reconcileHostJob(record: GeminiJobRecord, scratch?: string): Promise<"terminal" | "retry" | "state-failed"> {
    let completion: GeminiJobCompletion | undefined;
    try {
      if (record.startedAt !== undefined) completion = await this.backend.recoverHost?.(record, this.hostRecoveryAbort.signal);
    } catch {
      return "retry";
    }
    try {
      if (completion) {
        this.store.save(this.completedRecord(record, completion, scratch));
        this.wakeWaiters(record.result.job_id);
      } else {
        this.recordInterrupted(record, scratch !== undefined);
      }
      return "terminal";
    } catch {
      this.storageFailed();
      return "state-failed";
    }
  }

  private async recoverScratch(entries: ReadonlyMap<string, string>): Promise<void> {
    for (const [id, scratch] of entries) {
      try {
        if (!this.store.finishedForCleanup(id)) throw this.unavailable();
        const info = await fsp.lstat(scratch);
        const posix = typeof process.getuid === "function";
        if (!info.isDirectory() || (posix && (info.uid !== process.getuid!() || (info.mode & 0o077)))) throw this.unavailable();
        await this.removeScratch(id, scratch);
      } catch {
        this.blocked = true;
        this.report("cleanup_failed", id);
      }
    }
  }

  private async removeScratch(id: string, scratch: string): Promise<void> {
    await fsp.rm(scratch, { recursive: true, force: true });
    syncPrivateStateDirectory(this.directory);
    this.scratchJobs.delete(id);
  }

  assertWorkspace(workspace: Workspace): void {
    try {
      if (!this.config.allowedRoots.includes(workspace.root) ||
          workspace.id !== workspaceIdForRoot(workspace.root) ||
          fs.realpathSync.native(workspace.root) !== workspace.root ||
          !fs.lstatSync(workspace.root).isDirectory()) throw new Error();
    } catch {
      throw new WorkspaceError("Select an available registered workspace.");
    }
    if (this.backend.allowedWorkspaces && !this.backend.allowedWorkspaces.includes(workspace.root)) {
      throw new WorkspaceError(`This registered workspace is not enabled for ${this.backend.name}. Ask the operator to update its workspace allowlist.`);
    }
  }

  submit(workspace: Workspace, operationId: string, request: Request, metadata: Output, snapshotPaths?: string[]):
    (JobResponse<Output> & { duplicate?: true }) | LegacyReplay {
    this.assertWorkspace(workspace);
    if (this.stopping) throw this.unavailable();
    if (this.backend.runHost && snapshotPaths !== undefined) {
      throw new WorkspaceError("This host job does not take workspace snapshots.");
    }
    if (typeof operationId !== "string" || !GEMINI_OPERATION_ID.test(operationId)) {
      throw new WorkspaceError("operation_id must contain 8–128 letters, digits, dots, underscores, or dashes.");
    }
    const operation = hash(JSON.stringify([workspace.id, operationId]));
    const identity = this.backend.fingerprintInput?.(request) ?? request;
    const value = snapshotPaths ? { request: identity, snapshotPaths } : identity;
    const fingerprint = requestFingerprint(value);
    const now = Date.now();
    this.prune(now);
    let replay: GeminiJobRecord | "legacy" | "conflict" | undefined;
    try {
      const fault = [...this.undurable.values()].find(record => record.operation === operation && (record.expiresAt ?? 0) > now);
      replay = fault ? (fault.request === fingerprint ? fault : "conflict") : this.store.replay(operation, fingerprint, hash(JSON.stringify(value)), now);
    } catch {
      this.storageFailed();
      throw this.unavailable();
    }
    if (replay === "legacy") return { duplicate: true, reason: "legacy_result_unavailable" };
    if (replay === "conflict") throw new WorkspaceError("The operation_id is already used for a different request.");
    if (replay) {
      const current = this.withLiveProgress(replay);
      if (current.result.workspace_id !== workspace.id) throw this.unavailable();
      return { ...this.response(current), duplicate: true };
    }
    if (this.isClosed() || !this.backend.ready()) throw this.unavailable();
    if (this.workspaceHasPendingPublication(workspace.id)) {
      throw new WorkspaceError("This workspace has a publication awaiting journal reconciliation.");
    }
    this.backend.validateNew?.(request);
    if ([...this.jobs.values()].filter(job => job.record.result.status === "queued").length >= MAX_WAITING) {
      throw new WorkspaceError(`The ${this.backend.name} job queue is full. Try again shortly.`);
    }
    if (!this.store.canReserve()) {
      throw new WorkspaceError(`The ${this.backend.name} operation store is full. Try again later.`);
    }
    const jobId = randomBytes(32).toString("base64url");
    const record: GeminiJobRecord = {
      version: 2, operation, request: fingerprint, legacyRequest: hash(JSON.stringify(value)),
      createdAt: now,
      result: { job_id: jobId, workspace_id: workspace.id, status: "queued", ...(this.backend.runHost && { stage: "queued" }) },
      output: this.output(metadata)
    };
    try {
      this.store.add(record);
    } catch {
      this.storageFailed(record);
      throw this.unavailable();
    }
    this.jobs.set(jobId, { workspace, request, snapshotPaths, record, abort: new AbortController() });
    queueMicrotask(() => this.drain());
    return this.response(record);
  }

  recent(workspace: Workspace, limit: number, status?: GeminiJobResult["status"]) {
    this.assertWorkspace(workspace);
    if (this.stopping) throw this.unavailable();
    const now = Date.now();
    this.prune(now);
    const entries = this.store.summaries(workspace.id, now);
    for (const record of this.undurable.values()) {
      if (record.result.workspace_id === workspace.id) entries.set(record.result.job_id, geminiJobSummary(record));
    }
    return [...entries.values()]
      .filter(entry => status === undefined || entry.status === status)
      .sort((a, b) => b.createdAt - a.createdAt || a.job_id.localeCompare(b.job_id))
      .slice(0, limit)
      .map(({ job_id, status, stage, createdAt }) => ({
        job_id, status, ...(stage !== undefined && { stage }), created_at: new Date(createdAt).toISOString()
      }));
  }

  get(workspace: Workspace, jobId: string): JobResponse<Output> {
    return this.response(this.find(workspace, jobId));
  }

  updateCompletedOutput(workspace: Workspace, jobId: string,
                        update: (current: JobResponse<Output>) => Partial<Output>): void {
    if (this.isClosed()) throw this.unavailable();
    const record = this.find(workspace, jobId);
    if (this.isClosed() || !record.finishedAt || record.result.status !== "succeeded") {
      throw new WorkspaceError("Only a completed successful job can record a publication.");
    }
    const patch = this.output(update(this.response(record)));
    try {
      this.store.save({ ...record, output: { ...record.output, ...patch } });
    } catch {
      this.storageFailed();
      throw this.unavailable();
    }
  }

  async wait(workspace: Workspace, jobId: string, waitMs: number, signal?: AbortSignal): Promise<JobResponse<Output>> {
    if (!Number.isInteger(waitMs) || waitMs < 0 || waitMs > this.waitLimit) {
      throw new WorkspaceError(`wait_ms must be an integer between 0 and ${this.waitLimit}.`);
    }
    const record = this.find(workspace, jobId);
    if (!waitMs || signal?.aborted || record.finishedAt !== undefined) {
      return this.response(record);
    }
    const existing = this.waiters.get(jobId);
    if (existing ? existing.size >= MAX_WAITERS_PER_JOB : waitGroupCount >= MAX_WAIT_GROUPS) {
      return this.response(record);
    }
    await new Promise<void>((resolve) => {
      const waiting = existing ?? new Set<() => void>();
      if (!existing) {
        this.waiters.set(jobId, waiting);
        waitGroupCount++;
      }
      const done = () => {
        if (!waiting.delete(done)) return;
        if (!waiting.size) {
          this.waiters.delete(jobId);
          waitGroupCount--;
        }
        clearTimeout(timer);
        signal?.removeEventListener("abort", done);
        resolve();
      };
      const timer = setTimeout(done, waitMs);
      waiting.add(done);
      signal?.addEventListener("abort", done, { once: true });
    });
    return signal?.aborted || this.stopping ? this.response(record) : this.get(workspace, jobId);
  }

  private wakeWaiters(jobId: string): void {
    for (const done of this.waiters.get(jobId) ?? []) done();
  }

  cancel(workspace: Workspace, jobId: string): JobResponse<Output> {
    const record = this.find(workspace, jobId);
    const job = this.jobs.get(jobId);
    if (job?.record.result.status === "running" && !job.abort.signal.aborted) {
      job.cancellationRequested = true;
      job.record.result.message = "Cancellation requested.";
    }
    return this.response(job ? this.abortJob(job) : record);
  }

  close(): Promise<void> {
    this.stopping = true;
    this.closing ??= this.stop();
    return this.closing;
  }

  private async stop(): Promise<void> {
    clearInterval(this.sweep);
    clearTimeout(this.hostRecoveryTimer);
    this.hostRecoveryAbort.abort();
    for (const job of this.jobs.values()) this.abortJob(job);
    for (const jobId of this.waiters.keys()) this.wakeWaiters(jobId);
    try {
      await this.active;
      await this.recoveringScratch;
      await this.hostRecoveryInFlight;
    } finally {
      this.store.close();
    }
  }

  private unavailable(): WorkspaceError {
    return new WorkspaceError(`The ${this.backend.name} runner or job state is unavailable.`);
  }

  private report(reason: Parameters<GeminiJobErrorReporter>[0], jobId?: string): void {
    try { this.backend.recordError?.(reason, jobId); } catch { /* Diagnostics do not affect job results. */ }
  }

  private response(record: GeminiJobRecord): JobResponse<Output> {
    return {
      ...this.backend.outputSchema.parse(record.output), ...this.backend.statusDetails?.(record, this.directory),
      ...record.result, ...this.progress(record)
    };
  }

  private progress(record: GeminiJobRecord): GeminiJobProgress | undefined {
    if (!this.backend.runnerTimeoutMs || record.finishedAt !== undefined) return;
    const job = this.jobs.get(record.result.job_id);
    const { createdAt, startedAt } = record;
    const now = Date.now();
    if (!job) {
      if (startedAt !== undefined && this.pendingHostJobs.has(record.result.job_id)) {
        return { running_elapsed_ms: Math.max(0, now - startedAt) };
      }
      return;
    }
    const queuePosition = record.result.status === "queued"
      ? [...this.jobs.values()].filter(candidate => candidate.record.result.status === "queued").indexOf(job) + 1
      : 0;
    return {
      ...(queuePosition > 0 && { queue_position: queuePosition }),
      queue_elapsed_ms: Math.max(0, (startedAt ?? now) - createdAt),
      ...(startedAt !== undefined && { running_elapsed_ms: Math.max(0, now - startedAt) }),
      runner_timeout_ms: this.backend.runnerTimeoutMs(job.request),
      cancellation_requested: job.cancellationRequested === true
    };
  }

  private withLiveProgress(record: GeminiJobRecord): GeminiJobRecord {
    if (record.finishedAt !== undefined) return record;
    const { job_id } = record.result;
    return this.jobs.get(job_id)?.record ?? this.pendingHostJobs.get(job_id)?.record ?? record;
  }

  private find(workspace: Workspace, jobId: string): GeminiJobRecord {
    this.assertWorkspace(workspace);
    const now = Date.now();
    this.prune(now);
    if (!this.stopping && GEMINI_JOB_ID.test(jobId)) {
      let record: GeminiJobRecord | undefined;
      try {
        record = this.undurable.get(jobId) ?? this.jobs.get(jobId)?.record ?? this.store.find(jobId, now);
      } catch {
        this.storageFailed();
        throw this.unavailable();
      }
      if (record?.result.workspace_id === workspace.id) return this.withLiveProgress(record);
    }
    throw new WorkspaceError("The workspace job was not found or has expired.");
  }

  private prune(now = Date.now()): void {
    if (this.stopping) return;
    for (const [id, record] of this.undurable) {
      if ((record.expiresAt ?? 0) <= now) this.undurable.delete(id);
    }
    for (const job of this.jobs.values()) {
      if (job.record.result.status === "queued" && now - job.record.createdAt > this.backend.maxQueueWaitMs) {
        this.finish(job, { status: "timed_out", message: "The job waited too long to start." });
      }
    }
    try {
      this.store.prune(now, this.scratchJobs);
    } catch {
      this.storageFailed();
    }
  }

  private abortJob(job: Job<Request>): GeminiJobRecord {
    if (job.record.result.status === "queued") this.finish(job, { status: "cancelled" });
    else if (job.record.result.status === "running") job.abort.abort();
    return job.record;
  }

  private storageFailed(record?: GeminiJobRecord): void {
    if (!this.blocked || record) this.report("state_write_failed", record?.result.job_id);
    this.blocked = true;
    const fail = (previous: GeminiJobRecord) => {
      const result = finishGeminiRecord(previous, {
        ...previous.result, status: "failed", reason: "state_write_failed",
        message: "The job state could not be saved. New jobs are disabled until the store is reconciled."
      });
      this.undurable.set(previous.result.job_id, result);
      const job = this.jobs.get(previous.result.job_id);
      if (job) job.record = result;
      this.jobs.delete(previous.result.job_id);
      this.wakeWaiters(previous.result.job_id);
    };
    if (record) fail(record);
    for (const job of this.jobs.values()) {
      if (job.record.result.status === "queued") fail(job.record);
    }
  }

  private drain(): void {
    if (this.isClosed() || this.active) return;
    this.prune();
    const job = [...this.jobs.values()].find(candidate => candidate.record.result.status === "queued" &&
      !this.workspaceHasPendingPublication(candidate.workspace.id));
    if (!job || this.isClosed()) return;
    const running: GeminiJobRecord = {
      ...job.record, result: { ...job.record.result, status: "running" }, startedAt: Math.max(Date.now(), job.record.createdAt)
    };
    try {
      this.store.save(running);
    } catch {
      this.storageFailed(job.record);
      return;
    }
    job.record = running;
    this.active = this.execute(job).finally(() => {
      this.active = undefined;
      this.drain();
    });
  }

  private output(value: Partial<Output>, jobDir?: string, onClip?: () => void): GeminiJobRecord["output"] {
    const validated = this.backend.outputSchema.parse(value);
    const json = z.record(z.string(), z.json()).parse(JSON.parse(JSON.stringify(validated)));
    const cleaned = Object.fromEntries(Object.entries(json).map(([key, entry]) => [
      key, cleanJson(entry, text => this.clean(text, jobDir, onClip))
    ]));
    this.backend.outputSchema.parse(cleaned);
    return cleaned;
  }

  private clean(text: string, jobDir?: string, onClip?: () => void, maxBytes = MAX_SERIALIZED_OUTPUT_TEXT): string {
    const paths: Array<readonly [string, string]> = [[this.directory, "[job-state]"]];
    if (jobDir) paths.unshift([jobDir, "[job]"]);
    const cleaned = cleanGeminiJobOutput(this.config, text, paths);
    return onClip ? capDisplayText(cleaned, maxBytes, onClip) : cleaned;
  }

  private completedRecord(record: GeminiJobRecord, completion: GeminiJobCompletion, jobDir?: string): GeminiJobRecord {
    const { status, exit_code, stderr, message, output_truncated, cleanup_failed, ...backendOutput } = completion;
    let clipped = false;
    const onClip = () => { clipped = true; };
    const output = this.output(backendOutput as Partial<Output>, jobDir, onClip);
    return finishGeminiRecord({ ...record, ...(cleanup_failed && { processCleanupUnconfirmed: true }) }, {
      ...record.result, status, exit_code,
      ...(this.backend.runHost && status === "succeeded" && { stage: "completed" }),
      stderr: stderr === undefined ? undefined : this.clean(stderr, jobDir, onClip),
      message: message === undefined ? undefined : this.clean(message, jobDir, onClip, MAX_SERIALIZED_MESSAGE),
      ...(clipped || output_truncated ? { output_truncated: true } : {}),
      ...(cleanup_failed && { cleanup_failed })
    }, { ...record.output, ...output });
  }

  private finish(job: Job<Request>, completion: GeminiJobCompletion, jobDir?: string): GeminiJobRecord | undefined {
    try {
      const record = this.completedRecord(job.record, completion, jobDir);
      this.store.save(record);
      job.record = record;
      this.jobs.delete(record.result.job_id);
      this.wakeWaiters(record.result.job_id);
      return record;
    } catch {
      this.storageFailed(job.record);
      return undefined;
    }
  }

  private setStage(job: Job<Request>, stage: string): void {
    if (job.record.result.status !== "running" || job.record.result.stage === stage) return;
    const result = { ...job.record.result, stage: geminiJobStageSchema.parse(stage) };
    const next = { ...job.record, result };
    try {
      this.store.save(next);
      job.record = next;
    } catch {
      this.storageFailed(job.record);
      job.abort.abort();
      throw this.unavailable();
    }
  }

  private workspaceHasPendingPublication(workspaceId: string): boolean {
    return [...this.pendingHostJobs.values()].some(job => job.record.result.workspace_id === workspaceId);
  }

  private deferHostCompletion(record: GeminiJobRecord, scratch?: string): void {
    const id = record.result.job_id;
    const pending = {
      ...record,
      result: { ...record.result, message: "Publication confirmation is pending journal reconciliation." }
    };
    this.jobs.delete(id);
    this.pendingHostJobs.set(id, { record: pending, scratch, attempt: 0, nextAttemptAt: Date.now() + HOST_RECOVERY_DELAYS_MS[0] });
    try {
      this.store.save(pending);
    } catch {
      this.report("state_write_failed", id);
    }
    this.wakeWaiters(id);
    this.scheduleHostRecovery();
  }

  private scheduleHostRecovery(): void {
    clearTimeout(this.hostRecoveryTimer);
    if (this.stopping || this.recoveringScratch || this.hostRecoveryInFlight || !this.pendingHostJobs.size) return;
    const next = [...this.pendingHostJobs.values()].reduce((earliest, candidate) =>
      candidate.nextAttemptAt < earliest.nextAttemptAt ? candidate : earliest);
    this.hostRecoveryTimer = setTimeout(() => {
      if (this.stopping) return;
      this.hostRecoveryInFlight = this.retryHostRecovery(next).finally(() => {
        this.hostRecoveryInFlight = undefined;
        this.scheduleHostRecovery();
        this.drain();
      });
    }, Math.max(0, next.nextAttemptAt - Date.now())).unref();
  }

  private async retryHostRecovery(pending: PendingHostJob): Promise<void> {
    const { record, scratch } = pending;
    const id = record.result.job_id;
    const outcome = await this.reconcileHostJob(record, scratch);
    if (outcome === "retry") {
      pending.attempt = Math.min(pending.attempt + 1, HOST_RECOVERY_DELAYS_MS.length - 1);
      pending.nextAttemptAt = Date.now() + HOST_RECOVERY_DELAYS_MS[pending.attempt]!;
      return;
    }
    if (outcome === "terminal" && scratch) await this.recoverScratch(new Map([[id, scratch]]));
    this.pendingHostJobs.delete(id);
  }

  private async execute(job: Job<Request>): Promise<void> {
    let jobDir: string | undefined;
    let completion: GeminiJobCompletion;
    const signal = job.abort.signal;
    const backend = this.backend;
    const deadline = new Error(backend.runHost ? "The host job exceeded its time budget." : "The workspace snapshot exceeded its time budget.");
    const timeout = backend.runHost ? backend.runnerTimeoutMs?.(job.request) : SNAPSHOT_TIMEOUT_MS;
    const timer = timeout ? setTimeout(() => job.abort.abort(deadline), timeout) : undefined;
    try {
      if (!backend.ready()) throw this.unavailable();
      const scratch = path.join(this.directory, "job-" + job.record.result.job_id);
      await fsp.mkdir(scratch, { mode: 0o700 });
      jobDir = scratch;
      this.scratchJobs.add(job.record.result.job_id);
      signal.throwIfAborted();
      if (backend.runHost) {
        completion = await backend.runHost(job.request, jobDir, signal, job.workspace, {
          jobId: job.record.result.job_id, setStage: stage => this.setStage(job, stage)
        });
        if (completion.status === "cancelled" && signal.reason === deadline) {
          completion = { ...completion, status: "timed_out", message: deadline.message };
        }
      } else {
        const snapshot = await takeGeminiSnapshot(this.config, job.workspace, path.join(jobDir, "workspace"), signal,
          backend.selection(job.request, job.snapshotPaths));
        clearTimeout(timer);
        signal.throwIfAborted();
        job.record.result = { ...job.record.result, snapshot_sha256: snapshot.sha256, snapshot_files: snapshot.files, snapshot_excluded: snapshot.excluded };
        if (!backend.ready()) throw this.unavailable();
        completion = await backend.run(job.request, jobDir, signal, job.workspace, snapshot);
      }
    } catch (error) {
      if (backend.recoverHost && backend.deferCompletion?.(error)) {
        this.deferHostCompletion(job.record, jobDir);
        return;
      }
      completion = {
        status: signal.reason === deadline ? "timed_out" : signal.aborted ? "cancelled" : "failed",
        message: signal.reason === deadline ? deadline.message :
          signal.aborted ? undefined : error instanceof WorkspaceError ? error.message : "Could not prepare the workspace or start the runner."
      };
    } finally {
      clearTimeout(timer);
    }
    const record = job.record.finishedAt === undefined ? this.finish(job, completion, jobDir) : undefined;
    if (completion.cleanup_failed) {
      this.blocked = true;
      this.report("cleanup_failed", job.record.result.job_id);
      for (const waiting of this.jobs.values()) this.abortJob(waiting);
      return;
    }
    if (jobDir) {
      const id = job.record.result.job_id;
      try {
        await this.removeScratch(id, jobDir);
      } catch {
        this.blocked = true;
        this.report("cleanup_failed", id);
        if (record) {
          try {
            const current = this.store.find(id, Date.now()) ?? record;
            this.store.save({ ...current, result: { ...current.result, cleanup_failed: true } });
          } catch {
            this.report("state_write_failed", id);
          }
        }
        for (const waiting of this.jobs.values()) this.abortJob(waiting);
      }
    }
  }
}
