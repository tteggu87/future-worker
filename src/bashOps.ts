import { execFile, spawn, spawnSync, type ChildProcess } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import {
  decodeBashOutput,
  geminiBashInvocation,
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
  isExpandedGeminiBash,
  workspaceAllowsFullGeminiBash
} from "./bashPolicy.js";
import type { BashRuntime, WorkspaceConfig } from "./config.js";
import type { Workspace } from "./guard.js";
import { WorkspaceError, PathGuard } from "./guard.js";
import { redactSensitiveText } from "./redact.js";

export {
  GEMINI_SAFE_BASH_COMMAND_NAMES,
  isExpandedGeminiBash,
  isMacSharedWorkspaceBash,
  isWritableGeminiBashWorkspace,
  workspaceAllowsFullGeminiBash
} from "./bashPolicy.js";
export {
  bashRuntimeStatus,
  decodeBashOutput,
  makeExpandedWindowsBashEnv,
  makeRestrictedBashEnv,
  resolveBashInvocation,
  resolveExpandedWindowsBash,
  resolveUsableHomeDir,
  type BashEncodingCandidate,
  type BashEncodingDetector,
  type BashInvocation,
  type BashRuntimeStatus
} from "./bashEnv.js";

const WINDOWS_BASH_CLEANUP_MS = 2_500;

export interface BashResult {
  command: string;
  cwd: string;
  exitCode: number | null;
  signal: NodeJS.Signals | null;
  durationMs: number;
  stdout: string;
  stderr: string;
  truncated: boolean;
  terminationReason?: "timeout" | "output_limit" | "aborted";
  processCleanupUnconfirmed?: true;
  bashRuntime: BashRuntime;
  bashExecutable: string;
  bashSessionId?: string;
}

function trimOutput(value: string, maxBytes: number): { value: string; truncated: boolean } {
  const buffer = Buffer.from(value, "utf8");
  if (buffer.byteLength <= maxBytes) return { value, truncated: false };
  const sliced = buffer.subarray(0, maxBytes).toString("utf8");
  return { value: `${sliced}\n...[output truncated to ${maxBytes} bytes]`, truncated: true };
}

function windowsTaskkillExecutable(): string {
  const systemRoot = process.env.SystemRoot ?? process.env.WINDIR;
  return path.win32.join(systemRoot && /^[a-z]:[\\/]/i.test(systemRoot) ? systemRoot : "C:\\Windows", "System32", "taskkill.exe");
}

export async function terminateExpandedWindowsProcessTree(child: ChildProcess): Promise<boolean> {
  if (!child.pid) return false;
  if (child.exitCode !== null || child.signalCode !== null) return false;
  return new Promise(resolve => {
    execFile(windowsTaskkillExecutable(), ["/pid", String(child.pid), "/t", "/f"], {
      timeout: WINDOWS_BASH_CLEANUP_MS,
      maxBuffer: 64 * 1024,
      windowsHide: true
    }, error => {
      if (error && child.exitCode === null && child.signalCode === null) {
        child.kill("SIGTERM");
      }
      resolve(!error);
    });
  });
}

export function terminateProcessTree(child: ChildProcess, signal: NodeJS.Signals): boolean {
  if (!child.pid) return true;
  if (process.platform === "win32") {
    // Windows does not provide Unix-style cooperative signals to process trees.
    // Force the full tree while the parent PID still identifies its descendants;
    // otherwise the shell can exit first and orphan an output-heavy grandchild.
    if (child.exitCode !== null || child.signalCode !== null) return false;
    const args = ["/pid", String(child.pid), "/t", "/f"];
    const result = spawnSync(windowsTaskkillExecutable(), args, { stdio: "ignore", windowsHide: true, timeout: 5_000 });
    if (result.status === 0) return true;
    child.kill(signal);
    return false;
  }
  try {
    process.kill(-child.pid, signal);
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ESRCH") return true;
    child.kill(signal);
    return false;
  }
}

