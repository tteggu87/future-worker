import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { analyse } from "chardet";
import iconv from "iconv-lite";
import { GEMINI_DIAGNOSTICS, GEMINI_SAFE_BASH_COMMAND_NAMES } from "./bashPolicy.js";
import type { BashRuntime, WorkspaceConfig } from "./config.js";
import type { Workspace } from "./guard.js";
import { WorkspaceError } from "./guard.js";

export const WINDOWS_BASH_PREPARE_MS = 2_000;
const WINDOWS_ENV_DIRECTORIES = ["APPDATA", "LOCALAPPDATA", "SystemRoot", "WINDIR", "TEMP", "TMP", "ProgramFiles", "ProgramFiles(x86)", "ProgramW6432"];

function isUsableAbsoluteDir(candidate: string | undefined): string | undefined {
  if (!candidate) return undefined;
  const trimmed = candidate.trim();
  if (!trimmed) return undefined;
  if (!path.isAbsolute(trimmed) && !path.win32.isAbsolute(trimmed)) return undefined;
  try {
    const resolved = path.resolve(trimmed);
    if (fs.existsSync(resolved) && fs.statSync(resolved).isDirectory()) return resolved;
  } catch {
    // Ignore unreadable candidates and keep searching.
  }
  return undefined;
}

/** Resolve a usable absolute home for restricted child processes. Rejects relative junk like "=". */
export function resolveUsableHomeDir(env: NodeJS.ProcessEnv = process.env): string {
  return (
    isUsableAbsoluteDir(env.USERPROFILE) ??
    isUsableAbsoluteDir(env.HOME) ??
    isUsableAbsoluteDir(os.homedir()) ??
    path.resolve(os.homedir())
  );
}

function restrictedBashEnvironment(
  env: NodeJS.ProcessEnv,
  windows: boolean,
  directory: (candidate: string | undefined) => string | undefined,
  home: string,
  temp: string
): NodeJS.ProcessEnv {
  const systemRoot = windows ? directory(env.SystemRoot) ?? directory(env.WINDIR) : undefined;
  const defaultPath = windows ? (systemRoot ? path.win32.join(systemRoot, "System32") : "") : "/usr/local/bin:/usr/bin:/bin";
  const restricted: NodeJS.ProcessEnv = {
    PATH: env.PATH ?? (windows ? env.Path : undefined) ?? defaultPath,
    HOME: home,
    USER: env.USER ?? env.USERNAME ?? "",
    SHELL: env.SHELL ?? "/bin/bash",
    TMPDIR: directory(env.TMPDIR) ?? directory(env.TMP) ?? temp,
    TERM: "dumb",
    NO_COLOR: "1",
    CI: "1"
  };
  if (windows) {
    restricted.USERPROFILE = home;
    for (const key of WINDOWS_ENV_DIRECTORIES) {
      const value = directory(env[key]);
      if (value) restricted[key] = value;
    }
    for (const key of ["SystemDrive", "COMSPEC", "PATHEXT", "USERNAME"]) {
      if (env[key]) restricted[key] = env[key];
    }
    if (env.HOMEDRIVE && env.HOMEPATH && path.win32.isAbsolute(path.win32.join(env.HOMEDRIVE, env.HOMEPATH))) {
      restricted.HOMEDRIVE = env.HOMEDRIVE;
      restricted.HOMEPATH = env.HOMEPATH;
    }
  }
  return restricted;
}

export function makeRestrictedBashEnv(
  config: WorkspaceConfig,
  env: NodeJS.ProcessEnv = process.env
): NodeJS.ProcessEnv {
  const skillsEnv = config.skillsDir ? { FW_SKILLS_DIR: config.skillsDir } : undefined;
  if (config.inheritEnv && !config.geminiProfile) {
    return { ...env, NO_COLOR: "1", CI: env.CI ?? "1", ...skillsEnv };
  }
  return {
    ...restrictedBashEnvironment(env, process.platform === "win32", isUsableAbsoluteDir, resolveUsableHomeDir(env), os.tmpdir()),
    ...skillsEnv
  };
}

export interface BashInvocation {
  runtime: BashRuntime;
  executable: string;
  args: (command: string) => string[];
  source: "configured" | "git-for-windows" | "path" | "system";
}

