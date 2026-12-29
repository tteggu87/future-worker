import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { EventEmitter, once } from "node:events";
import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";
import { StringDecoder } from "node:string_decoder";
import { z } from "zod";
import { terminateProcessTree } from "../bashOps.js";
import { VM_PROTOCOL_MARKERS } from "../compat.js";
import type { WorkspaceConfig } from "../config.js";
import { WorkspaceError, isSubpath, type Workspace } from "../guard.js";
import {
  cleanGeminiJobOutput, GeminiJobQueue, type GeminiJobCompletion, geminiPrivatePath, MAX_SERIALIZED_OUTPUT_TEXT,
  readGeminiPrivateFile, validateGeminiSnapshotPaths, validGeminiSnapshotTarget
} from "./geminiJobQueue.js";

const MAX_SETTINGS_BYTES = 64 * 1024;
const MAX_RUN_OUTPUT_BYTES = 96 * 1024;
const MAX_CONTROL_BYTES = 24 * 1024;
const MAX_REVIEW_FILE_BYTES = 128 * 1024;
const TRUNCATED = "\n[output truncated]\n";
export const GEMINI_VM_TIMEOUTS = {
  preset: { defaultMs: 60_000, maxMs: 180_000 },
  command: { defaultMs: 110_000, maxMs: 300_000 }
} as const;
const CHECK_TTL_MS = 30_000;
const CHECK_RETRY_MS = 5_000;
const CHECK_TIMEOUT_MS = 5_000;
const CHECK_EXIT_GRACE_MS = 250;
const MAX_CHECK_OUTPUT_BYTES = 4096;
const RUNTIME_DEADLINE_MARKER = VM_PROTOCOL_MARKERS.DEADLINE;
const PRESET_ID = /^[a-z][a-z0-9_-]{0,63}$/;
const MANIFEST_KIND = z.enum(["unittest", "pytest", "ruff", "npm-test", "npm-build", "npm-typecheck", "source-check"]);
const supportedOverlayVersion = z.union([z.literal(1), z.literal(2)]);
const overlaySchema = z.strictObject({
  version: supportedOverlayVersion.optional(),
  archiveSha256: z.string().regex(/^[a-f0-9]{64}$/),
  lockSha256: z.string().regex(/^[a-f0-9]{64}$/)
});
const nodeOverlaySchema = overlaySchema.extend({
  version: z.literal(1),
  nodeAbi: z.number().int().min(1).max(10_000)
});
const resourceSchema = z.strictObject({
  cpuCount: z.number().int().min(2).max(4),
  memoryMiB: z.number().int().min(1024).max(2048),
  archiveFormat: z.enum(["gzip", "newc"]).optional()
});
const settingsSchema = z.strictObject({
  version: z.literal(1),
  runner: z.string().min(1).max(4096),
  presets: z.array(z.strictObject({
    id: z.string().regex(PRESET_ID),
    workspaceRoot: z.string().min(1).max(4096),
    kind: MANIFEST_KIND,
    paths: z.array(z.string().min(1).max(512)).max(16),
    pytestOverlay: overlaySchema.optional()
  })).max(128),
  projects: z.array(z.strictObject({
    workspaceRoot: z.string().min(1).max(4096),
    nodeOverlay: nodeOverlaySchema.optional(),
    resources: resourceSchema.optional()
  })).max(128).optional()
});
const runnerReadySchema = z.object({
  status: z.literal("ready"), backend: z.literal("vm"), version: z.literal(1),
  pytestOverlayVersion: supportedOverlayVersion.optional(),
  boundedOutputVersion: z.literal(1).optional(),
  nodeOverlayVersion: z.literal(1).optional(),
  resourceVersion: z.literal(1).optional(),
  reviewDiffVersion: z.literal(1).optional()
});
const reviewSchema = z.strictObject({
  version: z.literal(1),
  status: z.enum(["complete", "truncated", "unavailable"]),
  changes: z.array(z.strictObject({
    path: z.string().min(1).max(1024),
    before_sha256: z.string().regex(/^[a-f0-9]{64}$/),
    unified_diff: z.string().min(1).max(20 * 1024)
  })).max(128),
  omitted: z.strictObject({
    new: z.int().nonnegative(), deleted: z.int().nonnegative(), binary: z.int().nonnegative(),
    limited: z.int().nonnegative(), unsafe: z.int().nonnegative()
  })
});
const timingSchema = z.strictObject({
  prepare_ms: z.int().nonnegative(), archive_ms: z.int().nonnegative(), initrd_ms: z.int().nonnegative(),
  launch_ms: z.int().nonnegative(), guest_ready_ms: z.int().nonnegative().optional()
});
const controlSchema = z.strictObject({
  version: z.literal(1), output_truncated: z.literal(true).optional(),
  timings: timingSchema, review_diff: reviewSchema.optional()
});
const guestOutputSchema = z.strictObject({
  stdout: z.string().optional(), review_diff: reviewSchema.optional(), vm_timings: timingSchema.optional()
});
type Settings = z.infer<typeof settingsSchema>;
type Preset = Settings["presets"][number];
type ProjectSettings = NonNullable<Settings["projects"]>[number];
type NodeOverlaySelection = { workspaceId?: string; nodeOverlay?: z.infer<typeof nodeOverlaySchema> };
type GuestAction = ({
  type: "preset"; preset: string; kind: Preset["kind"]; paths: string[];
  pytestOverlay?: z.infer<typeof overlaySchema>;
} | { type: "command"; command: string }) & NodeOverlaySelection;
type GuestRequest = {
  version: 1; timeoutMs: number; action: GuestAction; reviewDiff?: true; resources?: ProjectSettings["resources"];
};
type ActionInput = { preset: string; snapshotPaths?: string[] } | { command: string; snapshotPaths?: string[]; reviewDiff?: boolean };
type JobInput = ActionInput & {
  operationId: string; timeoutMs?: number;
};
type GuestOutput = z.infer<typeof guestOutputSchema>;
type Review = z.infer<typeof reviewSchema>;
type RunnerCapabilities = Omit<z.infer<typeof runnerReadySchema>, "status" | "backend" | "version">;
type JobError = "state_write_failed" | "cleanup_failed" | "interrupted";
type ProbeFailure = "runner_changed" | "timeout" | "probe_failed" | "output_limit" | "invalid_response" | "shutdown";
type ReadinessReason = ProbeFailure | "state_unavailable" | "check_pending";
type Readiness = { status: "starting" | "ready" | "unavailable"; checkedAt?: string; reason?: ReadinessReason };
type ReadinessEvent = "starting" | "ready" | ProbeFailure;
type ProbeResult = ({ ready: true } & RunnerCapabilities) | { ready: false; reason: ProbeFailure };
type PresetInfo = Pick<Preset, "id" | "kind">;

