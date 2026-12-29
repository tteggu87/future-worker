import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";
import type { WorkspaceError } from "../guard.js";
import { syncPrivateStateDirectory } from "./tasksStore.js";
import { finishGeminiRecord, GEMINI_JOB_ID, GeminiJobState, type GeminiJobRecord, type GeminiJobResult } from "./geminiJobState.js";

export const HOST_RECOVERY_DELAYS_MS = [5_000, 15_000, 30_000] as const;

export type GeminiJobCompletion = Pick<GeminiJobResult, "exit_code" | "stderr" | "message" | "output_truncated" | "cleanup_failed"> & {
  status: Exclude<GeminiJobResult["status"], "queued" | "running">;
};
export type GeminiJobErrorReporter = (reason: "state_write_failed" | "cleanup_failed" | "interrupted", jobId?: string) => void;

export interface PendingHostJob {
  record: GeminiJobRecord;
  scratch?: string;
  attempt: number;
  nextAttemptAt: number;
}

export interface GeminiJobRecoveryHooks {
  recoverHost?: (record: GeminiJobRecord, signal: AbortSignal) => Promise<GeminiJobCompletion | undefined>;
  completedRecord(record: GeminiJobRecord, completion: GeminiJobCompletion, jobDir?: string): GeminiJobRecord;
  unavailable(): WorkspaceError;
  isStopping(): boolean;
  onBlocked(): void;
  onStorageFailed(): void;
  report(reason: Parameters<GeminiJobErrorReporter>[0], jobId?: string): void;
  wakeWaiters(jobId: string): void;
  deleteActiveJob(jobId: string): void;
  onPrune(): void;
  onDrain(): void;
}

export function scanScratchEntries(directory: string, onLegacyScratch: () => void): Map<string, string> {
  const entries = new Map<string, string>();
  for (const name of fs.readdirSync(directory)) {
    if (!name.startsWith("job-")) continue;
    const id = name.slice(4);
    if (GEMINI_JOB_ID.test(id)) entries.set(id, path.join(directory, name));
    else if (/^[A-Za-z0-9]{6}$/.test(id)) onLegacyScratch();
  }
  return entries;
}

export async function removeScratchDirectory(directory: string, scratch: string): Promise<void> {
  await fsp.rm(scratch, { recursive: true, force: true });
  syncPrivateStateDirectory(directory);
}

export class GeminiJobRecovery {
  readonly scratchJobs = new Set<string>();
  readonly pendingHostJobs = new Map<string, PendingHostJob>();
  private readonly hostRecoveryAbort = new AbortController();
  private recoveringScratch?: Promise<void>;
  private hostRecoveryTimer?: NodeJS.Timeout;
  private hostRecoveryInFlight?: Promise<void>;

  constructor(
    private readonly directory: string,
    private readonly store: GeminiJobState,
    private readonly hooks: GeminiJobRecoveryHooks
  ) {}

  isRecovering(): boolean {
    return this.recoveringScratch !== undefined;
  }

  workspaceHasPendingPublication(workspaceId: string): boolean {
    return [...this.pendingHostJobs.values()].some(job => job.record.result.workspace_id === workspaceId);
  }

  startInitialRecovery(): void {
    const scratch = scanScratchEntries(this.directory, () => {
      this.hooks.onBlocked();
      this.hooks.report("cleanup_failed");
    });
    for (const id of scratch.keys()) this.scratchJobs.add(id);
    const pending = this.store.recoverable();
    if (this.hooks.recoverHost && pending.length) {
      this.recoveringScratch = this.recoverHostJobs(pending, scratch);
    } else {
      for (const record of pending) this.recordInterrupted(record, scratch.has(record.result.job_id));
      this.store.prune(Date.now(), this.scratchJobs);
      if (scratch.size) this.recoveringScratch = this.recoverScratch(scratch);
    }
    if (this.recoveringScratch) {
      this.recoveringScratch = this.recoveringScratch.finally(() => {
        this.recoveringScratch = undefined;
        this.hooks.onPrune();
        this.scheduleHostRecovery();
      });
    }
  }