interface BashBatchDirectory { path: string; dev: bigint; ino: bigint }

function resolveBashBatchDirectory(guard: PathGuard, workspace: Workspace, cwd?: string): BashBatchDirectory {
  const candidate = guard.resolve(workspace, cwd ?? ".").absPath;
  const canonical = fs.realpathSync.native(candidate);
  const checked = guard.resolve(workspace, canonical).absPath;
  const stat = fs.lstatSync(checked, { bigint: true, throwIfNoEntry: false });
  if (!stat?.isDirectory()) {
    throw new WorkspaceError("Bash cwd must be an existing workspace directory.");
  }
  return { path: checked, dev: stat.dev, ino: stat.ino };
}

export function validateBashBatch(
  config: WorkspaceConfig, guard: PathGuard, workspace: Workspace, commands: readonly string[], cwd?: string
): BashBatchDirectory {
  assertExpandedBashWorkspace(config, workspace);
  const directory = resolveBashBatchDirectory(guard, workspace, cwd);
  for (const command of commands) assertSafeCommand(config, command);
  return directory;
}

interface BashBatchBudget { deadline: number; remainingOutputBytes: number; directory: BashBatchDirectory }

const MAC_BASH_BATCH_PRELUDE = `
if ! actual_cwd=$(/usr/bin/stat -f '%d:%i' .) || [[ $actual_cwd != "$1" ]]; then
  printf '%s\\n' 'Bash batch cwd changed before execution.' >&2
  exit 125
fi
exec /bin/bash --noprofile --norc -c "$2"
`;