const unavailable = () => new WorkspaceError("The Gemini VM runner is unavailable.");

function runnerStamp(filename: string): string {
  const stat = fs.lstatSync(filename);
  const posix = typeof process.getuid === "function";
  if (!stat.isFile() || stat.nlink !== 1 ||
      (posix && (stat.uid !== process.getuid!() || (stat.mode & 0o077) || !(stat.mode & 0o100))) ||
      fs.realpathSync.native(filename) !== filename) throw unavailable();
  return [stat.dev, stat.ino, stat.size, stat.mtimeMs, stat.ctimeMs].join(":");
}

function missingRunnerPath(filename: string, roots: readonly string[]): string {
  const normalized = path.resolve(filename);
  let ancestor = path.dirname(normalized);
  for (;;) {
    let canonical: string;
    try {
      canonical = fs.realpathSync.native(ancestor);
    } catch (error) {
      const parent = path.dirname(ancestor);
      if ((error as NodeJS.ErrnoException).code !== "ENOENT" || parent === ancestor) throw unavailable();
      ancestor = parent;
      continue;
    }
    const inferred = path.join(canonical, path.relative(ancestor, normalized));
    if (!fs.statSync(canonical).isDirectory() ||
        roots.some((root) => isSubpath(inferred, root) || isSubpath(root, inferred))) throw unavailable();
    return inferred;
  }
}

function validatePresets(config: Pick<WorkspaceConfig, "allowedRoots">, presets: Preset[]): void {
  const keys = new Set<string>();
  for (const preset of presets) {
    const key = preset.workspaceRoot + "\0" + preset.id;
    const npm = preset.kind.startsWith("npm-");
    if (!config.allowedRoots.includes(preset.workspaceRoot) || keys.has(key) ||
        !preset.paths.every(validGeminiSnapshotTarget) || (npm ? preset.paths.length !== 0 : !preset.paths.length) ||
        (preset.kind === "unittest" && preset.paths.length !== 1) ||
        (preset.kind === "source-check" && (preset.paths.length !== 1 || preset.paths[0] !== ".")) ||
        (preset.pytestOverlay && preset.kind !== "pytest")) {
      throw new WorkspaceError("The Gemini VM preset configuration has an invalid project, ID, or target.");
    }
    keys.add(key);
  }
}

