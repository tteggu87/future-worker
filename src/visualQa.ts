import { createHash } from "node:crypto";
import fs from "node:fs";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { z } from "zod";
import { runBash } from "./bashOps.js";
import { DEFAULT_BLOCKED_GLOBS, MAX_BASH_TIMEOUT_MS, type WorkspaceConfig } from "./config.js";
import { fileDigest, readFileImage } from "./fileImages.js";
import { PathGuard, WorkspaceError, isSubpath, sharedGeminiBlockedGlobs, workspaceIdForRoot, type Workspace } from "./guard.js";
import { identifyImage } from "./imageOps.js";
import { createVisualDrive, type DriveOptions } from "./visualDrive.js";

const identifier = z.string().regex(/^[a-z0-9][a-z0-9_-]{0,63}$/);
const scriptName = z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9:_-]{0,63}$/);
const operationName = z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,127}$/);
const digest = z.string().regex(/^[a-f0-9]{64}$/);
const maximumBytes = 2_000_000;
const artifactPath = /^qa-shots\/[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}\/[a-z0-9][a-z0-9_-]{0,63}\.webp$/;

export const visualQaOptionsSchema = z.strictObject({
  project: identifier,
  preset: identifier,
  build_script: scriptName.optional(),
  capture_script: scriptName,
  drive: z.strictObject({
    remote: z.string().min(3).max(512),
    folder_id: z.string().regex(/^[a-zA-Z0-9_-]{10,200}$/).refine(value => value !== "appDataFolder"),
    config: z.string().min(1).max(4096).refine(value => path.isAbsolute(value), "Use an absolute rclone config path.")
  }) satisfies z.ZodType<DriveOptions>
});

export type VisualQaOptions = z.infer<typeof visualQaOptionsSchema>;

type VisualDrive = ReturnType<typeof createVisualDrive>;
type VisualResult = Awaited<ReturnType<VisualDrive["publish"]>>;
type RunningResult = { status: "running"; operation_id: string };
type RecentResult = { value: VisualResult } | { error: unknown };

function assertOperationId(operationId: string) {
  if (!operationName.safeParse(operationId).success) {
    throw new WorkspaceError("operation_id must be 1–128 letters, numbers, underscores, or hyphens and start with a letter or number.");
  }
}

function waitForResult(
  result: Promise<VisualResult>, operationId: string, waitMs: number, requestSignal: AbortSignal
): Promise<VisualResult | RunningResult> {
  const running = { status: "running", operation_id: operationId } as const;
  if (waitMs === 0) return Promise.resolve(running);
  return new Promise((resolve, reject) => {
    const abort = () => {
      cleanup();
      reject(requestSignal.reason);
    };
    const timer = setTimeout(() => {
      cleanup();
      resolve(running);
    }, waitMs);
    function cleanup() {
      clearTimeout(timer);
      requestSignal.removeEventListener("abort", abort);
    }
    requestSignal.addEventListener("abort", abort, { once: true });
    if (requestSignal.aborted) abort();
    result.then(value => { cleanup(); resolve(value); }, error => { cleanup(); reject(error); });
  });
}

const reportSchema = z.object({
  status: z.enum(["passed", "failed"]),
  shots: z.array(z.object({
    path: z.string().max(150).transform(value => value.replaceAll("\\", "/")).pipe(z.string().regex(artifactPath)),
    bytes: z.number().int().min(1).max(maximumBytes),
    sha256: digest
  })).min(1).max(6)
});

