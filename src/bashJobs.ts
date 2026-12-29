import { spawn, type ChildProcess } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import {
  makeExpandedWindowsBashEnv,
  makeRestrictedBashEnv,
  resolveBashInvocation,
  resolveExpandedWindowsBash,
  WINDOWS_BASH_PREPARE_MS,
  type BashInvocation
} from "./bashEnv.js";
import {
  assertBashSession,
  assertExpandedBashWorkspace,
  assertSafeCommand,
  isWritableGeminiBashWorkspace
} from "./bashPolicy.js";
import { terminateExpandedWindowsProcessTree, terminateProcessTree } from "./bashOps.js";
import { HeadTailStreamBuffer } from "./bashStreamBuffer.js";
import type { BashMode, BashRuntime, WorkspaceConfig } from "./config.js";
import { WorkspaceError, type PathGuard, type Workspace } from "./guard.js";
import { pathRedactions, redactPathsInText, type PathRedactions } from "./pathLabels.js";
import { redactSensitiveText } from "./redact.js";

export const BASH_JOB_ID = /^bash_[a-f0-9]{24}$/;
export const BASH_JOB_WAIT_MAX_MS = 45_000;
export const BASH_JOB_DEFAULT_WAIT_MS = 25_000;
export const BASH_JOB_DEFAULT_TIMEOUT_MS = 300_000;
export const BASH_JOB_MAX_TIMEOUT_MS = 600_000;

const MAX_CONCURRENT_JOBS = 3;
const MAX_RETAINED_JOBS = 30;
const MAX_WAITERS_PER_JOB = 4;
const MAX_WAIT_GROUPS = 8;
const JOB_TTL_MS = 30 * 60_000;
const MAX_OBSERVED_OUTPUT_BYTES = 32 * 1024 * 1024;
const POLICY_SWEEP_MS = 1_500;
const RETENTION_SWEEP_MS = 60_000;

export type BashJobStatus = "running" | "succeeded" | "failed" | "cancelled" | "timed_out";
export type BashJobTerminationReason =
  | "timeout"
  | "output_limit"
  | "cancelled"
  | "policy_disabled"
  | "policy_downgraded"
  | "shutdown"
  | "start_failed";

export interface BashJobSnapshot {
  job_id: string;
  workspace_id: string;
  type: "bash";
  status: BashJobStatus;
  command: string;
  cwd: string;
  bash_mode: Exclude<BashMode, "off">;
  bash_runtime: BashRuntime;
  created_at: string;
  started_at: string;
  finished_at?: string;
  elapsed_ms: number;
  timeout_ms: number;
  last_output_ms_ago: number | null;
  observed_bytes: number;
  exit_code: number | null;
  signal: NodeJS.Signals | null;
  stdout: string;
  stderr: string;
  truncated: boolean;
  reason?: BashJobTerminationReason;
  cancellation_requested?: true;
  cleanup_unconfirmed?: true;
  duplicate?: true;
}

export interface BashJobSummary {
  job_id: string;
  workspace_id: string;
  type: "bash";
  status: BashJobStatus;
  created_at: string;
  finished_at?: string;
  elapsed_ms: number;
  exit_code: number | null;
  command: string;
  reason?: BashJobTerminationReason;
}

export type BashJobTerminationReporter = (outcome: {
  reason: "timeout" | "output_limit" | "aborted";
  cleanup_unconfirmed: boolean;
  elapsed_ms: number;
}) => void;

function expandedBashPaths(config: WorkspaceConfig, workspace: Pick<Workspace, "id" | "root">): PathRedactions {
  const paths = pathRedactions(config, workspace);
  if (process.platform !== "win32") return paths;
  const variants: PathRedactions = [];
  for (const [absolute, label] of paths) {
    const drivePath = /^([a-z]):[\\/](.*)$/i.exec(absolute);
    if (!drivePath) continue;
    const [, drive, tail] = drivePath;
    const slash = tail.replaceAll("\\", "/");
    variants.push([`${drive}:/${slash}`, label], [`/${drive}/${slash}`, label]);
  }
  return [...paths, ...variants].sort(([a], [b]) => b.length - a.length);
}

function summarizeCommand(command: string): string {
  const singleLine = command.replace(/\s+/g, " ").trim();
  return singleLine.length > 120 ? `${singleLine.slice(0, 117)}...` : singleLine;
}