export function parseGeminiExecutionSettings(config: Pick<WorkspaceConfig, "allowedRoots">, value: unknown): Settings {
  const settings = settingsSchema.parse(value);
  validatePresets(config, settings.presets);
  const projects = new Set<string>();
  for (const { workspaceRoot } of settings.projects ?? []) {
    if (!config.allowedRoots.includes(workspaceRoot) || projects.has(workspaceRoot)) {
      throw new WorkspaceError("The Gemini VM project configuration has an invalid or duplicate workspace.");
    }
    projects.add(workspaceRoot);
  }
  return settings;
}

export function validateGeminiExecutionRunner(config: Pick<WorkspaceConfig, "allowedRoots">, filename: string): void {
  runnerStamp(geminiPrivatePath(filename, config.allowedRoots, unavailable));
}

class BoundedLog {
  private readonly head: Buffer;
  private readonly tail: Buffer;
  private bytes = 0;
  private position = 0;

  constructor(private readonly limit: number) {
    this.head = Buffer.alloc(Math.floor((limit - TRUNCATED.length) / 4));
    this.tail = Buffer.alloc(limit - this.head.length);
  }

  get truncated(): boolean {
    return this.bytes > this.limit;
  }

  append(chunk: Buffer): void {
    const count = Math.min(Math.max(0, this.head.length - this.bytes), chunk.length);
    if (count) chunk.copy(this.head, this.bytes, 0, count);
    this.bytes += chunk.length;
    const rest = chunk.subarray(count);
    if (rest.length >= this.tail.length) {
      rest.copy(this.tail, 0, rest.length - this.tail.length);
      this.position = 0;
    } else {
      const first = Math.min(rest.length, this.tail.length - this.position);
      rest.copy(this.tail, this.position, 0, first);
      rest.copy(this.tail, 0, first);
      this.position = (this.position + rest.length) % this.tail.length;
    }
  }

  text(): string {
    const head = this.head.subarray(0, Math.min(this.bytes, this.head.length));
    if (!this.truncated) {
      return Buffer.concat([head, this.tail.subarray(0, this.bytes - head.length)]).toString("utf8");
    }
    const tail = Buffer.concat([this.tail.subarray(this.position), this.tail.subarray(0, this.position)]).subarray(TRUNCATED.length);
    let first = 0;
    while (first < tail.length && (tail[first]! & 0xc0) === 0x80) first++;
    return new StringDecoder("utf8").write(head) + TRUNCATED + tail.subarray(first).toString("utf8");
  }
}

function fitRunLog(text: string, limit: number): { text: string; truncated: boolean } {
  const bytes = Buffer.from(text);
  const budget = Buffer.byteLength(JSON.stringify(text)) > MAX_SERIALIZED_OUTPUT_TEXT
    ? Math.min(limit, Math.floor((MAX_SERIALIZED_OUTPUT_TEXT - 2) / 2))
    : limit;
  if (bytes.length <= budget) return { text, truncated: false };
  const bounded = new BoundedLog(budget);
  bounded.append(bytes);
  return { text: bounded.text(), truncated: true };
}

function unavailableReview(): Review {
  return {
    version: 1, status: "unavailable", changes: [],
    omitted: { new: 0, deleted: 0, binary: 0, limited: 0, unsafe: 0 }
  };
}

async function verifiedReview(review: Review | undefined, jobDir: string, clean: (value: string) => string): Promise<Review> {
  if (!review || review.status === "unavailable") return unavailableReview();
  const root = path.join(jobDir, "workspace");
  const paths = new Set<string>();
  const changes: Review["changes"] = [];
  let unsafe = 0;
  for (const change of review.changes) {
    if (!validGeminiSnapshotTarget(change.path) || change.path === "." || paths.has(change.path) ||
        !change.unified_diff.startsWith(`--- a/${change.path}\n+++ b/${change.path}\n@@ `) ||
        clean(change.unified_diff) !== change.unified_diff) {
      unsafe++;
      continue;
    }
    paths.add(change.path);
    try {
      const file = path.join(root, change.path);
      const flags = fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0) | (fs.constants.O_NONBLOCK ?? 0);
      const handle = await fsp.open(file, flags);
      try {
        const stat = await handle.stat();
        if (!stat.isFile() || stat.nlink !== 1 || stat.size > MAX_REVIEW_FILE_BYTES ||
            await fsp.realpath(file) !== file ||
            createHash("sha256").update(await handle.readFile()).digest("hex") !== change.before_sha256) {
          unsafe++;
          continue;
        }
        changes.push(change);
      } finally {
        await handle.close();
      }
    } catch {
      unsafe++;
    }
  }
  return unsafe ? {
    ...review, status: changes.length ? "truncated" : "unavailable", changes,
    omitted: { ...review.omitted, unsafe: review.omitted.unsafe + unsafe }
  } : review;
}

