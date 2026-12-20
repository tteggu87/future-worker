import { execFile, spawn, spawnSync, type ChildProcess } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { analyse } from "chardet";
import iconv from "iconv-lite";
import type { BashRuntime, WorkspaceConfig } from "./config.js";
import type { Workspace } from "./guard.js";
import { WorkspaceError, PathGuard } from "./guard.js";
import { redactSensitiveText } from "./redact.js";

const WINDOWS_BASH_PREPARE_MS = 2_000;
const WINDOWS_BASH_CLEANUP_MS = 2_500;
const WINDOWS_ENV_DIRECTORIES = ["APPDATA", "LOCALAPPDATA", "SystemRoot", "WINDIR", "TEMP", "TMP", "ProgramFiles", "ProgramFiles(x86)", "ProgramW6432"];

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

const SAFE_ALLOWED_PREFIXES = [
  "pwd",
  "ls",
  "find",
  "git status",
  "git diff",
  "git log",
  "git show",
  "git branch",
  "git rev-parse",
  "git ls-files",
  "git --version",
  "node --version",
  "npm --version",
  "npx --version",
  "rg --version",
  "codegraph --version",
  "codegraph status",
  "codegraph query",
  "codegraph explore",
  "codegraph context",
  "codegraph node",
  "codegraph callers",
  "codegraph callees",
  "codegraph impact",
  "codegraph implementations",
  "codegraph affected",
  "codegraph cycles",
  "codegraph files",
  "codegraph sync",
  "command -v",
  "npm test",
  "npm run test",
  "npm run typecheck",
  "npm run lint",
  "npm run build",
  "npm run check",
  "pnpm test",
  "pnpm run test",
  "pnpm run typecheck",
  "pnpm run lint",
  "pnpm run build",
  "pnpm run check",
  "yarn test",
  "yarn run test",
  "yarn run typecheck",
  "yarn run lint",
  "yarn run build",
  "yarn run check",
  "bun test",
  "bun run test",
  "bun run typecheck",
  "bun run lint",
  "bun run build",
  "pytest",
  "python -m pytest",
  "python3 -m pytest",
  "uv run pytest",
  "go test",
  "cargo test",
  "cargo check",
  "cargo clippy",
  "tsc",
  "npx tsc",
  "eslint",
  "npx eslint",
  "biome check",
  "npx biome check"
];

