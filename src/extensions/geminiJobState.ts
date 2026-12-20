import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { z } from "zod";
import { syncPrivateStateDirectory, taskStateDirectory, writePrivateStateFile } from "./tasksStore.js";

export const GEMINI_JOB_ID = /^[A-Za-z0-9_-]{43}$/;
const DIGEST = /^[a-f0-9]{64}$/;
const LEASE_FILE = /^lease-[a-f0-9-]{36}\.json$/;
const DARWIN_UNVERIFIED_START = "darwin-unverified";
const RECORD_TTL_MS = 60 * 60_000;
const MAX_RECORDS = 512;
const MAX_BYTES = 32 * 1024 * 1024;
const MAX_RECORD_BYTES = 512 * 1024;
const MARKER_BYTES = 512;

const markerSchema = z.strictObject({ issued: z.int().positive(), request: z.string().regex(DIGEST) });
const leaseSchema = z.strictObject({ pid: z.int().positive(), start: z.string().min(1).max(128) });
export const geminiJobStatusSchema = z.enum(["queued", "running", "succeeded", "failed", "cancelled", "timed_out"]);
export const geminiJobStageSchema = z.string().regex(/^[a-z][a-z0-9_-]{0,63}$/);
const resultSchema = z.strictObject({
  job_id: z.string().regex(GEMINI_JOB_ID),
  workspace_id: z.string().regex(/^ws_[a-f0-9]{24}$/),
  status: geminiJobStatusSchema,
  stage: geminiJobStageSchema.optional(),
  exit_code: z.int().nullable().optional(),
  stderr: z.string().optional(),
  message: z.string().optional(),
  snapshot_sha256: z.string().regex(DIGEST).optional(),
  snapshot_files: z.int().nonnegative().optional(),
  snapshot_excluded: z.int().nonnegative().optional(),
  reason: z.enum(["interrupted", "state_write_failed"]).optional(),
  cleanup_failed: z.literal(true).optional(),
  output_truncated: z.literal(true).optional()
});
export type GeminiJobResult = z.infer<typeof resultSchema>;

const recordSchema = z.strictObject({
  version: z.literal(2),
  operation: z.string().regex(DIGEST),
  request: z.string().regex(DIGEST),
  legacyRequest: z.string().regex(DIGEST),
  createdAt: z.int().positive(),
  startedAt: z.int().positive().optional(),
  finishedAt: z.int().positive().optional(),
  expiresAt: z.int().positive().optional(),
  processCleanupUnconfirmed: z.literal(true).optional(),
  result: resultSchema,
  output: z.record(z.string(), z.json())
}).refine(record => {
  const terminal = record.result.status !== "queued" && record.result.status !== "running";
  return (!record.startedAt || record.startedAt >= record.createdAt) &&
    (record.result.status !== "queued" || record.startedAt === undefined) &&
    (record.result.status !== "running" || record.startedAt !== undefined) &&
    (terminal
      ? record.finishedAt !== undefined && record.finishedAt >= (record.startedAt ?? record.createdAt) &&
        record.expiresAt === record.finishedAt + RECORD_TTL_MS
      : record.finishedAt === undefined && record.expiresAt === undefined);
});
export type GeminiJobRecord = z.infer<typeof recordSchema>;

type JobSummary = Pick<GeminiJobResult, "job_id" | "workspace_id" | "status" | "stage"> & { createdAt: number };
export function geminiJobSummary(record: GeminiJobRecord): JobSummary {
  const { job_id, workspace_id, status, stage } = record.result;
  return { job_id, workspace_id, status, ...(stage !== undefined && { stage }), createdAt: record.createdAt };
}

type RecordIndex = Pick<GeminiJobRecord, "operation" | "expiresAt"> & JobSummary & {
  accountedBytes: number;
};

function missing(error: unknown): boolean {
  return (error as NodeJS.ErrnoException).code === "ENOENT";
}