  async removeScratch(id: string, scratch: string): Promise<void> {
    await removeScratchDirectory(this.directory, scratch);
    this.scratchJobs.delete(id);
  }

  deferHostCompletion(record: GeminiJobRecord, scratch?: string): void {
    const id = record.result.job_id;
    const pending = {
      ...record,
      result: { ...record.result, message: "Publication confirmation is pending journal reconciliation." }
    };
    this.hooks.deleteActiveJob(id);
    this.pendingHostJobs.set(id, { record: pending, scratch, attempt: 0, nextAttemptAt: Date.now() + HOST_RECOVERY_DELAYS_MS[0] });
    try {
      this.store.save(pending);
    } catch {
      this.hooks.report("state_write_failed", id);
    }
    this.hooks.wakeWaiters(id);
    this.scheduleHostRecovery();
  }

  abort(): void {
    clearTimeout(this.hostRecoveryTimer);
    this.hostRecoveryAbort.abort();
  }

  async waitForIdle(): Promise<void> {
    await this.recoveringScratch;
    await this.hostRecoveryInFlight;
  }

  private recordInterrupted(record: GeminiJobRecord, scratchExists: boolean): void {
    this.store.save(finishGeminiRecord(record, {
      ...record.result, status: "failed", reason: "interrupted",
      message: "The server stopped before recording a final result. The job will not be rerun automatically.",
      ...(scratchExists && { cleanup_failed: true })
    }));
    this.hooks.report("interrupted", record.result.job_id);
    this.hooks.wakeWaiters(record.result.job_id);
  }

  private async recoverHostJobs(records: GeminiJobRecord[], scratch: ReadonlyMap<string, string>): Promise<void> {
    const cleanable = new Map(scratch);
    for (const record of records) {
      if (this.hooks.isStopping()) return;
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
      if (record.startedAt !== undefined) completion = await this.hooks.recoverHost?.(record, this.hostRecoveryAbort.signal);
    } catch {
      return "retry";
    }
    try {
      if (completion) {
        this.store.save(this.hooks.completedRecord(record, completion, scratch));
        this.hooks.wakeWaiters(record.result.job_id);
      } else {
        this.recordInterrupted(record, scratch !== undefined);
      }
      return "terminal";
    } catch {
      this.hooks.onStorageFailed();
      return "state-failed";
    }
  }

  private async recoverScratch(entries: ReadonlyMap<string, string>): Promise<void> {
    for (const [id, scratch] of entries) {
      try {
        if (!this.store.finishedForCleanup(id)) throw this.hooks.unavailable();
        const info = await fsp.lstat(scratch);
        const posix = typeof process.getuid === "function";
        if (!info.isDirectory() || (posix && (info.uid !== process.getuid!() || (info.mode & 0o077)))) throw this.hooks.unavailable();
        await this.removeScratch(id, scratch);
      } catch {
        this.hooks.onBlocked();
        this.hooks.report("cleanup_failed", id);
      }
    }
  }

  private scheduleHostRecovery(): void {
    clearTimeout(this.hostRecoveryTimer);
    if (this.hooks.isStopping() || this.recoveringScratch || this.hostRecoveryInFlight || !this.pendingHostJobs.size) return;
    const next = [...this.pendingHostJobs.values()].reduce((earliest, candidate) =>
      candidate.nextAttemptAt < earliest.nextAttemptAt ? candidate : earliest);
    this.hostRecoveryTimer = setTimeout(() => {
      if (this.hooks.isStopping()) return;
      this.hostRecoveryInFlight = this.retryHostRecovery(next).finally(() => {
        this.hostRecoveryInFlight = undefined;
        this.scheduleHostRecovery();
        this.hooks.onDrain();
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
}