export async function runBash(
  config: WorkspaceConfig,
  guard: PathGuard,
  workspace: Workspace,
  command: string,
  options: { cwd?: string; timeoutMs?: number; sessionId?: string; signal?: AbortSignal; batch?: BashBatchBudget } = {}
): Promise<BashResult> {
  if (!command?.trim()) throw new WorkspaceError("command is required.");
  if (!options.batch && workspaceAllowsFullGeminiBash(config, workspace)) {
    config = { ...config, bashMode: "full", geminiBashScope: "full" };
  }
  const expanded = isExpandedGeminiBash(config);
  const request = expanded ? options.signal : undefined;
  if (request?.aborted) throw new WorkspaceError("Bash request was cancelled before execution.");
  const bashSessionId = assertBashSession(config, options.sessionId);
  if (expanded) assertExpandedBashWorkspace(config, workspace);
  const diagnostic = config.geminiProfile && !expanded ? geminiBashInvocation(config, workspace, command) : undefined;
  if (!diagnostic) assertSafeCommand(config, command);
  const cwd = options.batch?.directory.path ?? guard.resolve(workspace, options.cwd ?? ".").absPath;
  const relativeCwd = path.relative(workspace.root, cwd) || ".";
  const expandedWindows = expanded && process.platform === "win32";
  const timeoutMs = Math.max(1_000, Math.min(options.timeoutMs ?? 30_000, config.maxBashTimeoutMs));
  const start = performance.now();
  let invocation: BashInvocation;
  let env: NodeJS.ProcessEnv;
  if (expandedWindows) {
    if (config.bashRuntime === "wsl") throw new WorkspaceError("Gemini Bash requires native Bash.");
    const preparationDeadline = AbortSignal.timeout(Math.min(timeoutMs, WINDOWS_BASH_PREPARE_MS));
    const preparationSignal = request ? AbortSignal.any([request, preparationDeadline]) : preparationDeadline;
    try {
      invocation = await resolveExpandedWindowsBash(config, preparationSignal);
      env = await makeExpandedWindowsBashEnv(preparationSignal);
      if (config.skillsDir) env = { ...env, FW_SKILLS_DIR: config.skillsDir };
    } catch (error) {
      if (request?.aborted) throw new WorkspaceError("Bash request was cancelled before execution.");
      if (preparationDeadline.aborted) throw new WorkspaceError("Native Bash preparation timed out.");
      throw error;
    }
  } else {
    invocation = diagnostic ?? resolveBashInvocation(config);
    env = diagnostic
      ? { PATH: "/usr/bin:/bin", LANG: process.platform === "darwin" ? "en_US.UTF-8" : "C.UTF-8" }
      : makeRestrictedBashEnv(config);
  }
  if (expanded && invocation.runtime !== "native-bash") throw new WorkspaceError("Gemini Bash requires native Bash.");
  let args = expanded ? ["--noprofile", "--norc", "-c", command] : invocation.args(command);
  if (options.batch) {
    const { directory } = options.batch;
    const current = resolveBashBatchDirectory(guard, workspace, options.cwd);
    if (current.path !== directory.path || current.dev !== directory.dev || current.ino !== directory.ino) {
      throw new WorkspaceError("Bash batch cwd changed after validation.");
    }
    // On macOS, also verify the directory the child actually entered before any project code runs.
    if (process.platform === "darwin") {
      args = ["--noprofile", "--norc", "-c", MAC_BASH_BATCH_PRELUDE, "future-worker-bash-batch", `${directory.dev}:${directory.ino}`, command];
    }
  }
  if (request?.aborted) throw new WorkspaceError("Bash request was cancelled before execution.");
  const remainingMs = options.batch ? options.batch.deadline - performance.now()
    : expandedWindows ? timeoutMs - (performance.now() - start) : timeoutMs;
  if (remainingMs <= 0) throw new WorkspaceError("Bash request timed out before execution.");
  const outputLimit = options.batch?.remainingOutputBytes ?? config.maxOutputBytes;
  if (outputLimit <= 0) throw new WorkspaceError("Bash request exceeded its output limit.");

  return new Promise((resolve, reject) => {
    const child = spawn(invocation.executable, args, {
      cwd,
      env,
      stdio: ["ignore", "pipe", "pipe"],
      detached: process.platform !== "win32",
      windowsHide: true
    });

    const stdoutChunks: Buffer[] = [];
    const stderrChunks: Buffer[] = [];
    let killedByTimeout = false;
    let killedByOutputLimit = false;
    let settled = false;
    let terminationReason: BashResult["terminationReason"];
    let processCleanupUnconfirmed = false;
    let cleanupPending = false;
    let closed: { exitCode: number | null; signal: NodeJS.Signals | null } | undefined;
    let drainTimedOut = false;
    let killTimer: NodeJS.Timeout | undefined;
    let drainTimer: NodeJS.Timeout | undefined;
    let observedOutputBytes = 0;
    const retainedOutputBytes = outputLimit + 1;

    const terminate = (signal: NodeJS.Signals) => {
      if (settled) return;
      if (!terminateProcessTree(child, signal)) processCleanupUnconfirmed = true;
    };
    const terminateWithEscalation = (reason: NonNullable<BashResult["terminationReason"]>) => {
      if (terminationReason || settled) return;
      terminationReason = reason;
      if (expanded) {
        // A surviving descendant can keep the shell's pipes open after the shell exits.
        // Close our ends after a bounded grace period without claiming the tree is gone.
        drainTimer = setTimeout(() => {
          if (settled) return;
          drainTimedOut = true;
          processCleanupUnconfirmed = true;
          child.stdout.destroy();
          child.stderr.destroy();
          child.unref();
          finish(child.exitCode, child.signalCode);
        }, 3_000);
      }
      if (expandedWindows) {
        cleanupPending = true;
        void terminateExpandedWindowsProcessTree(child).catch(() => false).then(confirmed => {
          cleanupPending = false;
          processCleanupUnconfirmed ||= !confirmed;
          if (closed) finish(closed.exitCode, closed.signal);
        });
        return;
      }
      terminate("SIGTERM");
      if (process.platform === "win32") return;
      killTimer = setTimeout(() => {
        killTimer = undefined;
        terminate("SIGKILL");
      }, 1_500);
      killTimer.unref();
    };
    let retainedBytes = 0;
    const appendBounded = (chunks: Buffer[], chunk: Buffer) => {
      observedOutputBytes += chunk.byteLength;
      if (options.batch) options.batch.remainingOutputBytes = Math.max(0, options.batch.remainingOutputBytes - chunk.byteLength);
      const remaining = retainedOutputBytes - retainedBytes;
      if (remaining <= 0) return;
      const retained = chunk.subarray(0, remaining);
      chunks.push(retained);
      retainedBytes += retained.byteLength;
    };

    const timer = setTimeout(() => {
      killedByTimeout = true;
      terminateWithEscalation("timeout");
    }, options.batch ? Math.max(0, options.batch.deadline - performance.now()) : remainingMs);
    timer.unref();
    const abort = () => terminateWithEscalation("aborted");
    request?.addEventListener("abort", abort, { once: true });
    if (request?.aborted) abort();
    const cleanup = () => {
      clearTimeout(timer);
      if (killTimer) clearTimeout(killTimer);
      if (drainTimer) clearTimeout(drainTimer);
      request?.removeEventListener("abort", abort);
    };

    child.stdout.on("data", (chunk) => {
      appendBounded(stdoutChunks, Buffer.from(chunk));
      if (observedOutputBytes > outputLimit) {
        killedByOutputLimit = true;
        terminateWithEscalation("output_limit");
      }
    });
    child.stderr.on("data", (chunk) => {
      appendBounded(stderrChunks, Buffer.from(chunk));
      if (observedOutputBytes > outputLimit) {
        killedByOutputLimit = true;
        terminateWithEscalation("output_limit");
      }
    });
    child.on("error", (error) => {
      if (settled) return;
      if (expanded && terminationReason) {
        processCleanupUnconfirmed = true;
        return;
      }
      settled = true;
      cleanup();
      reject(error);
    });
    function finish(exitCode: number | null, signal: NodeJS.Signals | null): void {
      if (settled) return;
      if (expanded && killTimer) terminate("SIGKILL");
      settled = true;
      cleanup();
      const allowTrailingIncompleteUtf8 = Boolean(terminationReason);
      const stdout = diagnostic && command === "pwd" && exitCode === 0
        ? `${relativeCwd}\n`
        : decodeBashOutput(Buffer.concat(stdoutChunks), process.platform, allowTrailingIncompleteUtf8);
      let stderr = decodeBashOutput(Buffer.concat(stderrChunks), process.platform, allowTrailingIncompleteUtf8);
      if (expanded ? terminationReason === "timeout" : killedByTimeout) {
        stderr += `\nCommand timed out after ${options.batch ? Math.ceil(remainingMs) : timeoutMs} ms.`;
      }
      const out = trimOutput(redactSensitiveText(stdout), config.maxOutputBytes);
      const err = trimOutput(redactSensitiveText(stderr), config.maxOutputBytes);
      resolve({
        command,
        cwd: relativeCwd,
        exitCode: expanded && terminationReason ? null : exitCode,
        signal,
        durationMs: Math.round(performance.now() - start),
        stdout: out.value,
        stderr: err.value,
        truncated: out.truncated || err.truncated || expanded && (killedByOutputLimit || drainTimedOut),
        ...(expanded && terminationReason ? { terminationReason } : {}),
        ...(expanded && processCleanupUnconfirmed ? { processCleanupUnconfirmed: true } : {}),
        bashRuntime: invocation.runtime,
        bashExecutable: invocation.executable,
        ...(bashSessionId ? { bashSessionId } : {})
      });
    }
    child.on("close", (exitCode, signal) => {
      if (cleanupPending) closed = { exitCode, signal };
      else finish(exitCode, signal);
    });
  });
}
