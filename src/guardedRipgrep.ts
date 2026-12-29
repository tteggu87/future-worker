import { spawn } from "node:child_process";
import { constants } from "node:fs";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { COMPAT_ENV, resolveCompatEnv } from "./compat.js";
import { WorkspaceError } from "./guard.js";

const MAX_ACTIVE_SEARCHES = 4;
const SEARCH_TIMEOUT_MS = 5_000;
const MAX_SYMLINK_HOPS = 40;
let activeSearches = 0;

export type GuardedRipgrep = {
  executable: string;
  directory: string;
  signal: AbortSignal;
};

function insideRoots(filename: string, roots: readonly string[]): boolean {
  return roots.some(root => {
    const relative = path.relative(root, filename);
    return !path.isAbsolute(relative) && relative !== ".." && !relative.startsWith(".." + path.sep);
  });
}

async function canonicalWorkspaceRoots(roots: readonly string[]): Promise<string[]> {
  const resolved = new Set<string>();
  for (const root of roots) {
    resolved.add(path.resolve(root));
    try {
      resolved.add(await fsp.realpath(root));
    } catch {
      // Retain the normalized path if canonicalization fails.
    }
  }
  return [...resolved];
}

function nonEmptyEnv(value: string | undefined): string | undefined {
  if (value === undefined) return undefined;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

const MACOS_ADMIN_GID = 80;

export interface PosixTrustContext {
  platform?: NodeJS.Platform;
  uid?: number;
}

function writableByOthers(info: { uid: number; mode: number }): boolean {
  if (process.platform === "win32") return false;
  return Boolean(info.mode & 0o022) && !(info.uid === 0 && (info.mode & 0o1000));
}

function isTrustedMacAdminGroupWrite(
  info: { uid: number; gid: number; mode: number },
  context: PosixTrustContext = {}
): boolean {
  const platform = context.platform ?? process.platform;
  if (platform !== "darwin") return false;
  if ((info.mode & 0o002) !== 0) return false;
  const currentUid = context.uid ?? process.getuid?.();
  const trustedOwner = info.uid === 0 || (currentUid !== undefined && info.uid === currentUid);
  const trustedGroup = info.gid === 0 || info.gid === MACOS_ADMIN_GID;
  return trustedOwner && trustedGroup;
}

export function isTrustedRipgrepExecutable(
  info: { uid: number; gid: number; mode: number },
  context: PosixTrustContext = {}
): boolean {
  const platform = context.platform ?? process.platform;
  if (platform === "win32") return true;
  const currentUid = context.uid ?? process.getuid?.();
  if (info.uid !== 0 && (currentUid === undefined || info.uid !== currentUid)) return false;
  return (info.mode & 0o022) === 0;
}

export function isTrustedRipgrepDirectory(
  info: { uid: number; gid: number; mode: number },
  context: PosixTrustContext = {}
): boolean {
  const platform = context.platform ?? process.platform;
  if (platform === "win32") return true;
  if ((info.mode & 0o022) === 0) return true;
  if (info.uid === 0 && (info.mode & 0o1000) !== 0) return true;
  return isTrustedMacAdminGroupWrite(info, context);
}

type CandidateResolution =
  | { ok: true; executable: string }
  | { ok: false; reason: "missing" | "workspace" | "untrusted" };

async function resolveTrustedRipgrepCandidate(
  candidate: string,
  roots: readonly string[]
): Promise<CandidateResolution> {
  const normalized = path.resolve(candidate);
  if (insideRoots(normalized, roots)) {
    return { ok: false, reason: "workspace" };
  }

  // Ensure an executable regular file exists before attributing trust failures.
  try {
    const targetStat = await fsp.stat(normalized);
    if (!targetStat.isFile()) return { ok: false, reason: "missing" };
    await fsp.access(normalized, constants.X_OK);
  } catch {
    return { ok: false, reason: "missing" };
  }

  const checkedDirs = new Set<string>();
  const checkDirectory = async (dir: string, stat?: { uid: number; gid: number; mode: number }): Promise<"ok" | "workspace" | "untrusted"> => {
    if (insideRoots(dir, roots)) return "workspace";
    if (process.platform === "win32" || checkedDirs.has(dir)) return "ok";
    const info = stat ?? await fsp.lstat(dir);
    if (!isTrustedRipgrepDirectory(info)) return "untrusted";
    checkedDirs.add(dir);
    return "ok";
  };

  let resolved = path.parse(normalized).root;
  let segments = normalized.slice(resolved.length).split(path.sep).filter(Boolean);
  let hops = 0;

  const rootCheck = await checkDirectory(resolved);
  if (rootCheck !== "ok") return { ok: false, reason: rootCheck };

  try {
    while (segments.length > 0) {
      const segment = segments.shift()!;
      if (segment === ".") continue;
      if (segment === "..") {
        resolved = path.dirname(resolved);
        continue;
      }
      const next = path.join(resolved, segment);
      if (insideRoots(next, roots)) return { ok: false, reason: "workspace" };
      const linfo = await fsp.lstat(next);
      if (linfo.isSymbolicLink()) {
        hops += 1;
        if (hops > MAX_SYMLINK_HOPS) return { ok: false, reason: "missing" };
        const linkTarget = await fsp.readlink(next);
        const expanded = path.isAbsolute(linkTarget)
          ? path.resolve(linkTarget)
          : path.resolve(resolved, linkTarget);
        if (insideRoots(expanded, roots)) return { ok: false, reason: "workspace" };
        const expandedRoot = path.parse(expanded).root;
        const expandedRootCheck = await checkDirectory(expandedRoot);
        if (expandedRootCheck !== "ok") return { ok: false, reason: expandedRootCheck };
        resolved = expandedRoot;
        segments = [...expanded.slice(expandedRoot.length).split(path.sep).filter(Boolean), ...segments];
        continue;
      }
      if (segments.length > 0) {
        if (!linfo.isDirectory()) return { ok: false, reason: "missing" };
        const dirCheck = await checkDirectory(next, linfo);
        if (dirCheck !== "ok") return { ok: false, reason: dirCheck };
        resolved = next;
        continue;
      }
      if (!linfo.isFile()) return { ok: false, reason: "missing" };
      await fsp.access(next, constants.X_OK);
      if (process.platform !== "win32" && !isTrustedRipgrepExecutable(linfo)) {
        return { ok: false, reason: "untrusted" };
      }
      resolved = next;
    }

    const finalExecutable = await fsp.realpath(normalized);
    const finalParent = await fsp.realpath(path.dirname(normalized));
    if (insideRoots(finalExecutable, roots) || insideRoots(finalParent, roots)) {
      return { ok: false, reason: "workspace" };
    }
    if (finalExecutable !== resolved) {
      return { ok: false, reason: "untrusted" };
    }
    return { ok: true, executable: finalExecutable };
  } catch {
    return { ok: false, reason: "missing" };
  }
}

async function operatorRipgrep(roots: readonly string[]): Promise<string> {
  const configured = resolveCompatEnv(COMPAT_ENV.RIPGREP.primary, COMPAT_ENV.RIPGREP.legacy, { trim: true });
  const binName = process.platform === "win32" ? "rg.exe" : "rg";
  const canonicalRoots = await canonicalWorkspaceRoots(roots);

  if (configured !== undefined) {
    if (!path.isAbsolute(configured)) {
      throw new WorkspaceError(
        "FUTURE_WORKER_RIPGREP must be an absolute path to a trusted ripgrep (rg) executable, or unset it to search PATH."
      );
    }
    const result = await resolveTrustedRipgrepCandidate(configured, canonicalRoots);
    if (result.ok) return result.executable;
    if (result.reason === "workspace") {
      throw new WorkspaceError(
        "Configured ripgrep (rg) path must be outside registered workspaces. Set FUTURE_WORKER_RIPGREP to a trusted binary or use regex=false for literal search."
      );
    }
    if (result.reason === "untrusted") {
      throw new WorkspaceError(
        "Found ripgrep (rg), but rejected it because the executable or a parent directory has untrusted ownership or write permissions. Fix permissions, set FUTURE_WORKER_RIPGREP to a trusted binary, or use regex=false for literal search."
      );
    }
    throw new WorkspaceError("Regex search requires ripgrep (rg) on PATH or FUTURE_WORKER_RIPGREP. Use regex=false for literal search.");
  }

  const candidates = (process.env.PATH ?? "")
    .split(path.delimiter)
    .filter(dir => path.isAbsolute(dir))
    .map(dir => path.join(dir, binName));

  let rejectedUntrusted = false;
  let rejectedWorkspace = false;
  for (const candidate of candidates) {
    const result = await resolveTrustedRipgrepCandidate(candidate, canonicalRoots);
    if (result.ok) return result.executable;
    if (result.reason === "untrusted") rejectedUntrusted = true;
    else if (result.reason === "workspace") rejectedWorkspace = true;
  }
  if (rejectedUntrusted) {
    throw new WorkspaceError(
      "Found ripgrep (rg), but rejected it because the executable or a parent directory has untrusted ownership or write permissions. Fix permissions, set FUTURE_WORKER_RIPGREP to a trusted binary, or use regex=false for literal search."
    );
  }
  if (rejectedWorkspace) {
    throw new WorkspaceError(
      "Found ripgrep (rg), but rejected it because it resolves inside a registered workspace. Install a trusted ripgrep outside workspaces or use regex=false for literal search."
    );
  }
  throw new WorkspaceError("Regex search requires ripgrep (rg) on PATH or FUTURE_WORKER_RIPGREP. Use regex=false for literal search.");
}

export async function withGuardedRipgrep<T>(roots: readonly string[], query: string, run: (runner: GuardedRipgrep) => Promise<T>): Promise<T> {
  if (Buffer.byteLength(query) > 4_096 || query.includes("\0")) {
    throw new WorkspaceError("Regex patterns must be at most 4096 UTF-8 bytes and cannot contain NUL.");
  }
  if (activeSearches >= MAX_ACTIVE_SEARCHES) throw new WorkspaceError("Regex search is busy. Retry shortly.");
  activeSearches++;
  try {
    const executable = await operatorRipgrep(roots);
    const parent = await fsp.realpath(os.tmpdir());
    const canonicalRoots = await canonicalWorkspaceRoots(roots);
    if (insideRoots(parent, canonicalRoots) || writableByOthers(await fsp.stat(parent))) {
      throw new WorkspaceError("Regex search requires a private temporary directory outside registered workspaces.");
    }
    const directory = await fsp.mkdtemp(path.join(parent, "future-worker-rg-"));
    try {
      return await run({ executable, directory, signal: AbortSignal.timeout(SEARCH_TIMEOUT_MS) });
    } finally {
      await fsp.rm(directory, { recursive: true, force: true });
    }
  } finally {
    activeSearches--;
  }
}

// Request positions, not whole lines. A single minified line can be larger
// than the entire output budget. Retrieve excerpts from guarded source below.
export const positionArgs = [
  "--no-config", "--with-filename", "--null", "--line-number", "--column",
  "--max-columns=1", "--no-heading", "--color=never", "--stats"
];
export type SearchPosition = { snapshot: string; line: number; column: number };
type Limit = "matches" | "output" | "time";
type Result = { matches: SearchPosition[]; limit?: Limit; scannedFiles: number | null; scannedBytes: number | null };

export function parsePositions(output: string, limit?: Limit): Result {
  const matches: SearchPosition[] = [];
  let start = 0;
  while (start < output.length) {
    // The NUL terminates the file name even when it contains a newline or colon.
    const nul = output.indexOf("\0", start);
    if (nul < 0) break;
    const end = output.indexOf("\n", nul + 1);
    if (end < 0) break;
    const fields = /^(\d+):(\d+):/.exec(output.slice(nul + 1, end));
    if (!fields) throw new WorkspaceError("Ripgrep returned invalid search coordinates.");
    matches.push({ snapshot: output.slice(start, nul).replace(/^\.[\\/]/, ""), line: Number(fields[1]), column: Number(fields[2]) });
    start = end + 1;
  }
  const stats = limit ? "" : output.slice(start);
  const files = /^(\d+) files searched\r?$/m.exec(stats);
  const bytes = /^(\d+) bytes searched\r?$/m.exec(stats);
  if (!limit && (!files || !bytes)) throw new WorkspaceError("Ripgrep returned an incomplete search response.");
  return { matches, limit, scannedFiles: files ? Number(files[1]) : null, scannedBytes: bytes ? Number(bytes[1]) : null };
}

export function searchGuardedRipgrep(runner: GuardedRipgrep, pattern: string, maxResults: number, maxOutputBytes: number): Promise<Result> {
  if (runner.signal.aborted) return Promise.resolve({ matches: [], limit: "time", scannedFiles: 0, scannedBytes: 0 });
  const args = [
    ...positionArgs, "--engine=default", "--no-follow", "--no-ignore", "--sort=path", "--crlf", "--encoding=none",
    "--regex-size-limit=1M", "--dfa-size-limit=2M", "-e", pattern, "--", "."
  ];
  return new Promise((resolve, reject) => {
    const child = spawn(runner.executable, args, {
      cwd: runner.directory,
      env: { NO_COLOR: "1" },
      stdio: ["ignore", "pipe", "ignore"],
      windowsHide: true
    });
    const chunks: Buffer[] = [];
    let bytes = 0;
    let limit: Limit | undefined;
    const stop = (reason: Limit) => {
      if (limit) return;
      limit = reason;
      child.kill("SIGKILL");
    };
    const abort = () => stop("time");
    runner.signal.addEventListener("abort", abort, { once: true });
    if (runner.signal.aborted) abort();
    child.stdout.on("data", (chunk: Buffer) => {
      if (limit) return;
      const available = maxOutputBytes - bytes;
      chunks.push(chunk.subarray(0, available));
      bytes += chunk.length;
      if (chunk.length > available) stop("output");
    });
    child.once("error", () => reject(new WorkspaceError("Could not start ripgrep. Use regex=false for literal search.")));
    child.once("close", code => {
      runner.signal.removeEventListener("abort", abort);
      if (limit || code === 0 || code === 1) {
        try {
          const result = parsePositions(Buffer.concat(chunks).toString("utf8"), limit);
          if (result.matches.length > maxResults) {
            result.matches.length = maxResults;
            result.limit = "matches";
            result.scannedBytes = result.scannedFiles = null;
          }
          resolve(result);
        } catch (error) { reject(error); }
      } else {
        reject(new WorkspaceError("Ripgrep could not complete the search with its default regex engine. Check the pattern syntax and complexity, or use regex=false."));
      }
    });
  });
}
