import { spawn } from "node:child_process";
import fs from "node:fs";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { z } from "zod";
import { terminateProcessTree } from "./bashOps.js";
import { COMPAT_ENV, resolveCompatEnv } from "./compat.js";
import type { WorkspaceConfig } from "./config.js";
import { WorkspaceError, isSubpath, type PathGuard, type Workspace } from "./guard.js";
import { redactSensitiveText } from "./redact.js";
import { profilePathForRoot } from "./profileStore.js";
import { visualIdSchema, visualPresetRegistrySchema } from "./visualQa/types.js";

const presetFileSchema = z.strictObject({
  version: z.literal(1),
  presets: z.array(z.strictObject({
    id: z.string().regex(/^[a-z][a-z0-9_-]{0,63}$/),
    workspaceRoot: z.string().min(1).max(4096),
    kind: z.enum(["pytest", "unittest", "ruff"]),
    executable: z.string().min(1).max(4096),
    interpreterTarget: z.string().min(1).max(4096).optional(),
    paths: z.array(z.string().min(1).max(1024)).min(1).max(16)
  })).max(128)
});
const maxPresetFileBytes = 64 * 1024;
const visualProfileSchema = z.object({
  root: z.string(),
  visualAlias: visualIdSchema,
  visualPresets: visualPresetRegistrySchema
});

export function loadVisualProfile(config: WorkspaceConfig, root: string) {
  const filename = profilePathForRoot(root);
  try {
    const directory = path.dirname(filename);
    const stat = fs.lstatSync(directory);
    const canonical = fs.realpathSync.native(directory);
    const posix = typeof process.getuid === "function";
    if (!stat.isDirectory() || (posix && (stat.uid !== process.getuid!() || (stat.mode & 0o077))) ||
        config.allowedRoots.some(allowed => {
          const relative = path.relative(allowed, canonical);
          return relative !== ".." && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative);
        })) throw new Error("Profile directory is not private.");
    const stored = JSON.parse(readOperatorFile(config, filename).toString("utf8"));
    const profile = visualProfileSchema.parse(stored);
    if (profile.root !== root) throw new Error("Profile root mismatch.");
    return profile;
  } catch {
    throw new WorkspaceError("Visual QA requires an owner-only profile with an approved alias and valid presets.");
  }
}
type PresetEntry = z.infer<typeof presetFileSchema>["presets"][number];
type FileIdentity = Pick<fs.Stats, "dev" | "ino">;

export interface ValidationPreset extends PresetEntry {
  realExecutable: string;
  executableIdentity: FileIdentity;
}

export interface ValidationPresetResult {
  preset: string;
  kind: PresetEntry["kind"];
  exitCode: number | null;
  signal: NodeJS.Signals | null;
  durationMs: number;
  stdout: string;
  stderr: string;
  outputTruncated: boolean;
  stopReason?: "timeout" | "output_limit" | "cancelled";
}

function enabled(config: WorkspaceConfig): boolean {
  return (process.platform === "darwin" || process.platform === "linux") &&
    !config.geminiProfile && config.bashMode !== "off" &&
    !config.bashSessionId && !config.requireBashSession;
}

function readOperatorFile(config: WorkspaceConfig, filename: string): Buffer {
  const invalidFile = () => new WorkspaceError("Validation preset file must be a private, owned regular file outside all allowed workspace roots.");
  if (!path.isAbsolute(filename)) throw invalidFile();
  let fd: number | undefined;
  try {
    const canonical = path.join(fs.realpathSync(path.dirname(filename)), path.basename(filename));
    if (config.allowedRoots.some((root) => {
      const relative = path.relative(root, canonical);
      return relative !== ".." && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative);
    })) throw invalidFile();
    const flags = fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0) | (fs.constants.O_NONBLOCK ?? 0);
    fd = fs.openSync(canonical, flags);
    const stat = fs.fstatSync(fd);
    const posix = typeof process.getuid === "function";
    if (!stat.isFile() ||
        (posix && (stat.uid !== process.getuid!() || (stat.mode & 0o077) !== 0)) ||
        stat.nlink !== 1 || stat.size > maxPresetFileBytes) {
      throw invalidFile();
    }
    const bytes = Buffer.alloc(maxPresetFileBytes + 1);
    let total = 0;
    while (total < bytes.length) {
      const count = fs.readSync(fd, bytes, total, bytes.length - total, null);
      if (count === 0) break;
      total += count;
    }
    if (total > maxPresetFileBytes) throw invalidFile();
    return bytes.subarray(0, total);
  } catch {
    throw invalidFile();
  } finally {
    if (fd !== undefined) fs.closeSync(fd);
  }
}

