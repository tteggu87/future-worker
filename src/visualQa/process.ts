import { execFile, spawn } from "node:child_process";
import { constants, promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { terminateProcessTree } from "../bashOps.js";
import { syncPrivateStateDirectory, writePrivateStateFile } from "../extensions/tasksStore.js";
import { WorkspaceError, isSubpath } from "../guard.js";
import { redactSensitiveText } from "../redact.js";
import { VISUAL_KILL_GRACE_MS, type SupervisorReply } from "./processSupervisor.js";

const MAX_LOG_BYTES = 4_096;
const SHELL = /^(?:sh|bash|dash|ash|zsh|ksh|fish|csh|tcsh|cmd|powershell|pwsh|wsl)(?:\.exe)?$/i;
const WINDOWS_WRAPPER = /\.(?:cmd|bat|ps1|vbs|js|wsf)$/i;
const PID_RECEIPT = /^visual-(?:process|browser)-([1-9][0-9]{0,9})$/;
const BROWSER_LAUNCH = "visual-browser-launch";
const readProcessTable = promisify(execFile);
export const VISUAL_CLEANUP_UNCONFIRMED = "visual_process_cleanup_unconfirmed";

export function visualCleanupError(): WorkspaceError {
  return new WorkspaceError("Could not confirm Visual QA process tree cleanup.", VISUAL_CLEANUP_UNCONFIRMED);
}

function groupExists(pid: number): boolean {
  try {
    process.kill(-pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code !== "ESRCH";
  }
}

export async function recoverVisualProcesses(jobDirectory: string, { removeReceipts = false } = {}): Promise<void> {
  const entries = await fs.readdir(jobDirectory);
  if (entries.includes(BROWSER_LAUNCH) &&
      !entries.some((entry) => entry.startsWith("visual-browser-") && PID_RECEIPT.test(entry))) throw visualCleanupError();
  const receipts = entries.flatMap((filename) => {
    const match = PID_RECEIPT.exec(filename);
    return match ? [{ filename, pid: Number(match[1]) }] : [];
  });
  if (!receipts.length) return;
  if (process.platform === "win32") throw visualCleanupError();
  const deadline = Date.now() + VISUAL_KILL_GRACE_MS + 1_000;
  let active = receipts.map(({ pid }) => pid).filter(groupExists);
  while (active.length && Date.now() < deadline) {
    await delay(50);
    active = active.filter(groupExists);
  }
  if (active.length) {
    const liveGroups = await new Promise<Set<number>>((resolve, reject) => {
      execFile("/bin/ps", ["-A", "-o", "pgid=,stat="], { timeout: 1_000, maxBuffer: 1_048_576 }, (error, output) => {
        if (error) {
          reject(visualCleanupError());
          return;
        }
        const groups = new Set<number>();
        for (const line of output.trim().split("\n")) {
          const match = /^\s*(\d+)\s+(\S+)/.exec(line);
          if (match && !match[2]!.startsWith("Z")) groups.add(Number(match[1]));
        }
        resolve(groups);
      });
    });
    if (active.some((pid) => liveGroups.has(pid))) throw visualCleanupError();
  }
  if (removeReceipts) {
    for (const { filename } of receipts) await fs.rm(path.join(jobDirectory, filename), { force: true });
    syncPrivateStateDirectory(jobDirectory);
  }
}

export function beginVisualBrowserReceipt(jobDirectory: string) {
  const intent = path.join(jobDirectory, BROWSER_LAUNCH);
  let receipt: string | undefined;
  writePrivateStateFile(intent, Buffer.from("1\n"));
  return {
    register: async (pid: number | undefined) => {
      if (!pid) throw visualCleanupError();
      receipt = path.join(jobDirectory, `visual-browser-${pid}`);
      writePrivateStateFile(receipt, Buffer.from("1\n"));
      await fs.rm(intent, { force: true });
    },
    clear: async () => {
      await fs.rm(intent, { force: true });
      if (receipt) await fs.rm(receipt, { force: true });
    }
  };
}

async function groupOwnsLinuxPort(groupId: number, port: number): Promise<boolean> {
  const definitions = await Promise.all([
    fs.readFile("/proc/net/tcp", "utf8"),
    fs.readFile("/proc/net/tcp6", "utf8").catch((error: NodeJS.ErrnoException) => {
      if (error.code === "ENOENT") return "";
      throw error;
    })
  ]);
  const listening = new Set<string>();
  for (const line of definitions.join("\n").split("\n")) {
    const fields = line.trim().split(/\s+/);
    if (fields[3] === "0A" && Number.parseInt(fields[1]?.split(":")[1] ?? "", 16) === port && fields[9]) {
      listening.add(fields[9]);
    }
  }
  if (!listening.size) return false;
  const pids = (await fs.readdir("/proc")).filter((entry) => /^\d+$/.test(entry));
  const members = await Promise.all(pids.map(async (pid) => {
    const stat = await fs.readFile(`/proc/${pid}/stat`, "utf8").catch(() => "");
    return Number(stat.slice(stat.lastIndexOf(")") + 1).trim().split(/\s+/)[2]) === groupId ? pid : undefined;
  }));
  for (const pid of members) {
    if (!pid) continue;
    const dir = `/proc/${pid}/fd`;
    const fds = await fs.readdir(dir).catch(() => []);
    const destinations = await Promise.all(fds.map((name) => fs.readlink(path.join(dir, name)).catch(() => "")));
    for (const target of destinations) {
      const inode = /^socket:\[(\d+)\]$/.exec(target)?.[1];
      if (inode) listening.delete(inode);
    }
    if (!listening.size) return true;
  }
  return false;
}

export async function visualGroupOwnsPort(groupId: number, port: number, signal: AbortSignal): Promise<boolean> {
  signal.throwIfAborted();
  if (process.platform === "linux") return groupOwnsLinuxPort(groupId, port);
  if (process.platform !== "darwin") return false;
  try {
    const options = { timeout: 2_000, maxBuffer: 65_536, signal };
    const { stdout } = await readProcessTable("/usr/sbin/lsof", ["-w", "-nP", "-t", `-iTCP:${port}`, "-sTCP:LISTEN"], options);
    const owners = stdout.trim().split(/\s+/);
    if (!owners.length || owners.some((pid) => !/^\d+$/.test(pid))) return false;
    const groups = await readProcessTable("/bin/ps", ["-p", owners.join(","), "-o", "pgid="], options);
    const groupIds = groups.stdout.trim().split(/\s+/);
    return groupIds.length === owners.length && groupIds.every((pid) => Number(pid) === groupId);
  } catch (error) {
    signal.throwIfAborted();
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      throw new WorkspaceError("Visual QA cannot verify managed server ownership on this host.");
    }
    return false;
  }
}

function hostPath(cwd: string): string[] {
  const inherited = process.env.PATH ?? process.env.Path ?? "";
  return inherited.split(path.delimiter).filter((entry) => path.isAbsolute(entry) && !isSubpath(entry, cwd));
}

export function visualProcessEnvironment(cwd: string, scratch: string): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {
    PATH: hostPath(cwd).join(path.delimiter),
    HOME: scratch,
    TMPDIR: scratch,
    CI: "1",
    NO_COLOR: "1",
    PYTHONNOUSERSITE: "1",
    PYTHONDONTWRITEBYTECODE: "1",
    PYTHONUTF8: "1"
  };
  if (process.platform === "win32") {
    env.USERPROFILE = scratch;
    env.TEMP = scratch;
    env.TMP = scratch;
    env.APPDATA = scratch;
    env.LOCALAPPDATA = scratch;
    for (const name of ["SystemRoot", "WINDIR", "SystemDrive", "COMSPEC", "PATHEXT"]) {
      if (process.env[name]) env[name] = process.env[name];
    }
  }
  return env;
}