export function geminiBashInvocation(config: WorkspaceConfig, workspace: Workspace, command: string): BashInvocation {
  if (config.bashMode !== "safe" || process.platform === "win32") {
    throw new WorkspaceError("Gemini Bash diagnostics are disabled for this profile.");
  }
  if (!config.allowedRoots.includes(workspace.root)) {
    throw new WorkspaceError("Gemini Bash requires an exact registered workspace.");
  }
  const script = GEMINI_DIAGNOSTICS.get(command);
  if (!script) {
    throw new WorkspaceError(`Gemini safe Bash supports only: ${GEMINI_SAFE_BASH_COMMAND_NAMES.join(", ")}.`);
  }
  return {
    runtime: "native-bash",
    executable: "/bin/bash",
    args: () => ["--noprofile", "--norc", "-c", script],
    source: "system"
  };
}

export interface BashRuntimeStatus {
  configured_runtime: BashRuntime;
  selected_runtime?: BashRuntime;
  executable?: string;
  source?: BashInvocation["source"];
  available: boolean;
  reason?: string;
}

type BashResolverOptions = {
  platform?: NodeJS.Platform;
  env?: NodeJS.ProcessEnv;
  exists?: (candidate: string) => boolean;
  pathCommands?: (command: string) => string[];
};

function commandPathCandidates(command: string, env: NodeJS.ProcessEnv, platform: NodeJS.Platform): string[] {
  if (platform !== "win32") return [];
  try {
    const result = spawnSync("where.exe", [command], {
      encoding: "utf8",
      env,
      stdio: ["ignore", "pipe", "ignore"],
      timeout: WINDOWS_BASH_PREPARE_MS,
      windowsHide: true
    });
    if (result.status !== 0 || typeof result.stdout !== "string") return [];
    return result.stdout.split(/\r?\n/).map((item) => item.trim()).filter(Boolean);
  } catch {
    return [];
  }
}

function isWslLauncher(candidate: string): boolean {
  const normalized = candidate.replaceAll("/", "\\").toLowerCase();
  return path.win32.basename(normalized) === "wsl.exe" ||
    /(?:^|\\)(?:system32|sysnative|syswow64)\\bash\.exe$/.test(normalized);
}

function windowsGitBashCandidates(env: NodeJS.ProcessEnv): string[] {
  const roots = [env.ProgramW6432, env.ProgramFiles, env["ProgramFiles(x86)"], "C:\\Program Files", "C:\\Program Files (x86)"]
    .filter((value): value is string => Boolean(value));
  const candidates: string[] = [];
  for (const root of roots) {
    candidates.push(path.win32.join(root, "Git", "bin", "bash.exe"));
    candidates.push(path.win32.join(root, "Git", "usr", "bin", "bash.exe"));
  }
  return [...new Set(candidates)];
}

function usableExecutable(candidate: string | undefined, exists: (value: string) => boolean): string | undefined {
  const trimmed = candidate?.trim();
  if (!trimmed) return undefined;
  try {
    return exists(trimmed) ? trimmed : undefined;
  } catch {
    return undefined;
  }
}

export function resolveBashInvocation(config: WorkspaceConfig, options: BashResolverOptions = {}): BashInvocation {
  const platform = options.platform ?? process.platform;
  const env = options.env ?? process.env;
  const exists = options.exists ?? fs.existsSync;
  const pathCommands = options.pathCommands ?? ((command: string) => commandPathCandidates(command, env, platform));

  if (platform !== "win32") {
    const executable = config.bashExecutable?.trim() || (fs.existsSync("/bin/bash") ? "/bin/bash" : "bash");
    return {
      runtime: config.bashRuntime === "wsl" ? "wsl" : "native-bash",
      executable,
      args: (command) => ["-lc", command],
      source: config.bashExecutable ? "configured" : "system"
    };
  }

  if (config.bashRuntime === "wsl") {
    const configured = usableExecutable(config.bashExecutable, exists);
    const executable = configured ?? pathCommands("wsl.exe")[0] ?? "wsl.exe";
    const wsl = /(?:^|[\\/])wsl(?:\.exe)?$/i.test(executable);
    return {
      runtime: "wsl",
      executable,
      args: (command) => wsl ? ["--exec", "bash", "-lc", command] : ["-lc", command],
      source: configured ? "configured" : "path"
    };
  }

  if (config.bashExecutable && isWslLauncher(config.bashExecutable)) {
    throw new WorkspaceError(
      "The configured executable is a WSL launcher. Select Git for Windows Bash."
    );
  }

  const configured = usableExecutable(config.bashExecutable, exists);
  if (config.bashExecutable && !configured) {
    throw new WorkspaceError(`Configured Bash executable was not found: ${config.bashExecutable}`);
  }
  if (configured) {
    return { runtime: "native-bash", executable: configured, args: (command) => ["-lc", command], source: "configured" };
  }

  const usableNative = (candidate: string) => !isWslLauncher(candidate) && usableExecutable(candidate, exists);
  const native = windowsGitBashCandidates(env).find(usableNative) ?? pathCommands("bash.exe").find(usableNative);
  if (native) {
    return { runtime: "native-bash", executable: native, args: (command) => ["-lc", command], source: native.includes("\\Git\\") ? "git-for-windows" : "path" };
  }

  throw new WorkspaceError(
    "No native Bash executable was found on Windows. Install Git for Windows."
  );
}