function executableIdentity(entry: PresetEntry): { path: string; stat: fs.Stats } {
  const bin = path.join(entry.workspaceRoot, ".venv", "bin");
  const name = path.basename(entry.executable);
  const python = entry.kind !== "ruff";
  if (!path.isAbsolute(entry.executable) || fs.realpathSync(path.dirname(entry.executable)) !== bin ||
      path.resolve(entry.executable) !== path.join(bin, name) ||
      (python ? !/^python(?:3(?:\.\d+t?)?)?$/.test(name) : name !== "ruff")) {
    throw new Error("unexpected executable location");
  }
  const real = fs.realpathSync(entry.executable);
  const stat = fs.statSync(real);
  if (!stat.isFile() || (stat.mode & 0o022) !== 0 ||
      (stat.uid !== 0 && stat.uid !== process.getuid?.())) {
    throw new Error("unexpected executable type or ownership");
  }
  fs.accessSync(real, fs.constants.X_OK);
  if (python && !fs.lstatSync(path.join(entry.workspaceRoot, ".venv", "pyvenv.cfg")).isFile()) {
    throw new Error("not a Python virtual environment");
  }
  if (entry.interpreterTarget !== undefined && (!python || !path.isAbsolute(entry.interpreterTarget) ||
      fs.realpathSync(entry.interpreterTarget) !== real)) {
    throw new Error("interpreter does not match its approved target");
  }
  if (!isSubpath(real, bin) && (!python || !entry.interpreterTarget)) {
    throw new Error("external interpreter target is not approved");
  }
  return { path: real, stat };
}

export function loadValidationPresets(
  config: WorkspaceConfig,
  filename = resolveCompatEnv(COMPAT_ENV.VALIDATION_PRESETS_FILE.primary, COMPAT_ENV.VALIDATION_PRESETS_FILE.legacy)
): ValidationPreset[] {
  if (!filename || !enabled(config)) return [];
  const bytes = readOperatorFile(config, filename);
  let entries: PresetEntry[];
  try {
    entries = presetFileSchema.parse(JSON.parse(bytes.toString("utf8"))).presets;
  } catch {
    throw new WorkspaceError("Invalid validation preset JSON or schema.");
  }
  const keys = new Set<string>();
  return entries.map((entry) => {
    try {
      if (!path.isAbsolute(entry.workspaceRoot)) throw new Error("expected absolute workspace root");
      const root = fs.realpathSync(entry.workspaceRoot);
      if (!config.allowedRoots.includes(root)) throw new Error("workspace is not registered");
      const key = root + "\0" + entry.id;
      if (keys.has(key)) throw new Error("duplicate preset ID");
      keys.add(key);
      if (entry.paths.some((p) => path.isAbsolute(p) || /^[~@-]/.test(p) ||
          /[\\\x00-\x1f\x7f]/.test(p) || p.split("/").includes("..")) ||
          (entry.kind === "unittest" && entry.paths.length !== 1)) {
        throw new Error("expected literal relative paths");
      }
      const preset = { ...entry, workspaceRoot: root };
      const identity = executableIdentity(preset);
      return { ...preset, realExecutable: identity.path, executableIdentity: identity.stat };
    } catch {
      throw new WorkspaceError(`Validation preset "${entry.id}" has an invalid workspace, path, or executable configuration.`);
    }
  });
}

export function validationPresetsForWorkspace(presets: readonly ValidationPreset[], workspace: Workspace) {
  return presets.filter((preset) => preset.workspaceRoot === workspace.root)
    .map(({ id, kind }) => ({ id, kind }));
}

function commandArgs(preset: ValidationPreset, workspace: Workspace, guard: PathGuard): string[] {
  const targets = preset.paths.map((target) => {
    const file = fs.realpathSync(guard.resolve(workspace, target).absPath);
    if (!isSubpath(file, workspace.root)) throw new Error("target escaped workspace");
    const stat = fs.statSync(file);
    if (!stat.isDirectory() && (!stat.isFile() || preset.kind === "unittest")) {
      throw new Error("invalid preset target");
    }
    return file;
  });
  switch (preset.kind) {
    case "pytest": return ["-m", "pytest", "--", ...targets];
    case "unittest": return ["-m", "unittest", "discover", "-s", targets[0]];
    case "ruff": return ["check", "--no-fix", "--no-fix-only", "--no-cache", "--", ...targets];
  }
}