interface BashJobEntry {
  jobId: string;
  workspaceId: string;
  workspaceRoot: string;
  displayCommand: string;
  cwd: string;
  bashMode: Exclude<BashMode, "off">;
  allowedUnderSafe: boolean;
  bashRuntime: BashRuntime;
  createdAtMs: number;
  createdAtIso: string;
  startedMonoMs: number;
  startedAtIso: string;
  finishedAtMs?: number;
  finishedMonoMs?: number;
  finishedAtIso?: string;
  expiresAtMs?: number;
  lastOutputMonoMs?: number;
  timeoutMs: number;
  status: BashJobStatus;
  exitCode: number | null;
  signal: NodeJS.Signals | null;
  reason?: BashJobTerminationReason;
  cancellationRequested?: true;
  cleanupUnconfirmed?: true;
  operationKey?: string;
  requestFingerprint?: string;
  stdout: HeadTailStreamBuffer;
  stderr: HeadTailStreamBuffer;
  observedBytes: number;
  paths: PathRedactions;
  child?: ChildProcess;
  terminate?: (reason: BashJobTerminationReason) => void;
  done: Promise<void>;
}

export class BashJobManager {
  readonly waitLimit = BASH_JOB_WAIT_MAX_MS;
  private readonly jobs = new Map<string, BashJobEntry>();
  private readonly operations = new Map<string, string>();
  private readonly waiters = new Map<string, Set<() => void>>();
  private readonly resolveBashMode: () => BashMode;
  private readonly recordTermination?: BashJobTerminationReporter;
  private readonly sweepTimer: NodeJS.Timeout;
  private policyTimer?: NodeJS.Timeout;
  private closing = false;
  private closedPromise?: Promise<void>;

  constructor(options: {
    resolveBashMode: () => BashMode;
    recordTermination?: BashJobTerminationReporter;
  }) {
    this.resolveBashMode = options.resolveBashMode;
    this.recordTermination = options.recordTermination;
    this.sweepTimer = setInterval(() => this.prune(), RETENTION_SWEEP_MS);
    this.sweepTimer.unref();
  }

  hasJobs(): boolean {
    this.prune();
    return this.jobs.size > 0;
  }

  activity(): { running: number; completed: number } {
    this.syncPolicy();
    this.prune();
    let running = 0;
    let completed = 0;
    for (const job of this.jobs.values()) {
      if (job.status === "running") running += 1;
      else completed += 1;
    }
    return { running, completed };
  }

  syncPolicy(overrideMode?: BashMode): void {
    const liveMode = overrideMode ?? this.resolveBashMode();
    if (liveMode === "off") {
      this.cancelMatching(() => true, "policy_disabled");
    } else if (liveMode === "safe") {
      this.cancelMatching(job => !job.allowedUnderSafe, "policy_downgraded");
    }
  }

  private cancelMatching(predicate: (job: BashJobEntry) => boolean, reason: BashJobTerminationReason): void {
    for (const job of this.jobs.values()) {
      if (job.status === "running" && predicate(job)) {
        job.terminate?.(reason);
      }
    }
  }

  private effectiveModeFor(_config: WorkspaceConfig, _workspace: Workspace, liveMode: BashMode): BashMode {
    return liveMode;
  }

  private assertAuthorizedWorkspace(config: WorkspaceConfig, workspace: Workspace): void {
    if (!isWritableGeminiBashWorkspace(config, workspace)) {
      throw new WorkspaceError("Gemini Bash requires an exact registered workspace with write access.");
    }
  }

  private updatePolicyTimer(): void {
    let anyRunning = false;
    for (const job of this.jobs.values()) {
      if (job.status === "running") {
        anyRunning = true;
        break;
      }
    }
    if (anyRunning && !this.policyTimer && !this.closing) {
      this.policyTimer = setInterval(() => this.syncPolicy(), POLICY_SWEEP_MS);
      this.policyTimer.unref();
    } else if (!anyRunning && this.policyTimer) {
      clearInterval(this.policyTimer);
      this.policyTimer = undefined;
    }
  }

  private wakeWaiters(jobId: string): void {
    const group = this.waiters.get(jobId);
    if (!group) return;
    for (const notify of [...group]) notify();
  }