export class GeminiJobs {
  private readonly runner: string;
  private readonly stampedRunner?: string;
  private readonly configuredPresets: Preset[];
  private readonly projects = new Map<string, ProjectSettings>();
  private readonly queue: GeminiJobQueue<GuestRequest, GuestOutput>;
  private readonly recordReadiness?: (reason: ReadinessEvent) => void;
  private probe?: { result: ProbeResult; checkedAt: string; expiresAt: number };
  private probeController?: AbortController;
  private probeInFlight?: Promise<Readiness>;
  private retry?: NodeJS.Timeout;
  private closing?: Promise<void>;
  private readonly shutdown = new AbortController();
  private readonly guestEvents = new EventEmitter();
  private activeGuest?: Promise<GeminiJobCompletion & GuestOutput>;

  constructor(private readonly config: WorkspaceConfig, options: {
    settingsPath: string;
    recordError?: (reason: JobError, jobId?: string) => void;
    recordReadiness?: (reason: ReadinessEvent) => void;
  }) {
    const filename = geminiPrivatePath(options.settingsPath, config.allowedRoots, unavailable);
    const settings = parseGeminiExecutionSettings(config, JSON.parse(readGeminiPrivateFile(filename, MAX_SETTINGS_BYTES, unavailable)));
    this.configuredPresets = settings.presets;
    for (const project of settings.projects ?? []) {
      this.projects.set(project.workspaceRoot, project);
    }
    let runnerPresent = true;
    try {
      this.runner = geminiPrivatePath(settings.runner, config.allowedRoots, unavailable);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      this.runner = missingRunnerPath(settings.runner, config.allowedRoots);
      runnerPresent = false;
    }
    if (runnerPresent) {
      try {
        this.stampedRunner = runnerStamp(this.runner);
      } catch { /* The queue remains readable; an untrusted runner cannot be started. */ }
    }
    this.recordReadiness = options.recordReadiness;
    this.queue = new GeminiJobQueue<GuestRequest, GuestOutput>(config, {
      name: "Gemini VM",
      statePath: path.join(path.dirname(filename), "gemini-jobs"),
      maxQueueWaitMs: 2 * GEMINI_VM_TIMEOUTS.command.maxMs,
      runnerTimeoutMs: ({ timeoutMs }) => timeoutMs,
      ready: () => this.canStart(),
      validateNew: (request) => this.assertSupported(request),
      fingerprintInput: ({ version, timeoutMs, action, reviewDiff }) => {
        const replayAction = { ...action };
        if (replayAction.nodeOverlay) {
          delete replayAction.nodeOverlay;
          delete replayAction.workspaceId;
        }
        return { version, timeoutMs, action: replayAction, ...(reviewDiff && { reviewDiff }) };
      },
      outputSchema: guestOutputSchema,
      recordError: options.recordError,
      selection: ({ action }, paths) => action.type === "preset" && action.kind === "ruff"
        ? { paths: action.paths, includeRuffConfig: true }
        : paths && { paths },
      run: (request, jobDir, signal) => this.runInVmSlot(jobDir, request, signal)
    });
    this.reportReadiness("starting");
    void this.refreshReady();
  }

  ready(): boolean {
    return this.readiness().status === "ready";
  }

  readiness(): Readiness {
    const checkedAt = this.probe?.checkedAt;
    if (this.closing) return { status: "unavailable", checkedAt, reason: "shutdown" };
    if (this.queue.isClosed()) return { status: "unavailable", checkedAt, reason: "state_unavailable" };
    if (!this.probe) return { status: "starting" };
    const { result, expiresAt } = this.probe;
    if (!result.ready) return { status: "unavailable", checkedAt, reason: result.reason };
    return performance.now() < expiresAt ? { status: "ready", checkedAt }
      : { status: "unavailable", checkedAt, reason: "check_pending" };
  }

  refreshReady(): Promise<Readiness> {
    if (this.closing) return Promise.resolve(this.readiness());
    if (this.probeInFlight) return this.probeInFlight;
    if (this.queue.isClosed()) {
      this.scheduleProbe(CHECK_RETRY_MS);
      return Promise.resolve(this.readiness());
    }
    clearTimeout(this.retry);
    const controller = new AbortController();
    this.probeController = controller;
    const check = this.checkRunner(controller.signal).then((result) => {
      if (!this.closing) {
        this.finishProbe(result);
        this.scheduleProbe(result.ready && !this.queue.isClosed() ? CHECK_TTL_MS - CHECK_TIMEOUT_MS : CHECK_RETRY_MS);
      }
      return this.readiness();
    }).finally(() => {
      this.probeController = undefined;
      this.probeInFlight = undefined;
    });
    this.probeInFlight = check;
    return check;
  }

