import { spawn } from "node:child_process";
import { constants } from "node:fs";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { WorkspaceError } from "./guard.js";

const MAX_ACTIVE_SEARCHES = 4;
const SEARCH_TIMEOUT_MS = 5_000;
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

function writableByOthers(info: { uid: number; mode: number }): boolean {
  if (process.platform === "win32") return false;
  return Boolean(info.mode & 0o022) && !(info.uid === 0 && (info.mode & 0o1000));
}

async function operatorRipgrep(roots: readonly string[]): Promise<string> {
  const configured = process.env.FUTURE_WORKER_RIPGREP ?? process.env.CODEXPRO_GEMINI_RIPGREP;
  const binName = process.platform === "win32" ? "rg.exe" : "rg";
  const candidates = configured === undefined
    ? (process.env.PATH ?? "").split(path.delimiter).filter(dir => path.isAbsolute(dir)).map(dir => path.join(dir, binName))
    : [configured];
  for (const candidate of candidates) {
    if (!path.isAbsolute(candidate) || insideRoots(candidate, roots)) continue;
    try {
      const executable = await fsp.realpath(candidate);
      const parent = await fsp.realpath(path.dirname(candidate));
      if (insideRoots(executable, roots) || insideRoots(parent, roots)) continue;
      const info = await fsp.stat(executable);
      if (!info.isFile()) continue;
      if (process.platform !== "win32") {
        if ((info.uid !== 0 && info.uid !== process.getuid?.()) || (info.mode & 0o022)) continue;
        const directories = new Set([parent, path.dirname(executable)]);
        for (const directory of directories) {
          if (path.dirname(directory) !== directory) directories.add(path.dirname(directory));
        }
        for (const directory of directories) {
          const stat = await fsp.stat(directory);
          if (writableByOthers(stat)) throw new Error("untrusted executable directory");
        }
      }
      await fsp.access(executable, constants.X_OK);
      return executable;
    } catch {
      // Try the next operator PATH entry.
    }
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
    if (insideRoots(parent, roots) || writableByOthers(await fsp.stat(parent))) {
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

type Match = { snapshot: string; line: number; text: string };
type Limit = "matches" | "output" | "time";
type Result = { matches: Match[]; limit?: Limit; scannedFiles: number | null; scannedBytes: number | null };

export function searchGuardedRipgrep(runner: GuardedRipgrep, pattern: string, maxResults: number, maxOutputBytes: number): Promise<Result> {
  if (runner.signal.aborted) return Promise.resolve({ matches: [], limit: "time", scannedFiles: 0, scannedBytes: 0 });
  const args = [
    "--no-config", "--engine=default", "--no-follow", "--no-ignore", "--sort=path", "--crlf", "--encoding=none",
    "--regex-size-limit=1M", "--dfa-size-limit=2M", "--json", "-e", pattern, "--", "."
  ];
  return new Promise((resolve, reject) => {
    const child = spawn(runner.executable, args, {
      cwd: runner.directory,
      env: { NO_COLOR: "1" },
      stdio: ["ignore", "pipe", "ignore"],
      windowsHide: true
    });
    const matches: Match[] = [];
    let limit: Limit | undefined;
    let malformed = false;
    let bytes = 0;
    let scannedFiles: number | null = null;
    let scannedBytes: number | null = null;
    let remainder: Buffer = Buffer.alloc(0);
    const stop = (reason: Limit) => {
      limit = reason;
      child.kill("SIGKILL");
    };
    const abort = () => { if (!limit && !malformed) stop("time"); };
    runner.signal.addEventListener("abort", abort, { once: true });
    if (runner.signal.aborted) abort();
    child.stdout.on("data", (chunk: Buffer) => {
      if (limit || malformed) return;
      const available = maxOutputBytes - bytes;
      const input = Buffer.concat([remainder, chunk.subarray(0, available)]);
      bytes += Math.min(available, chunk.length);
      let start = 0;
      try {
        for (let end = input.indexOf(10, start); end >= 0; end = input.indexOf(10, start)) {
          const row = JSON.parse(input.toString("utf8", start, end));
          start = end + 1;
          if (row.type === "summary") {
            const stats = row.data?.stats;
            if (Number.isSafeInteger(stats?.searches)) scannedFiles = stats.searches;
            if (Number.isSafeInteger(stats?.bytes_searched)) scannedBytes = stats.bytes_searched;
            continue;
          }
          if (row.type !== "match") continue;
          const filename = row.data?.path?.text;
          const line = row.data?.line_number;
          const contents = row.data?.lines;
          if (typeof filename !== "string" || !Number.isSafeInteger(line) || line < 1) throw new Error();
          const text = typeof contents?.text === "string" ? contents.text :
            typeof contents?.bytes === "string" ? Buffer.from(contents.bytes, "base64").toString("utf8") : undefined;
          if (text === undefined) throw new Error();
          if (matches.length >= maxResults) {
            stop("matches");
            return;
          }
          matches.push({ snapshot: filename.replace(/^\.[\\/]/, ""), line, text: text.replace(/\r?\n$/, "") });
        }
      } catch {
        malformed = true;
        child.kill("SIGKILL");
        return;
      }
      remainder = input.subarray(start);
      if (chunk.length > available) stop("output");
    });
    child.once("error", () => reject(new WorkspaceError("Could not start ripgrep. Use regex=false for literal search.")));
    child.once("close", code => {
      runner.signal.removeEventListener("abort", abort);
      if (malformed || (!limit && remainder.length)) {
        reject(new WorkspaceError("Ripgrep returned an invalid search response."));
      } else if (limit || code === 0 || code === 1) {
        resolve({ matches, limit, scannedFiles, scannedBytes });
      } else {
        reject(new WorkspaceError("Ripgrep could not complete the search with its default regex engine. Check the pattern syntax and complexity, or use regex=false."));
      }
    });
  });
}