  private prune(): void {
    const now = Date.now();
    const terminal: BashJobEntry[] = [];
    for (const job of this.jobs.values()) {
      if (job.status === "running") continue;
      if (job.expiresAtMs !== undefined && job.expiresAtMs <= now) {
        this.deleteJob(job);
      } else {
        terminal.push(job);
      }
    }
    if (terminal.length > MAX_RETAINED_JOBS) {
      terminal.sort((a, b) => (a.finishedAtMs ?? a.createdAtMs) - (b.finishedAtMs ?? b.createdAtMs));
      const excess = terminal.length - MAX_RETAINED_JOBS;
      for (let i = 0; i < excess; i += 1) {
        this.deleteJob(terminal[i]!);
      }
    }
  }

  private deleteJob(job: BashJobEntry): void {
    this.jobs.delete(job.jobId);
    if (job.operationKey && this.operations.get(job.operationKey) === job.jobId) {
      this.operations.delete(job.operationKey);
    }
  }

  private snapshot(job: BashJobEntry, duplicate?: true): BashJobSnapshot {
    const nowMono = performance.now();
    const running = job.status === "running";
    const endMono = job.finishedMonoMs ?? nowMono;
    const elapsedMs = Math.max(0, Math.round(endMono - job.startedMonoMs));
    const sanitize = (text: string) => redactSensitiveText(redactPathsInText(text, job.paths, process.platform === "win32"));
    const stdout = job.stdout.render(process.platform, running || Boolean(job.reason), sanitize);
    const stderr = job.stderr.render(process.platform, running || Boolean(job.reason), sanitize);
    return {
      job_id: job.jobId,
      workspace_id: job.workspaceId,
      type: "bash",
      status: job.status,
      command: job.displayCommand,
      cwd: job.cwd,
      bash_mode: job.bashMode,
      bash_runtime: job.bashRuntime,
      created_at: job.createdAtIso,
      started_at: job.startedAtIso,
      ...(job.finishedAtIso !== undefined && { finished_at: job.finishedAtIso }),
      elapsed_ms: elapsedMs,
      timeout_ms: job.timeoutMs,
      last_output_ms_ago: job.lastOutputMonoMs !== undefined ? Math.max(0, Math.round(endMono - job.lastOutputMonoMs)) : null,
      observed_bytes: job.observedBytes,
      exit_code: job.exitCode,
      signal: job.signal,
      stdout: stdout.text,
      stderr: stderr.text,
      truncated: stdout.truncated || stderr.truncated || job.reason === "output_limit",
      ...(job.reason !== undefined && { reason: job.reason }),
      ...(job.cancellationRequested && running && { cancellation_requested: true }),
      ...(job.cleanupUnconfirmed && { cleanup_unconfirmed: true }),
      ...(duplicate && { duplicate: true })
    };
  }

  private summary(job: BashJobEntry): BashJobSummary {
    const endMono = job.finishedMonoMs ?? performance.now();
    return {
      job_id: job.jobId,
      workspace_id: job.workspaceId,
      type: "bash",
      status: job.status,
      created_at: job.createdAtIso,
      ...(job.finishedAtIso !== undefined && { finished_at: job.finishedAtIso }),
      elapsed_ms: Math.max(0, Math.round(endMono - job.startedMonoMs)),
      exit_code: job.exitCode,
      command: summarizeCommand(job.displayCommand),
      ...(job.reason !== undefined && { reason: job.reason })
    };
  }

  private assertCwdDirectory(cwdAbs: string): void {
    let cwdIsDir = false;
    try {
      cwdIsDir = fs.statSync(cwdAbs).isDirectory();
    } catch {
      cwdIsDir = false;
    }
    if (!cwdIsDir) {
      throw new WorkspaceError("Bash cwd must be an existing workspace directory.");
    }
  }

  private findDuplicateOperation(operationKey: string | undefined, fingerprint: string | undefined): BashJobSnapshot | undefined {
    if (!operationKey) return undefined;
    const existingId = this.operations.get(operationKey);
    const existing = existingId ? this.jobs.get(existingId) : undefined;
    if (!existing) return undefined;
    if (existing.requestFingerprint !== fingerprint) {
      throw new WorkspaceError("This operation_id was already used for a different background Bash command.");
    }
    return this.snapshot(existing, true);
  }