  private runnerMatches(): boolean {
    try {
      return this.stampedRunner !== undefined && runnerStamp(this.runner) === this.stampedRunner;
    } catch {
      return false;
    }
  }

  private canStart(): boolean {
    if (!this.ready()) return false;
    if (this.runnerMatches()) return true;
    this.finishProbe({ ready: false, reason: "runner_changed" });
    if (!this.probeInFlight) this.scheduleProbe(CHECK_RETRY_MS);
    return false;
  }

  private scheduleProbe(delayMs: number): void {
    clearTimeout(this.retry);
    this.retry = setTimeout(() => { void this.refreshReady(); }, delayMs);
    this.retry.unref();
  }

  private finishProbe(result: ProbeResult): void {
    const previous = this.probe?.result;
    this.probe = { result, checkedAt: new Date().toISOString(), expiresAt: performance.now() + CHECK_TTL_MS };
    if (result.ready !== previous?.ready || (!result.ready && previous?.ready === false && result.reason !== previous.reason)) {
      this.reportReadiness(result.ready ? "ready" : result.reason);
    }
  }

  private reportReadiness(reason: ReadinessEvent): void {
    try { this.recordReadiness?.(reason); } catch { /* Diagnostics do not affect runner readiness. */ }
  }

  private async checkRunner(signal: AbortSignal): Promise<ProbeResult> {
    if (!this.runnerMatches()) return { ready: false, reason: "runner_changed" };
    return new Promise<ProbeResult>((resolve) => {
      const child = spawn(this.runner, ["--check"], {
        cwd: this.queue.directory,
        env: this.runnerEnv(),
        detached: true,
        stdio: ["ignore", "pipe", "ignore"]
      });
      const output: Buffer[] = [];
      let totalBytes = 0;
      let failure: ProbeFailure | undefined;
      let forceSettlement: NodeJS.Timeout | undefined;
      let settled = false;
      const settle = (result: ProbeResult) => {
        if (settled) return;
        settled = true;
        clearTimeout(timeout);
        clearTimeout(forceSettlement);
        signal.removeEventListener("abort", abort);
        resolve(result);
      };
      const stop = (reason: ProbeFailure) => {
        if (settled || failure) return;
        failure = reason;
        try {
          terminateProcessTree(child, "SIGKILL");
        } catch { /* Still close the pipes and settle if the OS cannot signal the group. */ }
        child.stdout.destroy();
        forceSettlement = setTimeout(() => settle({ ready: false, reason }), CHECK_EXIT_GRACE_MS);
      };
      const abort = () => stop("shutdown");
      const timeout = setTimeout(() => stop("timeout"), CHECK_TIMEOUT_MS);
      signal.addEventListener("abort", abort, { once: true });
      if (signal.aborted) abort();
      child.stdout.on("data", (chunk: Buffer) => {
        if (failure) return;
        totalBytes += chunk.length;
        if (totalBytes > MAX_CHECK_OUTPUT_BYTES) stop("output_limit");
        else output.push(chunk);
      });
      child.on("error", () => stop("probe_failed"));
      child.once("close", (code) => {
        if (settled) return;
        if (failure) return settle({ ready: false, reason: failure });
        if (code !== 0) return settle({ ready: false, reason: "probe_failed" });
        if (!this.runnerMatches()) return settle({ ready: false, reason: "runner_changed" });
        try {
          const { pytestOverlayVersion, boundedOutputVersion, nodeOverlayVersion, resourceVersion, reviewDiffVersion } =
            runnerReadySchema.parse(JSON.parse(Buffer.concat(output).toString("utf8")));
          settle({ ready: true, pytestOverlayVersion, boundedOutputVersion, nodeOverlayVersion, resourceVersion, reviewDiffVersion });
        } catch {
          settle({ ready: false, reason: "invalid_response" });
        }
      });
    }).catch(() => ({ ready: false, reason: "probe_failed" }));
  }

  listPresets(workspace: Workspace): PresetInfo[] {
    this.queue.assertWorkspace(workspace);
    const readiness = this.readiness();
    if (readiness.status !== "ready") throw unavailable();
    return this.presetAvailability(workspace, readiness).presets;
  }

  workspaceValidation(workspace: Workspace): { enabled: boolean; available: boolean; presets: PresetInfo[]; reason?: string } {
    try {
      this.queue.assertWorkspace(workspace);
    } catch {
      return { enabled: false, available: false, presets: [], reason: "workspace_unavailable" };
    }
    return this.presetAvailability(workspace, this.readiness());
  }