const SAFE_BLOCKED_PATTERNS = [
  /(^|\s)rm\s+/,
  /(^|\s)mv\s+/,
  /(^|\s)cp\s+/,
  /(^|\s)dd\s+/,
  /(^|\s)sudo\s+/,
  /(^|\s)chmod\s+/,
  /(^|\s)chown\s+/,
  /(^|\s)kill\s+/,
  /(^|\s)pkill\s+/,
  /(^|\s)curl\s+/,
  /(^|\s)wget\s+/,
  /(^|\s)ssh\s+/,
  /(^|\s)scp\s+/,
  /(^|\s)rsync\s+/,
  /(^|\s)docker\s+/,
  /(^|\s)podman\s+/,
  /(^|\s)git\s+push\b/,
  /(^|\s)git\s+reset\b/,
  /(^|\s)git\s+clean\b/,
  /(^|\s)git\s+checkout\b/,
  /(^|\s)git\s+switch\b/,
  /(^|\s)git\s+restore\b/,
  /(^|\s)(npm|pnpm|yarn)\s+publish\b/,
  /(^|\s)--no-index\b/,
  /(^|\s)--fix\b/,
  /(^|\s)(\/|~(?:\/|\s|$))/,
  /(^|\s)\.\.(?:\/|\s|$)/,
  /\$/,
  /(^|[\s:])(?:\.env(?:[./\s:]|$)|\.git(?:[\/\s:]|$)|node_modules(?:[\/\s:]|$)|\.ssh(?:[\/\s:]|$)|id_rsa(?:[.\s:]|$)|id_ed25519(?:[.\s:]|$)|[^\s:]*\.(?:pem|key)(?:[\s:]|$))/,
  /(^|\s)['"]?-exec(?:['"]|\s|$)/,
  /(^|\s)['"]?-execdir(?:['"]|\s|$)/,
  /(^|\s)['"]?-delete(?:['"]|\s|$)/,
  /(^|\s)['"]?-ok(?:['"]|\s|$)/,
  /(^|\s)['"]?-okdir(?:['"]|\s|$)/,
  /(^|\s)['"]?-fprint0?(?:['"]|\s|$)/,
  /(^|\s)['"]?-fprintf(?:['"]|\s|$)/,
  /(^|\s)['"]?-fls(?:['"]|\s|$)/,
  /(^|\s)['"]?--output(?:=|['"]|\s|$)/,
  /(^|\s)(sed|perl)\s+.*(^|\s)-i(\s|$)/,
  /(^|\s)(cat|grep|rg|head|tail|wc)\s+/,
  /[;&|<>`]/,
  /[\r\n]/
];

const SAFE_DIAGNOSTIC_COMMANDS = new Set([
  "node --version",
  "npm --version",
  "npx --version",
  "git --version",
  "rg --version",
  "codegraph --version"
]);

const GEMINI_DIAGNOSTICS = new Map([
  ["pwd", "pwd -P"],
  ["bash --version", "/bin/bash --version"],
  ["git --version", "/usr/bin/git --version"]
]);
export const GEMINI_SAFE_BASH_COMMAND_NAMES = Object.freeze([...GEMINI_DIAGNOSTICS.keys()]);

function compact(command: string): string {
  return command.trim().replace(/\s+/g, " ");
}

function startsWithAllowedPrefix(command: string): boolean {
  const normalized = compact(command);
  return isAllowedPackageScript(normalized) || SAFE_ALLOWED_PREFIXES.some((prefix) => normalized === prefix || normalized.startsWith(`${prefix} `));
}

function isAllowedPackageScript(command: string): boolean {
  const packageScriptPattern =
    /^(?:npm|pnpm|yarn|bun)\s+run\s+(?:test|typecheck|lint|build|check)(?::[A-Za-z0-9._-]+)*(?:\s+--\s+[A-Za-z0-9._:= -]+)?$/;
  return packageScriptPattern.test(command);
}

function assertSafeCommand(config: WorkspaceConfig, command: string): void {
  if (config.bashMode === "off") {
    throw new WorkspaceError("Bash is disabled. Start with --write --bash-full to enable it.");
  }
  if (config.bashMode === "full") return;

  const raw = command.trim();
  const normalized = compact(command);
  if (SAFE_DIAGNOSTIC_COMMANDS.has(normalized)) return;
  for (const pattern of SAFE_BLOCKED_PATTERNS) {
    if (pattern.test(raw) || pattern.test(normalized)) {
      throw new WorkspaceError(
        `Command is blocked in safe Bash mode: ${normalized}\n` +
          "Use read or search to inspect files. Enable full Bash only for a trusted workspace."
      );
    }
  }
  if (isMacSharedWorkspaceBash(config) && normalized === "npm run smoke") return;
  if (!startsWithAllowedPrefix(normalized)) {
    throw new WorkspaceError(
      `Command is not in the safe bash allowlist: ${normalized}\n` +
        "Allowed examples: ls, find, git status, git diff, npm test, npm run typecheck, npm run build:clients, pytest, go test, cargo test. Use read/search tools for file contents. " +
        "Enable full Bash with --write --bash-full only for a trusted workspace."
    );
  }
}

function assertBashSession(config: WorkspaceConfig, sessionId?: string): string | undefined {
  const requested = sessionId?.trim();
  if (!config.bashSessionId) {
    if (config.requireBashSession) {
      throw new WorkspaceError("bash session guard is enabled but no server bash session id is configured.");
    }
    return undefined;
  }
  if (!requested) {
    if (config.requireBashSession) {
      throw new WorkspaceError(`bash session id is required. Retry with session_id="${config.bashSessionId}".`);
    }
    return config.bashSessionId;
  }
  if (requested !== config.bashSessionId) {
    throw new WorkspaceError(`Bash session ID mismatch. Retry with session_id="${config.bashSessionId}".`);
  }
  return config.bashSessionId;
}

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

export function isExpandedGeminiBash(config: WorkspaceConfig): boolean {
  return Boolean(config.geminiProfile && (
    config.geminiBashScope === "workspace" && config.bashMode === "safe" ||
    config.geminiBashScope === "full" && config.bashMode === "full"
  ));
}

export interface BashInvocation {
  runtime: BashRuntime;
  executable: string;
  args: (command: string) => string[];
  source: "configured" | "git-for-windows" | "path" | "system";
}

function geminiBashInvocation(config: WorkspaceConfig, workspace: Workspace, command: string): BashInvocation {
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

function trimOutput(value: string, maxBytes: number): { value: string; truncated: boolean } {
  const buffer = Buffer.from(value, "utf8");
  if (buffer.byteLength <= maxBytes) return { value, truncated: false };
  const sliced = buffer.subarray(0, maxBytes).toString("utf8");
  return { value: `${sliced}\n...[output truncated to ${maxBytes} bytes]`, truncated: true };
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
  return cjkCharacters >= doubleBytePairs && !decoded.includes("�");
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

function windowsTaskkillExecutable(): string {
  const systemRoot = process.env.SystemRoot ?? process.env.WINDIR;
  return path.win32.join(systemRoot && /^[a-z]:[\\/]/i.test(systemRoot) ? systemRoot : "C:\\Windows", "System32", "taskkill.exe");
}

async function terminateExpandedWindowsProcessTree(child: ChildProcess): Promise<boolean> {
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

export function isWritableGeminiBashWorkspace(config: WorkspaceConfig, workspace: Workspace): boolean {
  return config.writeMode === "workspace" && config.allowedRoots.includes(workspace.root) &&
    config.geminiWritableRoots?.includes(workspace.root) === true;
}

function assertExpandedBashWorkspace(config: WorkspaceConfig, workspace: Workspace): void {
  if (!isWritableGeminiBashWorkspace(config, workspace)) {
    throw new WorkspaceError("Gemini Bash requires an exact registered workspace with write access.");
  }
}

export function workspaceAllowsFullGeminiBash(config: WorkspaceConfig, workspace: Workspace): boolean {
  return config.geminiProfile && config.geminiSharedRoute === true && config.bashMode === "safe" && config.geminiBashScope === "workspace" &&
    config.geminiBashFullRoots?.includes(workspace.root) === true && isWritableGeminiBashWorkspace(config, workspace);
}

export function isMacSharedWorkspaceBash(config: WorkspaceConfig): boolean {
  return process.platform === "darwin" && config.geminiSharedRoute === true && isExpandedGeminiBash(config) &&
    config.geminiBashScope === "workspace";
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
    // Check the directory the child actually entered, before any project code runs.
    args = ["--noprofile", "--norc", "-c", MAC_BASH_BATCH_PRELUDE, "future-worker-bash-batch", `${directory.dev}:${directory.ino}`, command];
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