async function resolveWindowsExecutable(candidate: string): Promise<string | undefined> {
  try {
    const canonical = await fs.promises.realpath(candidate);
    return (await fs.promises.stat(canonical)).isFile() ? canonical : undefined;
  } catch {
    return undefined;
  }
}

async function withBashPreparationSignal<T>(signal: AbortSignal, prepare: () => Promise<T>): Promise<T> {
  signal.throwIfAborted();
  let abort: () => void = () => {};
  const aborted = new Promise<never>((_resolve, reject) => {
    abort = () => reject(signal.reason);
    signal.addEventListener("abort", abort, { once: true });
  });
  try {
    return await Promise.race([aborted, prepare()]);
  } finally {
    signal.removeEventListener("abort", abort);
  }
}

async function windowsEnvironmentDirectory(candidate: string): Promise<boolean> {
  try {
    return (await fs.promises.stat(candidate)).isDirectory();
  } catch {
    return false;
  }
}

export async function makeExpandedWindowsBashEnv(
  signal: AbortSignal,
  { env = process.env, lookup = windowsEnvironmentDirectory, home = os.homedir(), temp = os.tmpdir() } = {}
): Promise<NodeJS.ProcessEnv> {
  return withBashPreparationSignal(signal, async () => {
    const paths = new Map<string, string | undefined>();
    const probe = async (candidate: string | undefined): Promise<string | undefined> => {
      signal.throwIfAborted();
      if (!candidate || paths.has(candidate)) return candidate ? paths.get(candidate) : undefined;
      const trimmed = candidate.trim();
      if (!path.win32.isAbsolute(trimmed)) return undefined;
      const absolute = path.win32.resolve(trimmed);
      const value = await lookup(absolute) ? absolute : undefined;
      paths.set(candidate, value);
      return value;
    };
    const resolvedHome = await probe(env.USERPROFILE) ?? await probe(env.HOME) ?? await probe(home) ?? path.win32.resolve(home);
    // Keep probes sequential so one redirected profile does not occupy every filesystem thread.
    await probe(env.TMPDIR);
    for (const key of WINDOWS_ENV_DIRECTORIES) await probe(env[key]);
    signal.throwIfAborted();
    const directory = (candidate: string | undefined) => candidate ? paths.get(candidate) : undefined;
    return restrictedBashEnvironment(env, true, directory, resolvedHome, temp);
  });
}

export async function resolveExpandedWindowsBash(
  config: Pick<WorkspaceConfig, "allowedRoots">,
  signal: AbortSignal,
  { env = process.env, lookup = resolveWindowsExecutable } = {}
): Promise<BashInvocation> {
  const eligible = (candidate: string) =>
    /^[a-z]:[\\/]/i.test(candidate) && !isWslLauncher(candidate) && !config.allowedRoots.some((root) => {
      const relative = path.win32.relative(root, candidate);
      return relative === "" || (!path.win32.isAbsolute(relative) && relative !== ".." && !relative.startsWith("..\\"));
    });
  const find = async (candidates: Iterable<string>): Promise<string | undefined> => {
    for (const candidate of candidates) {
      signal.throwIfAborted();
      if (!eligible(candidate)) continue;
      const resolved = await lookup(candidate);
      signal.throwIfAborted();
      if (resolved && eligible(resolved)) return resolved;
    }
  };

  return withBashPreparationSignal(signal, async () => {
    const installed = await find(windowsGitBashCandidates(env));
    // Search absolute directories from the operator's PATH, never the current directory.
    const executable = installed ?? await find((env.PATH ?? env.Path ?? "").split(path.win32.delimiter)
      .map(directory => directory.trim().replace(/^"(.*)"$/, "$1"))
      .filter(directory => /^[a-z]:[\\/]/i.test(directory))
      .map(directory => path.win32.join(directory, "bash.exe")));
    if (!executable) {
      throw new WorkspaceError("No native Bash executable was found. Install Git for Windows in a standard location or add its directory to PATH.");
    }
    return {
      runtime: "native-bash", executable,
      args: command => ["--noprofile", "--norc", "-c", command],
      source: installed ? "git-for-windows" : "path"
    };
  });
}