export function readGeminiPrivateFile(filename: string, limit: number, unavailable: () => Error, expectedMode?: number): string {
  const flags = fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0) | (fs.constants.O_NONBLOCK ?? 0);
  const fd = fs.openSync(filename, flags);
  try {
    const stat = fs.fstatSync(fd);
    const posix = typeof process.getuid === "function";
    if (!stat.isFile() || stat.nlink !== 1 ||
        (posix && (stat.uid !== process.getuid!() || (stat.mode & 0o077) ||
          (expectedMode !== undefined && (stat.mode & 0o777) !== expectedMode))) ||
        stat.size > limit) {
      throw unavailable();
    }
    const bytes = Buffer.alloc(stat.size + 1);
    let offset = 0;
    while (offset < bytes.length) {
      const length = fs.readSync(fd, bytes, offset, bytes.length - offset, null);
      if (!length) break;
      offset += length;
    }
    if (offset !== stat.size || fs.fstatSync(fd).mtimeMs !== stat.mtimeMs) throw unavailable();
    return bytes.subarray(0, offset).toString("utf8");
  } finally {
    fs.closeSync(fd);
  }
}

function pidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ESRCH") return false;
    if ((error as NodeJS.ErrnoException).code === "EPERM") return true;
    throw error;
  }
}

function processStart(pid: number): string | null | undefined {
  if (!pidAlive(pid)) return undefined;
  if (process.platform === "linux") {
    let stat: string;
    try {
      stat = fs.readFileSync("/proc/" + pid + "/stat", "utf8");
    } catch (error) {
      if (missing(error) && !pidAlive(pid)) return undefined;
      throw error;
    }
    const ticks = stat.slice(stat.lastIndexOf(")") + 2).split(" ")[19];
    if (/^[0-9]+$/.test(ticks)) return ticks;
  } else if (process.platform === "darwin") {
    const ps = spawnSync("/bin/ps", ["-p", String(pid), "-o", "lstart="], {
      timeout: 1000, maxBuffer: 256, encoding: "utf8", env: { LC_ALL: "C", TZ: "UTC" }
    });
    const start = ps.stdout?.trim();
    if (ps.status === 0 && start) return start;
    if (!pidAlive(pid)) return undefined;
    const code = (ps.error as NodeJS.ErrnoException | undefined)?.code;
    if (code === "EPERM" || code === "EACCES") return null;
  } else if (process.platform === "win32") {
    return `win32-${pid}`;
  }
  throw new Error("Cannot identify the queue owner's process.");
}

function removeMissingOk(filename: string): void {
  try {
    fs.unlinkSync(filename);
  } catch (error) {
    if (!missing(error)) throw error;
  }
}

export function acquireLease(directory: string, unavailable: () => Error): () => void {
  const filename = path.join(directory, "lease-" + randomUUID() + ".json");
  try {
    const start = processStart(process.pid);
    const owner = leaseSchema.parse({ pid: process.pid, start: start === null ? DARWIN_UNVERIFIED_START : start });
    writePrivateStateFile(filename, Buffer.from(JSON.stringify(owner)));
    for (const entry of fs.readdirSync(directory)) {
      const candidate = path.join(directory, entry);
      if (!LEASE_FILE.test(entry) || candidate === filename) continue;
      let previous: z.infer<typeof leaseSchema>;
      try {
        previous = leaseSchema.parse(JSON.parse(readGeminiPrivateFile(candidate, 512, unavailable, 0o600)));
      } catch (error) {
        if (missing(error)) continue;
        throw error;
      }
      const previousStart = processStart(previous.pid);
      // Without a birth timestamp, retain every lease whose owner might still be alive.
      if (previousStart !== undefined && (previousStart === null || previous.start === DARWIN_UNVERIFIED_START ||
          previous.start === previousStart)) throw unavailable();
      removeMissingOk(candidate);
    }
  } catch (error) {
    removeMissingOk(filename);
    throw error;
  }
  return () => {
    removeMissingOk(filename);
    syncPrivateStateDirectory(directory);
  };
}