  private presetAvailability(workspace: Workspace, readiness: Readiness) {
    const configured = this.configuredPresets.filter((entry) => entry.workspaceRoot === workspace.root);
    if (!configured.length) return { enabled: false, available: false, presets: [], reason: "no_presets" };
    if (readiness.status !== "ready") {
      return { enabled: true, available: false, presets: [], reason: readiness.reason ?? readiness.status };
    }
    const project = this.projects.get(workspace.root);
    const presets = configured.filter((entry) =>
      this.supportsOverlay(entry.pytestOverlay) &&
      (!entry.kind.startsWith("npm-") || (project?.nodeOverlay && this.capabilities()?.nodeOverlayVersion)) &&
      (!project?.resources || this.capabilities()?.resourceVersion)).map(({ id, kind }) => ({ id, kind }));
    return presets.length ? { enabled: true, available: true, presets }
      : { enabled: true, available: false, presets, reason: "unsupported_overlay" };
  }

  submit(workspace: Workspace, input: JobInput, options: { allowGuestCommand: boolean }) {
    this.queue.assertWorkspace(workspace);
    const action = this.action(workspace, input, options.allowGuestCommand);
    const budget = GEMINI_VM_TIMEOUTS[action.type];
    const timeoutMs = input.timeoutMs ?? budget.defaultMs;
    if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1000 || timeoutMs > budget.maxMs) {
      throw new WorkspaceError(`Timeout must be between 1000 and ${budget.maxMs} milliseconds.`);
    }
    const resources = this.projects.get(workspace.root)?.resources;
    const request: GuestRequest = {
      version: 1, timeoutMs, action,
      ...(resources ? { resources } : {}),
      ...("command" in input && input.reviewDiff === true ? { reviewDiff: true } : {})
    };
    if (input.snapshotPaths !== undefined && action.type === "preset" && action.kind !== "source-check") {
      throw new WorkspaceError("Only a source-check preset accepts snapshot_paths.");
    }
    const snapshotPaths = input.snapshotPaths === undefined ? undefined : validateGeminiSnapshotPaths(input.snapshotPaths);
    return this.queue.submit(workspace, input.operationId, request, {}, snapshotPaths);
  }

  async validateCandidate(workspace: Workspace, preset: string, sealedJobDir: string, signal: AbortSignal, changedPaths: string[]) {
    this.queue.assertWorkspace(workspace);
    const requestPath = path.join(sealedJobDir, "request.json");
    if (geminiPrivatePath(requestPath, this.config.allowedRoots, unavailable) !== requestPath ||
        (typeof process.getuid === "function" && (fs.statSync(sealedJobDir).mode & 0o077) !== 0)) throw unavailable();
    const action = this.action(workspace, { preset }, false);
    const resources = this.projects.get(workspace.root)?.resources;
    const result = await this.runInVmSlot(sealedJobDir, {
      version: 1, timeoutMs: GEMINI_VM_TIMEOUTS.preset.defaultMs, action, ...(resources && { resources })
    }, signal, changedPaths);
    signal.throwIfAborted();
    const status = result.status === "succeeded" ? "passed" as const : "failed" as const;
    const output = [result.message, result.stdout, result.stderr].filter(Boolean).join("\n");
    return { status, preset, exit_code: result.exit_code ?? null, output: fitRunLog(output, 4096).text };
  }

  get(workspace: Workspace, jobId: string) {
    return this.queue.get(workspace, jobId);
  }

  wait(workspace: Workspace, jobId: string, waitMs: number, signal?: AbortSignal) {
    return this.queue.wait(workspace, jobId, waitMs, signal);
  }

  get waitLimit(): number {
    return this.queue.waitLimit;
  }

  activity(): { queued: number; running: number } {
    return this.queue.activity();
  }

  cancel(workspace: Workspace, jobId: string) {
    return this.queue.cancel(workspace, jobId);
  }

  close(): Promise<void> {
    if (this.closing) return this.closing;
    clearTimeout(this.retry);
    this.shutdown.abort();
    this.probeController?.abort();
    this.closing = Promise.all([this.queue.close(), this.probeInFlight, this.activeGuest?.catch(() => {})]).then(() => undefined);
    this.reportReadiness("shutdown");
    return this.closing;
  }

  private capabilities(): RunnerCapabilities | undefined {
    const result = this.probe?.result;
    return result?.ready === true ? result : undefined;
  }

  private supportsOverlay(overlay: Preset["pytestOverlay"]): boolean {
    return !overlay || (this.capabilities()?.pytestOverlayVersion ?? 0) >= (overlay.version ?? 1);
  }

  private assertSupported({ action, resources, reviewDiff }: GuestRequest): void {
    const capabilities = this.capabilities();
    if (action.type === "preset" && !this.supportsOverlay(action.pytestOverlay)) {
      throw new WorkspaceError("The installed Gemini VM runner does not support this pytest overlay.");
    }
    if ((action.nodeOverlay && !capabilities?.nodeOverlayVersion) ||
        (action.type === "preset" && action.kind.startsWith("npm-") && !action.nodeOverlay)) {
      throw new WorkspaceError("This project requires a commissioned Gemini VM Node overlay.");
    }
    if (resources && !capabilities?.resourceVersion) {
      throw new WorkspaceError("The installed Gemini VM runner does not support project resource settings.");
    }
    if (reviewDiff && !capabilities?.reviewDiffVersion) {
      throw new WorkspaceError("The installed Gemini VM runner does not support review-only diffs.");
    }
  }

  private action(workspace: Workspace, input: ActionInput, allowGuestCommand: boolean): GuestAction {
    const nodeOverlay = this.projects.get(workspace.root)?.nodeOverlay;
    const nodeSelection = nodeOverlay ? { workspaceId: workspace.id, nodeOverlay } : {};
    if ("command" in input) {
      if (!allowGuestCommand) throw new WorkspaceError("Guest commands require Gemini full mode.");
      if (typeof input.command !== "string" || !input.command.trim() || input.command.includes("\0") ||
          Buffer.byteLength(input.command, "utf8") > 8192) {
        throw new WorkspaceError("The guest command must be 1–8192 bytes and contain no NUL characters.");
      }
      return { type: "command", command: input.command, ...nodeSelection };
    }
    const preset = this.configuredPresets.find((entry) => entry.workspaceRoot === workspace.root && entry.id === input.preset);
    if (!preset) throw new WorkspaceError("This Gemini VM preset is not registered for the workspace.");
    return {
      type: "preset", preset: preset.id, kind: preset.kind, paths: preset.paths,
      ...(preset.kind.startsWith("npm-") ? nodeSelection : {}),
      ...(preset.pytestOverlay ? { workspaceId: workspace.id, pytestOverlay: preset.pytestOverlay } : {})
    };
  }

  private runnerEnv(): NodeJS.ProcessEnv {
    return { PATH: "/usr/bin:/bin", HOME: this.queue.directory, TMPDIR: this.queue.directory, LANG: "C" };
  }

  private async runInVmSlot(jobDir: string, request: GuestRequest, callerSignal: AbortSignal, changedPaths?: string[]) {
    const signal = AbortSignal.any([callerSignal, this.shutdown.signal]);
    while (this.activeGuest) await once(this.guestEvents, "idle", { signal });
    signal.throwIfAborted();
    const run = async () => {
      signal.throwIfAborted();
      if (!this.canStart()) throw unavailable();
      this.assertSupported(request);
      let wire = request;
      if (request.action.type === "preset" && request.action.kind === "source-check") {
        if (changedPaths && !changedPaths.length) throw new WorkspaceError("Candidate source validation requires changed files.");
        const script = await fsp.readFile(new URL("../../scripts/guest-source-check.py", import.meta.url), "utf8");
        const args = (changedPaths ?? []).map(name => createHash("sha256").update(name).digest("hex")).join(" ");
        const command = `exec /python/bin/python3 -I -B - ${args} <<'${VM_PROTOCOL_MARKERS.SOURCE_CHECK_HEREDOC}'\n${script}\n${VM_PROTOCOL_MARKERS.SOURCE_CHECK_HEREDOC}`;
        wire = { ...request, action: { type: "command", command } };
      }
      await fsp.writeFile(path.join(jobDir, "request.json"), JSON.stringify(wire), { flag: "wx", mode: 0o600 });
      return this.runGuest(jobDir, request, signal);
    };
    this.activeGuest = run();
    try {
      return await this.activeGuest;
    } finally {
      this.activeGuest = undefined;
      this.guestEvents.emit("idle");
    }
  }

  private runGuest(jobDir: string, request: GuestRequest, signal: AbortSignal): Promise<GeminiJobCompletion & GuestOutput> {
    const limit = Math.min(this.config.maxOutputBytes, MAX_RUN_OUTPUT_BYTES);
    const bounded = this.capabilities()?.boundedOutputVersion === 1;
    const stderrLimit = Math.min(4 * 1024, Math.floor(limit / 8));
    const stdoutLimit = limit - stderrLimit;
    return new Promise((resolve) => {
      const child = spawn(this.runner, ["--run", jobDir], {
        cwd: jobDir,
        env: {
          ...this.runnerEnv(),
          ...(bounded ? {
            [VM_PROTOCOL_MARKERS.CONTROL_ENV]: "1",
            [VM_PROTOCOL_MARKERS.LOG_BYTES_ENV]: String(stdoutLimit)
          } : {})
        },
        shell: false,
        stdio: ["pipe", "pipe", "pipe", bounded ? "pipe" : "ignore"],
        detached: true
      });
      const stdout: Buffer[] = [];
      const stderr: Buffer[] = [];
      const boundedStdout = bounded ? new BoundedLog(stdoutLimit) : undefined;
      const boundedStderr = bounded ? new BoundedLog(stderrLimit) : undefined;
      const control: Buffer[] = [];
      let controlBytes = 0;
      let captured = 0;
      let stop: GeminiJobCompletion["status"] | undefined;
      let message: string | undefined;
      let killTimer: NodeJS.Timeout | undefined;
      const terminate = (status: GeminiJobCompletion["status"], reason?: string) => {
        if (stop) return;
        stop = status;
        message = reason;
        child.stdin?.end();
        terminateProcessTree(child, "SIGTERM");
        killTimer = setTimeout(() => terminateProcessTree(child, "SIGKILL"), 700);
      };
      const collect = (out: Buffer[], data: Buffer) => {
        if (stop) return;
        const take = Math.min(data.length, limit - captured);
        if (take > 0) out.push(data.subarray(0, take));
        captured += take;
        if (take < data.length) terminate("failed", "The guest exceeded the output limit.");
      };
      const cancel = () => terminate("cancelled");
      const deadline = setTimeout(() => terminate("timed_out", "The guest exceeded the execution time limit."), request.timeoutMs);
      signal.addEventListener("abort", cancel, { once: true });
      if (signal.aborted) cancel();
      child.stdin?.on("error", () => undefined);
      child.stdout?.on("data", (data: Buffer) => {
        if (boundedStdout) boundedStdout.append(data);
        else collect(stdout, data);
      });
      child.stderr?.on("data", (data: Buffer) => {
        if (boundedStderr) boundedStderr.append(data);
        else collect(stderr, data);
      });
      child.stdio[3]?.on("data", (data: Buffer) => {
        controlBytes += data.length;
        if (controlBytes <= MAX_CONTROL_BYTES) control.push(data);
      });
      child.on("error", () => terminate("failed", "Could not launch the Gemini VM runner."));
      child.once("close", async (code) => {
        clearTimeout(deadline);
        if (killTimer) clearTimeout(killTimer);
        if (stop) terminateProcessTree(child, "SIGKILL");
        signal.removeEventListener("abort", cancel);
        const replacements = [[jobDir, "[job]"], [this.queue.directory, "[job-state]"], [path.dirname(this.runner), "[runner]"]] as const;
        const clean = (data: string) => cleanGeminiJobOutput(this.config, data, replacements);
        const hostStderr = boundedStderr?.text() ?? Buffer.concat(stderr).toString("utf8");
        const runnerDeadline = code === 124 && hostStderr === RUNTIME_DEADLINE_MARKER;
        let meta: z.infer<typeof controlSchema> | undefined;
        if (bounded && controlBytes > 0 && controlBytes <= MAX_CONTROL_BYTES) {
          try { meta = controlSchema.parse(JSON.parse(Buffer.concat(control).toString("utf8"))); } catch { /* Invalid private runner control frame. */ }
        }
        const invalidControl = bounded && !meta && (code === 0 || controlBytes > 0);
        const review = request.reviewDiff && !stop ? await verifiedReview(meta?.review_diff, jobDir, clean) : undefined;
        const stdoutText = clean(boundedStdout?.text() ?? Buffer.concat(stdout).toString("utf8"));
        const stderrText = runnerDeadline ? "" : clean(hostStderr);
        const shownStdout = bounded ? fitRunLog(stdoutText, stdoutLimit) : { text: stdoutText, truncated: false };
        const shownStderr = bounded ? fitRunLog(stderrText, stderrLimit) : { text: stderrText, truncated: false };
        resolve({
          status: stop ?? (runnerDeadline ? "timed_out" : code === 0 && !invalidControl ? "succeeded" : "failed"),
          exit_code: code,
          stdout: shownStdout.text,
          stderr: shownStderr.text,
          message: message ?? (runnerDeadline ? "The guest exceeded the execution time limit."
            : invalidControl ? "The Gemini VM runner returned invalid control metadata." : undefined),
          ...(meta?.output_truncated || boundedStdout?.truncated || boundedStderr?.truncated ||
              shownStdout.truncated || shownStderr.truncated ? { output_truncated: true as const } : {}),
          ...(meta?.timings ? { vm_timings: meta.timings } : {}),
          ...(review ? { review_diff: review } : {})
        });
      });
    });
  }
}