/** Probe general Bash availability via resolveBashInvocation; expanded Windows Bash separately requires native Git Bash via resolveExpandedWindowsBash. */
export function bashRuntimeStatus(config: WorkspaceConfig, options: BashResolverOptions = {}): BashRuntimeStatus {
  try {
    const invocation = resolveBashInvocation(config, options);
    return {
      configured_runtime: config.bashRuntime,
      selected_runtime: invocation.runtime,
      executable: invocation.executable,
      source: invocation.source,
      available: true
    };
  } catch (error) {
    return {
      configured_runtime: config.bashRuntime,
      available: false,
      reason: error instanceof Error ? error.message : String(error)
    };
  }
}

export type BashEncodingCandidate = { name: string; confidence: number };
export type BashEncodingDetector = (input: Buffer) => BashEncodingCandidate[];

function likelyWindowsGbk(bytes: Buffer): boolean {
  let doubleBytePairs = 0;
  for (let i = 0; i + 1 < bytes.length; i += 1) {
    const lead = bytes[i];
    const trail = bytes[i + 1];
    if (lead >= 0x81 && lead <= 0xfe && trail >= 0x40 && trail <= 0xfe && trail !== 0x7f) {
      doubleBytePairs += 1;
      i += 1;
    }
  }
  if (!doubleBytePairs) return false;
  const decoded = iconv.decode(bytes, "gb18030");
  const cjkCharacters = (decoded.match(/[\u3400-\u9fff]/g) ?? []).length;
  return cjkCharacters >= doubleBytePairs && !decoded.includes("\uFFFD");
}

export function decodeBashOutput(
  bytes: Buffer,
  platform: NodeJS.Platform = process.platform,
  allowTrailingIncompleteUtf8 = false,
  detect: BashEncodingDetector = analyse
): string {
  const utf8Fallback = () => bytes.toString("utf8");
  if (platform !== "win32" || bytes.length === 0) return utf8Fallback();

  if (bytes.length >= 3 && bytes.subarray(0, 3).equals(Buffer.from([0xef, 0xbb, 0xbf]))) {
    return bytes.subarray(3).toString("utf8");
  }
  if (bytes.length >= 2 && bytes.subarray(0, 2).equals(Buffer.from([0xff, 0xfe]))) {
    return iconv.decode(bytes, "utf-16le");
  }
  if (bytes.length >= 2 && bytes.subarray(0, 2).equals(Buffer.from([0xfe, 0xff]))) {
    return iconv.decode(bytes, "utf-16be");
  }

  if (bytes.length >= 4 && bytes.length % 2 === 0) {
    let oddNuls = 0;
    let evenNuls = 0;
    for (let i = 0; i < bytes.length; i += 2) {
      if (bytes[i] === 0) evenNuls += 1;
      if (bytes[i + 1] === 0) oddNuls += 1;
    }
    const threshold = Math.max(2, Math.floor(bytes.length / 8));
    if (oddNuls >= threshold && oddNuls > evenNuls * 2) return iconv.decode(bytes, "utf-16le");
    if (evenNuls >= threshold && evenNuls > oddNuls * 2) return iconv.decode(bytes, "utf-16be");
  }

  try {
    new TextDecoder("utf-8", { fatal: true }).decode(bytes, { stream: allowTrailingIncompleteUtf8 });
    return utf8Fallback();
  } catch {
    // Try a high-confidence legacy encoding only after strict UTF-8 validation fails.
  }

  try {
    const candidate = detect(bytes)[0];
    if (candidate && candidate.confidence >= 80 && iconv.encodingExists(candidate.name)) {
      return iconv.decode(bytes, candidate.name);
    }
    // Short Windows console output is often GBK/CP936 but does not contain enough
    // language data for chardet to reach a useful confidence score.
    if (likelyWindowsGbk(bytes)) return iconv.decode(bytes, "gb18030");
    return utf8Fallback();
  } catch {
    return utf8Fallback();
  }
}