export function finishGeminiRecord(record: GeminiJobRecord, result: GeminiJobResult, output = record.output): GeminiJobRecord {
  const finishedAt = Math.max(record.startedAt ?? record.createdAt, Date.now());
  return { ...record, result, output, finishedAt, expiresAt: finishedAt + RECORD_TTL_MS };
}

export class GeminiJobState {
  private readonly operations: string;
  private readonly records: string;
  private readonly releaseLease: () => void;
  private readonly index = new Map<string, RecordIndex>();
  private readonly byOperation = new Map<string, string>();
  private readonly legacy = new Map<string, number>();
  private usedBytes = 0;

  constructor(private readonly directory: string, roots: readonly string[], private readonly unavailable: () => Error) {
    this.releaseLease = acquireLease(directory, unavailable);
    try {
      this.operations = taskStateDirectory(path.join(directory, "operations"), roots);
      this.records = taskStateDirectory(path.join(directory, "records"), roots);
      syncPrivateStateDirectory(path.dirname(directory));
      syncPrivateStateDirectory(directory);
      for (const entry of fs.readdirSync(this.records)) {
        const filename = path.join(this.records, entry);
        const id = entry.slice(0, -5);
        if (entry.endsWith(".json") && GEMINI_JOB_ID.test(id)) {
          const record = this.read(id);
          if (this.byOperation.has(record.operation)) throw unavailable();
          this.track(record, fs.statSync(filename).size);
        } else if (/^[A-Za-z0-9_-]{43}\.json\.[a-f0-9-]{36}\.tmp$/.test(entry)) {
          removeMissingOk(filename);
        }
      }
      for (const entry of fs.readdirSync(this.records)) {
        const progress = /^([A-Za-z0-9_-]{43})\.phases$/.exec(entry);
        if (progress && !this.index.has(progress[1]!)) removeMissingOk(path.join(this.records, entry));
      }
      const entries = fs.readdirSync(this.operations);
      for (const entry of entries) {
        const key = entry.slice(0, -5);
        const filename = path.join(this.operations, entry);
        if (entry.endsWith(".json") && DIGEST.test(key)) {
          const stat = fs.lstatSync(filename);
          const posix = typeof process.getuid === "function";
          if (!stat.isFile() || stat.nlink !== 1 ||
              (posix && (stat.uid !== process.getuid!() || (stat.mode & 0o077))) ||
              stat.size > MARKER_BYTES) throw unavailable();
          if (!this.byOperation.has(key)) this.legacy.set(key, stat.mtimeMs + RECORD_TTL_MS);
        } else if (/^[a-f0-9]{64}\.json\.[a-f0-9-]{36}\.tmp$/.test(entry)) {
          removeMissingOk(filename);
        }
      }
    } catch (error) {
      this.releaseLease();
      throw error;
    }
  }

  recoverable(): GeminiJobRecord[] {
    return [...this.index.values()].filter(entry => entry.expiresAt === undefined).map(entry => this.read(entry.job_id));
  }

  summaries(workspaceId: string, now: number): Map<string, JobSummary> {
    const entries = new Map<string, JobSummary>();
    for (const entry of this.index.values()) {
      if (entry.workspace_id === workspaceId && (entry.expiresAt === undefined || entry.expiresAt > now)) {
        entries.set(entry.job_id, entry);
      }
    }
    return entries;
  }

  close(): void {
    this.releaseLease();
  }

  find(id: string, now: number): GeminiJobRecord | undefined {
    const entry = this.index.get(id);
    return entry && (entry.expiresAt === undefined || entry.expiresAt > now) ? this.read(id) : undefined;
  }

  finishedForCleanup(id: string): GeminiJobRecord | undefined {
    if (this.index.get(id)?.expiresAt === undefined) return undefined;
    const record = this.read(id);
    return record.startedAt !== undefined && record.result.reason === undefined && !record.processCleanupUnconfirmed ? record : undefined;
  }