  private assertConcurrencyLimit(): void {
    let runningCount = 0;
    for (const existing of this.jobs.values()) {
      if (existing.status === "running") runningCount += 1;
    }
    if (runningCount >= MAX_CONCURRENT_JOBS) {
      throw new WorkspaceError(`At most ${MAX_CONCURRENT_JOBS} background Bash jobs can run concurrently. Wait for or cancel an active job.`);
    }
  }

  private resolveEffectiveBashConfig(config: WorkspaceConfig, workspace: Workspace): {
    effectiveMode: Exclude<BashMode, "off">;
    effectiveConfig: WorkspaceConfig;
  } {
    const liveMode = this.resolveBashMode();
    const effectiveMode = this.effectiveModeFor(config, workspace, liveMode);
    if (effectiveMode === "off") {
      throw new WorkspaceError("Bash is disabled by runtime policy.");
    }
    const effectiveConfig: WorkspaceConfig = {
      ...config,
      bashMode: effectiveMode,
      geminiBashScope: effectiveMode === "full" ? "full" : "workspace"
    };
    assertBashSession(effectiveConfig);
    assertExpandedBashWorkspace(effectiveConfig, workspace);
    return { effectiveMode, effectiveConfig };
  }

  private async prepareBashJobExecution(
    config: WorkspaceConfig,
    guard: PathGuard,
    workspace: Workspace,
    input: { command: string; cwd?: string; timeoutMs?: number; operationId?: string; signal?: AbortSignal }
  ): Promise<
    | { duplicate: BashJobSnapshot }
    | {
        command: string;
        cwdAbs: string;
        relativeCwd: string;
        timeoutMs: number;
        operationKey?: string;
        fingerprint?: string;
        windows: boolean;
        invocation: BashInvocation;
        env: NodeJS.ProcessEnv;
        effectiveModeAtSpawn: Exclude<BashMode, "off">;
        effectiveConfigAtSpawn: WorkspaceConfig;
      }
  > {
    if (this.closing) throw new WorkspaceError("Background Bash is shutting down.");
    this.syncPolicy();
    this.prune();

    const command = input.command;
    if (!command?.trim()) throw new WorkspaceError("command is required.");
    this.assertAuthorizedWorkspace(config, workspace);

    const { effectiveConfig: effectiveConfigInitial } = this.resolveEffectiveBashConfig(config, workspace);
    assertSafeCommand(effectiveConfigInitial, command);

    const cwdAbs = guard.resolve(workspace, input.cwd ?? ".").absPath;
    this.assertCwdDirectory(cwdAbs);
    const relativeCwd = path.relative(workspace.root, cwdAbs) || ".";
    const timeoutMs = Math.max(1_000, Math.min(input.timeoutMs ?? BASH_JOB_DEFAULT_TIMEOUT_MS, BASH_JOB_MAX_TIMEOUT_MS));

    const operationKey = input.operationId ? `${workspace.id}:${input.operationId}` : undefined;
    const fingerprint = operationKey
      ? createHash("sha256")
          .update(JSON.stringify({ workspaceId: workspace.id, command, cwd: relativeCwd, timeoutMs }))
          .digest("hex")
      : undefined;

    const initialDuplicate = this.findDuplicateOperation(operationKey, fingerprint);
    if (initialDuplicate) return { duplicate: initialDuplicate };
    this.assertConcurrencyLimit();

    const windows = process.platform === "win32";
    let invocation: BashInvocation;
    let env: NodeJS.ProcessEnv;
    if (windows) {
      if (config.bashRuntime === "wsl") throw new WorkspaceError("Gemini Bash requires native Bash.");
      const prepDeadline = AbortSignal.timeout(Math.min(timeoutMs, WINDOWS_BASH_PREPARE_MS));
      const prepSignal = input.signal ? AbortSignal.any([input.signal, prepDeadline]) : prepDeadline;
      try {
        invocation = await resolveExpandedWindowsBash(effectiveConfigInitial, prepSignal);
        env = await makeExpandedWindowsBashEnv(prepSignal);
        if (config.skillsDir) env = { ...env, FW_SKILLS_DIR: config.skillsDir };
      } catch (error) {
        if (input.signal?.aborted) throw new WorkspaceError("Bash request was cancelled before execution.");
        if (prepDeadline.aborted) throw new WorkspaceError("Native Bash preparation timed out.");
        throw error;
      }
    } else {
      invocation = resolveBashInvocation(effectiveConfigInitial);
      env = makeRestrictedBashEnv(effectiveConfigInitial);
    }
    if (invocation.runtime !== "native-bash") {
      throw new WorkspaceError("Gemini Bash requires native Bash.");
    }

    // Re-check abort, policy, workspace authorization, concurrency, and idempotency immediately before spawn.
    if (input.signal?.aborted) throw new WorkspaceError("Bash request was cancelled before execution.");
    if (this.closing) throw new WorkspaceError("Background Bash is shutting down.");
    const { effectiveMode: effectiveModeAtSpawn, effectiveConfig: effectiveConfigAtSpawn } = this.resolveEffectiveBashConfig(config, workspace);
    assertSafeCommand(effectiveConfigAtSpawn, command);

    const spawnDuplicate = this.findDuplicateOperation(operationKey, fingerprint);
    if (spawnDuplicate) return { duplicate: spawnDuplicate };
    this.assertConcurrencyLimit();

    const cwdAtSpawn = guard.resolve(workspace, input.cwd ?? ".").absPath;
    if (cwdAtSpawn !== cwdAbs) {
      throw new WorkspaceError("Bash cwd changed before execution.");
    }
    this.assertCwdDirectory(cwdAtSpawn);

    return {
      command,
      cwdAbs,
      relativeCwd,
      timeoutMs,
      operationKey,
      fingerprint,
      windows,
      invocation,
      env,
      effectiveModeAtSpawn,
      effectiveConfigAtSpawn
    };
  }