export async function resolveVisualExecutable(name: string, cwd: string): Promise<string> {
  const explicitPath = path.isAbsolute(name) || /[\\/]/.test(name);
  const binPaths = explicitPath ? [path.resolve(cwd, name)] : hostPath(cwd).map((dir) => path.join(dir, name));
  const candidates = process.platform === "win32" && !path.extname(name)
    ? binPaths.map((entry) => entry + ".exe") : binPaths;
  const forbidden = (entry: string) => SHELL.test(path.basename(entry)) ||
    (process.platform === "win32" && WINDOWS_WRAPPER.test(entry));
  if (forbidden(name)) {
    throw new WorkspaceError("Visual QA requires an approved direct executable.");
  }
  for (const candidate of candidates) {
    try {
      const executable = await fs.realpath(candidate);
      if (forbidden(executable)) continue;
      const stat = await fs.stat(executable);
      if (!stat.isFile()) continue;
      await fs.access(executable, constants.X_OK);
      // Preserve virtualenv symlink path so Python locates pyvenv.cfg and site-packages.
      if (explicitPath && /^python(?:3(?:\.\d+t?)?)?(?:\.exe)?$/i.test(path.basename(candidate))) {
        const pyvenv = path.join(path.dirname(path.dirname(candidate)), "pyvenv.cfg");
        if (await fs.stat(pyvenv).then((s) => s.isFile(), () => false)) return candidate;
      }
      return executable;
    } catch {
      // Try the next absolute PATH entry.
    }
  }
  throw new WorkspaceError("The approved Visual QA executable is unavailable.");
}