  replay(operation: string, request: string, legacyRequest: string, now: number): GeminiJobRecord | "legacy" | "conflict" | undefined {
    const id = this.byOperation.get(operation);
    const record = id && this.find(id, now);
    if (record) return record.request === request ? record : "conflict";
    const legacyExpiry = this.legacy.get(operation);
    if (legacyExpiry === undefined || legacyExpiry <= now) return undefined;
    const previous = markerSchema.parse(JSON.parse(
      readGeminiPrivateFile(this.markerPath(operation), MARKER_BYTES, this.unavailable)
    ));
    return previous.request === legacyRequest ? "legacy" : "conflict";
  }

  canReserve(): boolean {
    return this.index.size + this.legacy.size < MAX_RECORDS &&
      this.usedBytes + MAX_RECORD_BYTES + (this.legacy.size + 1) * MARKER_BYTES <= MAX_BYTES;
  }

  add(record: GeminiJobRecord): void {
    if (this.byOperation.has(record.operation) || this.legacy.has(record.operation)) throw this.unavailable();
    this.save(record);
    this.writeMarker(record);
  }

  save(record: GeminiJobRecord): void {
    const bytes = Buffer.from(JSON.stringify(recordSchema.parse(record)));
    if (bytes.length > MAX_RECORD_BYTES) throw this.unavailable();
    if (record.finishedAt !== undefined) this.writeMarker(record);
    writePrivateStateFile(this.recordPath(record.result.job_id), bytes);
    this.track(record, bytes.length);
  }

  prune(now: number, scratchJobs: ReadonlySet<string>): void {
    let removedRecord = false;
    let removedMarker = false;
    for (const [id, entry] of this.index) {
      if (entry.expiresAt === undefined || entry.expiresAt > now || scratchJobs.has(id)) continue;
      removeMissingOk(path.join(this.records, id + ".phases"));
      removeMissingOk(this.recordPath(id));
      removedRecord = true;
      if (this.byOperation.get(entry.operation) === id) {
        removeMissingOk(this.markerPath(entry.operation));
        removedMarker = true;
        this.byOperation.delete(entry.operation);
      }
      this.index.delete(id);
      this.usedBytes -= entry.accountedBytes;
    }
    for (const [key, expiry] of this.legacy) {
      if (expiry > now) continue;
      removeMissingOk(this.markerPath(key));
      removedMarker = true;
      this.legacy.delete(key);
    }
    if (removedRecord) syncPrivateStateDirectory(this.records);
    if (removedMarker) syncPrivateStateDirectory(this.operations);
  }

  private track(record: GeminiJobRecord, bytes: number): void {
    const id = record.result.job_id;
    const previous = this.index.get(id);
    const accountedBytes = (record.expiresAt === undefined ? MAX_RECORD_BYTES : bytes) + MARKER_BYTES;
    this.index.set(id, { ...geminiJobSummary(record), operation: record.operation, expiresAt: record.expiresAt, accountedBytes });
    this.byOperation.set(record.operation, id);
    this.legacy.delete(record.operation);
    this.usedBytes += accountedBytes - (previous?.accountedBytes ?? 0);
  }

  private read(id: string): GeminiJobRecord {
    const record = recordSchema.parse(JSON.parse(readGeminiPrivateFile(this.recordPath(id), MAX_RECORD_BYTES, this.unavailable, 0o600)));
    if (record.result.job_id !== id) throw this.unavailable();
    return record;
  }

  private recordPath(id: string): string {
    return path.join(this.records, id + ".json");
  }

  private markerPath(operation: string): string {
    return path.join(this.operations, operation + ".json");
  }

  private writeMarker(record: GeminiJobRecord): void {
    const bytes = Buffer.from(JSON.stringify({ issued: record.createdAt, request: record.legacyRequest }));
    writePrivateStateFile(this.markerPath(record.operation), bytes, record.finishedAt ?? record.createdAt);
  }
}