  private spawnManagedBashJob(
    workspace: Workspace,
    prepared: {
      command: string;
      cwdAbs: string;
      relativeCwd: string;
      timeoutMs: number;
      operationKey?: string;
      fingerprint?: string;
      windows: boolean;
      invocation: BashInvocation;
      env: NodeJS.ProcessEnv;
      effectiveModeAtSpawn: Exclude<BashMode, "off">;
      effectiveConfigAtSpawn: WorkspaceConfig;
    }
  ): BashJobSnapshot {
    const {
      command, cwdAbs, relativeCwd, timeoutMs, operationKey, fingerprint,
      windows, invocation, env, effectiveModeAtSpawn, effectiveConfigAtSpawn
    } = prepared;
    const paths = expandedBashPaths(effectiveConfigAtSpawn, workspace);
    const displayCommand = redactSensitiveText(redactPathsInText(command, paths, windows));
    const jobId = `bash_${randomBytes(12).toString("hex")}`;
    const now = Date.now();
    const nowMono = performance.now();
    const nowIso = new Date(now).toISOString();
    let resolveDone!: () => void;
    const done = new Promise<void>(resolve => { resolveDone = resolve; });

    const allowedUnderSafe = effectiveModeAtSpawn === "safe";
    const entry: BashJobEntry = {
      jobId,
      workspaceId: workspace.id,
      workspaceRoot: workspace.root,
      displayCommand,
      cwd: relativeCwd,
      bashMode: effectiveModeAtSpawn,
      allowedUnderSafe,
      bashRuntime: invocation.runtime,
      createdAtMs: now,
      createdAtIso: nowIso,
      startedMonoMs: nowMono,
      startedAtIso: nowIso,
      timeoutMs,
      status: "running",
      exitCode: null,
      signal: null,
      operationKey,
      requestFingerprint: fingerprint,
      stdout: new HeadTailStreamBuffer(),
      stderr: new HeadTailStreamBuffer(),
      observedBytes: 0,
      paths,
      done
    };

    const child = spawn(invocation.executable, ["--noprofile", "--norc", "-c", command], {
      cwd: cwdAbs,
      env,
      stdio: ["ignore", "pipe", "pipe"],
      detached: !windows,
      windowsHide: true
    });
    entry.child = child;
    this.jobs.set(jobId, entry);
    if (operationKey) this.operations.set(operationKey, jobId);

    let settled = false;
    let terminationReason: BashJobTerminationReason | undefined;
    let cleanupPending = false;
    let closed: { exitCode: number | null; signal: NodeJS.Signals | null } | undefined;
    let killTimer: NodeJS.Timeout | undefined;
    let drainTimer: NodeJS.Timeout | undefined;

    const clearTimers = () => {
      clearTimeout(timeoutTimer);
      if (killTimer) clearTimeout(killTimer);
      if (drainTimer) clearTimeout(drainTimer);
    };

    const finish = (exitCode: number | null, signal: NodeJS.Signals | null) => {
      if (settled) return;
      if (killTimer && child.pid) {
        if (!terminateProcessTree(child, "SIGKILL")) entry.cleanupUnconfirmed = true;
      }
      settled = true;
      clearTimers();
      const finishedAt = Date.now();
      const finishedMono = performance.now();
      entry.finishedAtMs = finishedAt;
      entry.finishedMonoMs = finishedMono;
      entry.finishedAtIso = new Date(finishedAt).toISOString();
      entry.expiresAtMs = finishedAt + JOB_TTL_MS;
      entry.child = undefined;
      entry.terminate = undefined;
      entry.signal = signal;
      if (terminationReason) {
        entry.reason = terminationReason;
        entry.exitCode = null;
        if (terminationReason === "timeout") entry.status = "timed_out";
        else if (terminationReason === "output_limit" || terminationReason === "start_failed") entry.status = "failed";
        else entry.status = "cancelled";
        const reporterReason = terminationReason === "timeout"
          ? "timeout"
          : terminationReason === "output_limit"
          ? "output_limit"
          : "aborted";
        try {
          this.recordTermination?.({
            reason: reporterReason,
            cleanup_unconfirmed: entry.cleanupUnconfirmed === true,
            elapsed_ms: Math.max(0, Math.round(finishedMono - entry.startedMonoMs))
          });
        } catch {
          // Ignore telemetry reporter errors so settlement always completes.
        }
      } else {
        entry.exitCode = exitCode;
        entry.status = exitCode === 0 ? "succeeded" : "failed";
      }
      this.updatePolicyTimer();
      this.prune();
      this.wakeWaiters(jobId);
      resolveDone();
    };

    const terminateWithEscalation = (reason: BashJobTerminationReason) => {
      if (terminationReason || settled) return;
      terminationReason = reason;
      if (reason === "cancelled" || reason === "policy_disabled" || reason === "policy_downgraded" || reason === "shutdown") {
        entry.cancellationRequested = true;
      }
      drainTimer = setTimeout(() => {
        if (settled) return;
        entry.cleanupUnconfirmed = true;
        child.stdout?.destroy();
        child.stderr?.destroy();
        child.unref();
        finish(child.exitCode, child.signalCode);
      }, 3_000);
      drainTimer.unref();

      if (windows) {
        cleanupPending = true;
        void terminateExpandedWindowsProcessTree(child).catch(() => false).then(confirmed => {
          cleanupPending = false;
          if (!confirmed) entry.cleanupUnconfirmed = true;
          if (closed) finish(closed.exitCode, closed.signal);
        });
        return;
      }
      if (!terminateProcessTree(child, "SIGTERM")) entry.cleanupUnconfirmed = true;
      killTimer = setTimeout(() => {
        killTimer = undefined;
        if (!settled && !terminateProcessTree(child, "SIGKILL")) entry.cleanupUnconfirmed = true;
      }, 1_500);
      killTimer.unref();
    };
    entry.terminate = terminateWithEscalation;

    const timeoutTimer = setTimeout(() => terminateWithEscalation("timeout"), timeoutMs);
    timeoutTimer.unref();

    const onOutput = (stream: HeadTailStreamBuffer, chunk: Buffer) => {
      entry.lastOutputMonoMs = performance.now();
      entry.observedBytes += chunk.byteLength;
      stream.append(chunk);
      if (entry.observedBytes > MAX_OBSERVED_OUTPUT_BYTES) {
        terminateWithEscalation("output_limit");
      }
    };

    child.stdout?.on("data", (chunk: Buffer | string) => onOutput(entry.stdout, Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)));
    child.stderr?.on("data", (chunk: Buffer | string) => onOutput(entry.stderr, Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)));
    child.on("error", () => {
      if (settled) return;
      if (terminationReason) {
        entry.cleanupUnconfirmed = true;
        return;
      }
      terminationReason = "start_failed";
      finish(null, null);
    });
    child.on("close", (exitCode, signal) => {
      if (cleanupPending) closed = { exitCode, signal };
      else finish(exitCode, signal);
    });

    this.updatePolicyTimer();
    return this.snapshot(entry);
  }

  async submit(
    config: WorkspaceConfig,
    guard: PathGuard,
    workspace: Workspace,
    input: { command: string; cwd?: string; timeoutMs?: number; operationId?: string; signal?: AbortSignal }
  ): Promise<BashJobSnapshot> {
    const prepared = await this.prepareBashJobExecution(config, guard, workspace, input);
    if ("duplicate" in prepared) return prepared.duplicate;
    return this.spawnManagedBashJob(workspace, prepared);
  }

  private find(config: WorkspaceConfig, workspace: Workspace, jobId: string): BashJobEntry {
    this.syncPolicy();
    this.prune();
    this.assertAuthorizedWorkspace(config, workspace);
    const job = this.jobs.get(jobId);
    if (!job || job.workspaceId !== workspace.id || job.workspaceRoot !== workspace.root) {
      throw new WorkspaceError("The background Bash job was not found or has expired.");
    }
    return job;
  }

  get(config: WorkspaceConfig, workspace: Workspace, jobId: string): BashJobSnapshot {
    return this.snapshot(this.find(config, workspace, jobId));
  }

  async wait(
    config: WorkspaceConfig,
    workspace: Workspace,
    jobId: string,
    waitMs: number,
    signal?: AbortSignal
  ): Promise<BashJobSnapshot> {
    if (!Number.isInteger(waitMs) || waitMs < 0 || waitMs > this.waitLimit) {
      throw new WorkspaceError(`wait_ms must be an integer between 0 and ${this.waitLimit}.`);
    }
    const job = this.find(config, workspace, jobId);
    if (!waitMs || signal?.aborted || job.status !== "running") {
      return this.snapshot(job);
    }
    const existingGroup = this.waiters.get(jobId);
    if (existingGroup ? existingGroup.size >= MAX_WAITERS_PER_JOB : this.waiters.size >= MAX_WAIT_GROUPS) {
      return this.snapshot(job);
    }
    await new Promise<void>(resolve => {
      let group = this.waiters.get(jobId);
      if (!group) {
        group = new Set();
        this.waiters.set(jobId, group);
      }
      const done = () => {
        if (!group!.delete(done)) return;
        if (!group!.size) this.waiters.delete(jobId);
        clearTimeout(timer);
        signal?.removeEventListener("abort", done);
        resolve();
      };
      const timer = setTimeout(done, waitMs);
      timer.unref();
      group.add(done);
      signal?.addEventListener("abort", done, { once: true });
    });
    this.syncPolicy();
    return this.snapshot(this.jobs.get(jobId) ?? job);
  }

  recent(config: WorkspaceConfig, workspace: Workspace, limit = 10, status?: string): BashJobSummary[] {
    this.syncPolicy();
    this.prune();
    this.assertAuthorizedWorkspace(config, workspace);
    const items: BashJobSummary[] = [];
    for (const job of this.jobs.values()) {
      if (job.workspaceId !== workspace.id || job.workspaceRoot !== workspace.root) continue;
      if (status && job.status !== status) continue;
      items.push(this.summary(job));
    }
    return items
      .sort((a, b) => b.created_at.localeCompare(a.created_at) || b.job_id.localeCompare(a.job_id))
      .slice(0, limit);
  }

  async cancel(config: WorkspaceConfig, workspace: Workspace, jobId: string): Promise<BashJobSnapshot> {
    const job = this.find(config, workspace, jobId);
    if (job.status === "running") {
      job.terminate?.("cancelled");
      await Promise.race([
        job.done,
        new Promise<void>(resolve => {
          const timer = setTimeout(resolve, 500);
          timer.unref();
        })
      ]);
    }
    return this.snapshot(job);
  }

  close(): Promise<void> {
    return this.closedPromise ??= (async () => {
      this.closing = true;
      clearInterval(this.sweepTimer);
      if (this.policyTimer) {
        clearInterval(this.policyTimer);
        this.policyTimer = undefined;
      }
      const pending: Promise<void>[] = [];
      for (const job of this.jobs.values()) {
        if (job.status === "running") {
          job.terminate?.("shutdown");
          pending.push(job.done);
        }
      }
      for (const jobId of [...this.waiters.keys()]) this.wakeWaiters(jobId);
      if (pending.length) await Promise.allSettled(pending);
      this.jobs.clear();
      this.operations.clear();
      this.waiters.clear();
    })();
  }
}