function runIdFor(scope: string, operationId: string): string {
  const hash = createHash("sha256").update(scope).update("\0").update(operationId).digest().subarray(0, 16);
  hash[6] = (hash[6] & 0x0f) | 0x80;
  hash[8] = (hash[8] & 0x3f) | 0x80;
  const hex = hash.toString("hex");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

function captureReport(output: string) {
  const lastLine = output.trimEnd().split(/\r?\n/).at(-1) ?? "";
  let value: unknown;
  try {
    value = JSON.parse(lastLine);
  } catch {
    throw new WorkspaceError("Capture must finish with a JSON report containing WebP paths, sizes, and SHA-256 hashes.");
  }
  const report = reportSchema.safeParse(value);
  if (!report.success) throw new WorkspaceError("Capture report is invalid. Use WebP files under qa-shots/<run>/.");
  const filenames = report.data.shots.map(shot => path.posix.basename(shot.path).toLowerCase());
  if (new Set(filenames).size !== filenames.length || report.data.shots.reduce((size, shot) => size + shot.bytes, 0) > maximumBytes) {
    throw new WorkspaceError("Capture files must have unique names and total at most 2,000,000 bytes.");
  }
  return report.data;
}

export function createVisualQa(
  { config: suppliedConfig, workspace: root }: { config: VisualQaOptions; workspace: string },
  driveOverride?: VisualDrive
) {
  const config = visualQaOptionsSchema.parse(suppliedConfig);
  const identity = fs.statSync(root);
  const workspace: Workspace = { root, id: workspaceIdForRoot(root), openedAt: new Date().toISOString() };
  const contextDir = ".ai-bridge";
  const shellConfig: WorkspaceConfig = {
    defaultRoot: root, allowedRoots: [root],
    blockedGlobs: sharedGeminiBlockedGlobs([...DEFAULT_BLOCKED_GLOBS, "**/.future-worker", "**/.future-worker/**"], contextDir),
    contextDir, exposeAbsolutePaths: false, geminiProfile: true, geminiWritableRoots: [root],
    writeMode: "workspace", bashMode: "full", geminiBashScope: "full", bashRuntime: "native-bash", bashTranscript: "full",
    requireBashSession: false, inheritEnv: false,
    maxBashTimeoutMs: MAX_BASH_TIMEOUT_MS, maxOutputBytes: 64_000, maxReadBytes: 64_000, maxWriteBytes: 1_000_000
  };
  const guard = new PathGuard(shellConfig);
  const { project, preset } = config;
  const drive = driveOverride ?? createVisualDrive(config.drive, root);
  const scope = JSON.stringify({ root, ...config });
  const shutdown = new AbortController();
  let active: { id: string; result: Promise<VisualResult> } | undefined;
  const recent = new Map<string, RecentResult>();

  function remember(operationId: string, outcome: RecentResult) {
    recent.delete(operationId);
    recent.set(operationId, outcome);
    if (recent.size > 16) {
      const oldest = recent.keys().next().value;
      if (oldest !== undefined) recent.delete(oldest);
    }
  }

  function assertWorkspace() {
    const current = fs.statSync(root, { throwIfNoEntry: false });
    if (!current?.isDirectory() || fs.realpathSync.native(root) !== root || current.dev !== identity.dev || current.ino !== identity.ino) {
      throw new WorkspaceError("The approved Visual QA workspace changed. Restart Future Worker with the intended workspace.");
    }
  }

  async function invoke(script: string, signal: AbortSignal) {
    signal.throwIfAborted();
    assertWorkspace();
    const result = await runBash(shellConfig, guard, workspace, `npm run ${script}`, {
      signal, timeoutMs: MAX_BASH_TIMEOUT_MS
    });
    if (result.terminationReason || result.truncated || result.exitCode === null) {
      throw new WorkspaceError("The Visual QA script was interrupted, timed out, or exceeded its output limit.");
    }
    return result;
  }

  async function execute(runId: string, signal: AbortSignal) {
    signal.throwIfAborted();
    assertWorkspace();
    const prior = await drive.completed(project, preset, runId, signal);
    if (prior) return prior;
    if (config.build_script && (await invoke(config.build_script, signal)).exitCode !== 0) {
      throw new WorkspaceError("The approved Visual QA build script failed. Check it in the project terminal.");
    }
    const capture = await invoke(config.capture_script, signal);
    const report = captureReport(capture.stdout);
    if (capture.exitCode !== (report.status === "passed" ? 0 : 1)) {
      throw new WorkspaceError("Capture exit status does not match its report.");
    }

    const temp = fs.realpathSync.native(os.tmpdir());
    if (isSubpath(temp, root)) throw new WorkspaceError("Use a system temporary directory outside the workspace.");
    const stage = await fsp.mkdtemp(path.join(temp, "future-worker-visual-"));
    try {
      const artifacts = [];
      for (const shot of report.shots) {
        signal.throwIfAborted();
        assertWorkspace();
        const { absPath } = guard.resolve(workspace, shot.path);
        if (fs.realpathSync.native(absPath) !== absPath) throw new WorkspaceError("Capture files cannot pass through symlinks.");
        const snapshot = await readFileImage(absPath, shot.bytes, shot.path);
        if (!snapshot || snapshot.data.length !== shot.bytes || fileDigest(snapshot.data) !== shot.sha256 ||
            fs.realpathSync.native(absPath) !== absPath || identifyImage(snapshot.data).mimeType !== "image/webp" ||
            snapshot.data.readUInt32LE(4) + 8 !== snapshot.data.length) {
          throw new WorkspaceError("Capture file does not match its WebP report.");
        }
        const fileName = path.basename(absPath);
        const filename = path.join(stage, fileName);
        await fsp.writeFile(filename, snapshot.data, { flag: "wx", mode: 0o600, signal });
        artifacts.push({ fileName, filename, sha256: shot.sha256 });
      }
      return await drive.publish({ project, preset, runId, artifacts, status: report.status, signal });
    } finally {
      await fsp.rm(stage, { force: true, recursive: true });
    }
  }

  function start(operationId: string, requestSignal?: AbortSignal) {
    const signals = [shutdown.signal, AbortSignal.timeout(90_000)];
    if (requestSignal) signals.push(requestSignal);
    const result = execute(runIdFor(scope, operationId), AbortSignal.any(signals)).finally(() => { active = undefined; });
    active = { id: operationId, result };
    return result;
  }

  return {
    run(operationId: string, requestSignal: AbortSignal) {
      assertOperationId(operationId);
      if (active) throw new WorkspaceError("A Visual QA run is already active. Wait and retry with the same operation_id.");
      return start(operationId, requestSignal);
    },
    async submit(operationId: string, waitMs: number, requestSignal: AbortSignal): Promise<VisualResult | RunningResult> {
      assertOperationId(operationId);
      if (!Number.isInteger(waitMs) || waitMs < 0 || waitMs > 8_000) throw new WorkspaceError("wait_ms must be an integer from 0–8000.");
      requestSignal.throwIfAborted();
      shutdown.signal.throwIfAborted();
      const cached = recent.get(operationId);
      if (cached && "value" in cached) return cached.value;
      if (cached) {
        recent.delete(operationId);
        throw cached.error;
      }
      if (active && active.id !== operationId) throw new WorkspaceError("A Visual QA run is already active. Poll it with the same operation_id.");
      if (active) return waitForResult(active.result, operationId, waitMs, requestSignal);
      const result = start(operationId);
      // Keep completion observable even if the MCP caller has already disconnected.
      void result.then(value => remember(operationId, { value }), error => remember(operationId, { error }));
      return waitForResult(result, operationId, waitMs, requestSignal);
    },
    latest(requestSignal: AbortSignal) {
      assertWorkspace();
      return drive.latest(project, preset, AbortSignal.any([requestSignal, shutdown.signal, AbortSignal.timeout(30_000)]));
    },
    async close() {
      shutdown.abort();
      await active?.result.catch(() => undefined);
    }
  };
}