export async function runValidationPreset(
  config: WorkspaceConfig,
  guard: PathGuard,
  workspace: Workspace,
  presets: readonly ValidationPreset[],
  presetId: string,
  signal?: AbortSignal
): Promise<ValidationPresetResult> {
  if (!enabled(config)) throw new WorkspaceError("Validation presets are unavailable in this profile.");
  if (!config.allowedRoots.includes(workspace.root)) throw new WorkspaceError("Select a registered workspace to run a validation preset.");
  const preset = presets.find((entry) => entry.workspaceRoot === workspace.root && entry.id === presetId);
  if (!preset) throw new WorkspaceError("This validation preset is not registered for the workspace.");
  let args: string[];
  try {
    if (fs.realpathSync(workspace.root) !== workspace.root) throw new Error("workspace changed");
    const actual = executableIdentity(preset);
    if (actual.path !== preset.realExecutable || actual.stat.dev !== preset.executableIdentity.dev ||
        actual.stat.ino !== preset.executableIdentity.ino) {
      throw new Error("executable changed");
    }
    args = commandArgs(preset, workspace, guard);
  } catch {
    throw new WorkspaceError("A validation preset target or executable is unavailable or changed. Check the local configuration.");
  }
  if (signal?.aborted) throw new WorkspaceError("Validation preset was cancelled before launch.");

  const scratch = await fsp.mkdtemp(path.join(os.tmpdir(), "future-worker-validation-"));
  try {
    if (signal?.aborted) throw new WorkspaceError("Validation preset was cancelled before launch.");
    return await runBounded(preset, args, scratch, config, signal);
  } finally {
    await fsp.rm(scratch, { recursive: true, force: true });
  }
}

function runBounded(preset: ValidationPreset, args: string[], scratch: string, config: WorkspaceConfig, signal?: AbortSignal): Promise<ValidationPresetResult> {
  const started = Date.now();
  const timeoutMs = Math.min(60_000, config.maxBashTimeoutMs);
  const child = spawn(preset.executable, args, {
    cwd: preset.workspaceRoot,
    env: {
      PATH: "/usr/bin:/bin",
      HOME: scratch,
      TMPDIR: scratch,
      CI: "1",
      NO_COLOR: "1",
      PYTHONNOUSERSITE: "1",
      PYTHONDONTWRITEBYTECODE: "1",
      PYTHONUTF8: "1"
    },
    shell: false,
    stdio: ["ignore", "pipe", "pipe"],
    detached: true
  });

  return new Promise((resolve, reject) => {
    const out: Buffer[] = [];
    const err: Buffer[] = [];
    let remaining = config.maxOutputBytes;
    let stopReason: ValidationPresetResult["stopReason"];
    let outputTruncated = false;
    let killTimer: NodeJS.Timeout | undefined;
    let launchFailed = false;
    const stop = (reason: NonNullable<ValidationPresetResult["stopReason"]>) => {
      if (stopReason) return;
      stopReason = reason;
      terminateProcessTree(child, "SIGTERM");
      killTimer = setTimeout(() => terminateProcessTree(child, "SIGKILL"), 500);
      killTimer.unref();
    };
    const capture = (target: Buffer[], chunk: Buffer) => {
      const retain = Math.min(remaining, chunk.length);
      if (retain) target.push(chunk.subarray(0, retain));
      remaining -= retain;
      if (retain < chunk.length) {
        outputTruncated = true;
        stop("output_limit");
      }
    };
    const onAbort = () => stop("cancelled");
    const timer = setTimeout(() => stop("timeout"), timeoutMs);
    timer.unref();
    signal?.addEventListener("abort", onAbort, { once: true });
    child.stdout.on("data", (chunk: Buffer) => capture(out, chunk));
    child.stderr.on("data", (chunk: Buffer) => capture(err, chunk));
    child.once("error", () => { launchFailed = true; });
    child.once("exit", () => terminateProcessTree(child, "SIGKILL"));
    child.once("close", (exitCode, exitSignal) => {
      clearTimeout(timer);
      if (killTimer) clearTimeout(killTimer);
      signal?.removeEventListener("abort", onAbort);
      if (launchFailed) {
        reject(new WorkspaceError("Could not launch the validation preset."));
        return;
      }
      let displayRemaining = config.maxOutputBytes;
      const output = (chunks: Buffer[]) => {
        let text = Buffer.concat(chunks).toString("utf8");
        if (outputTruncated || stopReason) text = text.slice(0, text.lastIndexOf("\n") + 1);
        const sanitized = Buffer.from(redactSensitiveText(text));
        const retained = sanitized.subarray(0, displayRemaining);
        displayRemaining -= retained.length;
        if (retained.length < sanitized.length) outputTruncated = true;
        return new TextDecoder().decode(retained, { stream: retained.length < sanitized.length });
      };
      resolve({
        preset: preset.id,
        kind: preset.kind,
        exitCode,
        signal: exitSignal,
        durationMs: Date.now() - started,
        stdout: output(out),
        stderr: output(err),
        outputTruncated,
        ...(stopReason ? { stopReason } : {})
      });
    });
  });
}