interface VisualProcessOptions {
  cwd: string;
  signal: AbortSignal;
  env?: Record<string, string>;
  processStateDir?: string;
}

interface VisualProcessExit {
  code: number | null;
  log: string;
}

interface VisualProcessRawOutput {
  stdout: Buffer;
  stderr: Buffer;
  truncated: boolean;
}

interface RawCaptureOptions {
  env: NodeJS.ProcessEnv;
  maxOutputBytes: number;
}

export interface VisualProcess<Exit = VisualProcessExit> {
  finished: Promise<Exit>;
  processGroupId?: number;
  isRunning(): boolean;
  stop(): Promise<void>;
}

export async function launchVisualCommand(argv: readonly string[], options: VisualProcessOptions): Promise<VisualProcess> {
  return launchVisualProcess(argv, options);
}

export async function captureVisualCommandOutput(argv: readonly string[], options:
  Pick<VisualProcessOptions, "cwd" | "signal"> & RawCaptureOptions & { processStateDir: string }
): Promise<VisualProcessRawOutput & { code: number | null }> {
  const { cwd, signal, processStateDir } = options;
  const child = await launchVisualProcess(argv, { cwd, signal, processStateDir }, options);
  const { code, raw } = await child.finished;
  return { code, ...raw! };
}

async function launchVisualProcess(argv: readonly string[], options: VisualProcessOptions, raw?: RawCaptureOptions):
  Promise<VisualProcess<VisualProcessExit & { raw?: VisualProcessRawOutput }>> {
  const [name, ...args] = argv;
  if (!name) throw new WorkspaceError("An approved Visual QA executable is required.");
  options.signal.throwIfAborted();
  const executable = raw ? name : await resolveVisualExecutable(name, options.cwd);
  const scratch = raw ? undefined : await fs.mkdtemp(path.join(options.processStateDir ?? os.tmpdir(), "future-worker-visual-process-"));
  try {
    options.signal.throwIfAborted();
    const supervised = process.platform !== "win32";
    const moduleExt = import.meta.url.endsWith(".ts") ? ".ts" : ".js";
    const supervisor = fileURLToPath(new URL(`./processSupervisor${moduleExt}`, import.meta.url));
    const bootstrap = moduleExt === ".ts" ? ["--import", import.meta.resolve("tsx")] : [];
    const child = spawn(supervised ? process.execPath : executable, supervised ? [...bootstrap, supervisor] : args, {
      cwd: options.cwd,
      env: raw?.env ?? { ...visualProcessEnvironment(options.cwd, scratch!), ...options.env },
      shell: false,
      windowsHide: true,
      detached: supervised,
      stdio: supervised ? ["ignore", "pipe", "pipe", "ipc"] : ["ignore", "pipe", "pipe"]
    });
    let receipt: string | undefined;
    let stopAcknowledged = false;
    let supervisorExit: Extract<SupervisorReply, { kind: "finished" | "launch_failed" }> | undefined;
    let remaining = raw?.maxOutputBytes ?? MAX_LOG_BYTES;
    let truncated = false;
    let launchFailed = false;
    let cleanupFailed = false;
    let stopRequested = false;
    let pipeTimer: NodeJS.Timeout | undefined;
    const logs: Buffer[] = [];
    const stdout: Buffer[] = [];
    const stderr: Buffer[] = [];
    const capture = (target: Buffer[], chunk: Buffer) => {
      const retain = Math.min(remaining, chunk.length);
      if (retain) target.push(chunk.subarray(0, retain));
      remaining -= retain;
      truncated ||= retain < chunk.length;
      if (raw && truncated) terminate();
    };
    child.stdout!.on("data", (chunk: Buffer) => capture(raw ? stdout : logs, chunk));
    child.stderr!.on("data", (chunk: Buffer) => capture(raw ? stderr : logs, chunk));
    child.once("error", () => { launchFailed = true; });
    child.on("message", (reply: SupervisorReply) => {
      if (reply.kind === "stopping") stopAcknowledged = true;
      if (reply.kind === "finished" || reply.kind === "launch_failed") supervisorExit = reply;
    });
    const disconnectOnError = (error: Error | null) => {
      if (error && child.connected) child.disconnect();
    };
    const terminate = () => {
      if (stopRequested) return;
      stopRequested = true;
      if (!child.pid || child.exitCode !== null || child.signalCode !== null) return;
      if (supervised) {
        if (child.connected) child.send({ kind: "stop" }, disconnectOnError);
      } else {
        cleanupFailed = !terminateProcessTree(child, "SIGTERM");
      }
    };
    child.once("exit", () => {
      pipeTimer = setTimeout(() => {
        cleanupFailed = true;
        child.stdout!.destroy();
        child.stderr!.destroy();
      }, VISUAL_KILL_GRACE_MS + 1_000);
    });
    const finished = new Promise<VisualProcessExit & { raw?: VisualProcessRawOutput }>((resolve, reject) => {
      child.once("close", (code, killedBy) => {
        if (pipeTimer) clearTimeout(pipeTimer);
        options.signal.removeEventListener("abort", terminate);
        if (supervised && child.pid) {
          cleanupFailed ||= killedBy !== "SIGKILL" || !(supervisorExit || stopAcknowledged);
          launchFailed ||= supervisorExit?.kind === "launch_failed";
          code = supervisorExit?.kind === "finished" ? supervisorExit.code : null;
        }
        if (launchFailed || cleanupFailed) {
          reject(cleanupFailed ? visualCleanupError()
            : new WorkspaceError("Could not launch the approved Visual QA executable."));
          return;
        }
        if (raw) {
          resolve({ code, log: "", raw: { stdout: Buffer.concat(stdout), stderr: Buffer.concat(stderr), truncated } });
          return;
        }
        let log = Buffer.concat(logs).toString("utf8");
        if (truncated || stopRequested) log = log.slice(0, log.lastIndexOf("\n") + 1);
        log = redactSensitiveText(log.replaceAll(scratch!, "[scratch]").replaceAll(options.cwd, "[workspace]"));
        resolve({ code, log: log.trim() });
      });
    }).finally(async () => {
      if (!cleanupFailed) {
        if (receipt) await fs.rm(receipt, { force: true });
        if (scratch) await fs.rm(scratch, { recursive: true, force: true });
      }
    });
    void finished.catch(() => {});
    options.signal.addEventListener("abort", terminate, { once: true });
    if (child.pid && options.processStateDir && supervised) {
      receipt = path.join(options.processStateDir, `visual-process-${child.pid}`);
      try {
        writePrivateStateFile(receipt, Buffer.from("1\n"));
      } catch (error) {
        terminate();
        await finished;
        throw error;
      }
    }
    if (options.signal.aborted) terminate();
    else if (supervised && child.connected) child.send({ kind: "launch", executable, args }, disconnectOnError);
    return {
      finished,
      ...(supervised ? { processGroupId: child.pid } : {}),
      isRunning: () => !!child.pid && !supervisorExit && child.exitCode === null && child.signalCode === null,
      stop: async () => {
        terminate();
        await finished;
      }
    };
  } catch (error) {
    if (scratch && (!(error instanceof WorkspaceError) || error.failureKind !== VISUAL_CLEANUP_UNCONFIRMED)) {
      await fs.rm(scratch, { recursive: true, force: true });
    }
    throw error;
  }
}

export async function runVisualCommand(argv: readonly string[], options: VisualProcessOptions): Promise<void> {
  const child = await launchVisualCommand(argv, options);
  const { code, log } = await child.finished;
  options.signal.throwIfAborted();
  if (code !== 0) {
    throw new WorkspaceError(`Visual QA command failed (${code ?? "terminated"}).${log ? "\n" + log : ""}`);
  }
}
