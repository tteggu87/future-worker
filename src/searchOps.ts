import { constants, type Stats } from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";
import { spawn } from "node:child_process";
import { readScanLimit, type WorkspaceConfig } from "./config.js";
import { explorationIgnoreGlobs, isExplorationNoisePath } from "./exploreIgnore.js";
import { sameFileVersion } from "./fileImages.js";
import { parsePositions, positionArgs, searchGuardedRipgrep, withGuardedRipgrep, type GuardedRipgrep } from "./guardedRipgrep.js";
import type { Workspace } from "./guard.js";
import { WorkspaceError, PathGuard } from "./guard.js";
import { listFiles } from "./fsOps.js";
import { readBoundedText } from "./readPreview.js";
import { redactSensitiveText } from "./redact.js";
import { DEFAULT_ANALYSIS_LIMITS, searchWorkspaceStructured, type AnalysisSearchIntent, type StructuredSearchResult } from "./analysis/index.js";

export interface SearchOptions {
  query: string;
  regex: boolean;
  root?: string;
  glob?: string;
  includeHidden: boolean;
  includeIgnored?: boolean;
  maxResults: number;
  intent?: AnalysisSearchIntent;
  symbol?: string;
  includeTests?: boolean;
}

export interface SearchCoverage {
  scannedFiles: number | null;
  scannedBytes: number | null;
  fileLimit: number | null;
  byteLimit: number | null;
  fileByteLimit: number;
  reasons: Array<"files" | "bytes" | "matches" | "output" | "file_bytes" | "unreadable" | "binary" | "filtered" | "time">;
  preparedFiles?: number;
  preparedBytes?: number;
  skipped?: {
    oversizedFiles?: number;
    unreadableFiles?: number;
    unreadableDirectories?: number;
    binaryFiles?: number;
    filteredFiles?: number;
  };
}

export interface SearchResult {
  text: string;
  matches: Array<{ path: string; line: number; text: string }>;
  truncated: boolean;
  used: "ripgrep" | "node";
  coverage?: SearchCoverage;
  analysis?: StructuredSearchResult;
}

export interface SearchBackendStatus {
  backend: "ripgrep" | "node";
  ripgrep_available: boolean;
  ripgrep_path?: string;
  ripgrep_version?: string;
  reason?: string;
}

function commandExists(command: string): Promise<boolean> {
  return new Promise((resolve) => {
    const child = process.platform === "win32"
      ? spawn("where", [command], { stdio: "ignore", shell: false })
      : spawn("/bin/sh", ["-c", `command -v ${command} >/dev/null 2>&1`], { stdio: "ignore" });
    child.on("close", (code) => resolve(code === 0));
    child.on("error", () => resolve(false));
  });
}

function commandPath(command: string): Promise<string | undefined> {
  return new Promise((resolve) => {
    const child = process.platform === "win32"
      ? spawn("where", [command], { stdio: ["ignore", "pipe", "ignore"], shell: false })
      : spawn("/bin/sh", ["-c", `command -v ${command}`], { stdio: ["ignore", "pipe", "ignore"] });
    let output = "";
    child.stdout?.on("data", (chunk) => { output += String(chunk); });
    child.on("close", (code) => resolve(code === 0 ? output.split(/\r?\n/).find(Boolean)?.trim() : undefined));
    child.on("error", () => resolve(undefined));
  });
}

function commandVersion(command: string): Promise<string | undefined> {
  return new Promise((resolve) => {
    const child = spawn(command, ["--version"], { stdio: ["ignore", "pipe", "ignore"], shell: false });
    let output = "";
    child.stdout?.on("data", (chunk) => { output += String(chunk); });
    child.on("close", (code) => resolve(code === 0 ? output.split(/\r?\n/).find(Boolean)?.trim() : undefined));
    child.on("error", () => resolve(undefined));
  });
}

export async function searchBackendStatus(): Promise<SearchBackendStatus> {
  const available = await commandExists("rg");
  if (!available) {
    return {
      backend: "node",
      ripgrep_available: false,
      reason: "ripgrep is unavailable; using the bounded Node fallback."
    };
  }
  const ripgrepPath = await commandPath("rg");
  const ripgrepVersion = await commandVersion(ripgrepPath ?? "rg");
  return {
    backend: "ripgrep",
    ripgrep_available: true,
    ...(ripgrepPath ? { ripgrep_path: ripgrepPath } : {}),
    ...(ripgrepVersion ? { ripgrep_version: ripgrepVersion } : {})
  };
}

// Mask before selecting any lines. Keep a cursor rather than splitting an
// entire large file into an array of strings. ripgrep reports UTF-8 columns.
function excerpts(source: string, options: SearchOptions) {
  const safe = redactSensitiveText(source);
  let current = 1, offset = 0;
  return (line: number, column = 1) => {
    if (line < current) { current = 1; offset = 0; }
    while (current < line) {
      const end = safe.indexOf("\n", offset);
      if (end < 0) return "";
      offset = end + 1;
      current++;
    }
    const end = safe.indexOf("\n", offset);
    const value = safe.slice(offset, end < 0 ? undefined : end).replace(/\r$/, "");
    if (value.length <= 400) return value;
    const literal = options.regex ? -1 : value.indexOf(options.query);
    const hit = literal >= 0 ? literal : Buffer.from(value).subarray(0, column - 1).toString("utf8").length;
    let first = Math.max(0, Math.min(hit - 120, value.length - 400));
    let last = first + 400;
    if (first && /[\uDC00-\uDFFF]/.test(value[first])) first--;
    if (last < value.length && /[\uDC00-\uDFFF]/.test(value[last])) last++;
    return (first ? "…" : "") + value.slice(first, last) + (last < value.length ? "…" : "");
  };
}

// Position records may be much smaller than the excerpts they address.
// Charge the returned snippets as well as the ripgrep pipe.
function limitExcerpts(matches: SearchResult["matches"], budget: number): boolean {
  for (const [index, match] of matches.entries()) {
    budget -= Buffer.byteLength(`${match.path}:${match.line}: ${match.text}\n`);
    if (budget < 0) {
      matches.length = index;
      return true;
    }
  }
  return false;
}

export function readHint(matches: SearchResult["matches"]) {
  return matches.length ? "\nFor surrounding lines use read with the matching path and around_line set to the line number." : "";
}

async function runRipgrep(config: WorkspaceConfig, guard: PathGuard, workspace: Workspace, options: SearchOptions): Promise<SearchResult> {
  const target = guard.resolve(workspace, options.root ?? ".");
  const info = await fsp.stat(target.absPath);
  const fileByteLimit = config.maxReadScanBytes ?? readScanLimit();
  const coverage: SearchCoverage = { scannedFiles: null, scannedBytes: null, fileLimit: null, byteLimit: null, fileByteLimit, reasons: [] };
  if (info.isFile() && info.size > fileByteLimit) {
    return {
      text: `Selected file not searched: it exceeds the ${fileByteLimit}-byte per-file limit.`,
      matches: [], truncated: true, used: "ripgrep",
      coverage: { ...coverage, scannedFiles: 0, scannedBytes: 0, reasons: ["file_bytes"], skipped: { oversizedFiles: 1 } }
    };
  }
  if (!info.isFile() && !info.isDirectory()) throw new WorkspaceError("Search target is not a regular file or directory.");
  const args = [...positionArgs, "--max-count", String(options.maxResults + 1), "--max-filesize", String(fileByteLimit)];
  if (!options.regex) args.push("--fixed-strings");
  if (options.includeHidden) args.push("--hidden");
  for (const glob of config.blockedGlobs) args.push("-g", `!${glob}`);
  if (options.glob) args.push("-g", options.glob);
  if (!options.includeIgnored) {
    for (const glob of explorationIgnoreGlobs(target.relPath)) args.push("-g", glob);
  }
  args.push("-e", options.query, "--", target.absPath);

  const { stdout, outputLimited } = await new Promise<{ stdout: string; outputLimited: boolean }>((resolve, reject) => {
    const env = config.geminiProfile
      ? { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, NO_COLOR: "1" }
      : { ...process.env, NO_COLOR: "1" };
    const child = spawn("rg", args, { cwd: workspace.root, env, windowsHide: true });
    let stdout = "";
    let stderr = "";
    let outputLimited = false;
    child.stdout.setEncoding("utf8").on("data", (chunk: string) => {
      if (outputLimited) return;
      stdout += chunk;
      if (Buffer.byteLength(stdout, "utf8") > config.maxOutputBytes) {
        stdout = Buffer.from(stdout).subarray(0, config.maxOutputBytes).toString("utf8");
        outputLimited = true;
        child.kill("SIGTERM");
      }
    });
    child.stderr.on("data", (chunk) => { stderr += String(chunk); });
    child.on("error", reject);
    child.on("close", (code) => {
      if (code === null && !outputLimited) {
        reject(new WorkspaceError("Ripgrep exited before completing the search."));
        return;
      }
      if (code && code > 1) {
        reject(new WorkspaceError(stderr.trim() || `ripgrep failed with exit code ${code}`));
        return;
      }
      resolve({ stdout, outputLimited });
    });
  });
  const positions = parsePositions(stdout, outputLimited ? "output" : undefined);
  coverage.scannedFiles = positions.scannedFiles;
  coverage.scannedBytes = positions.scannedBytes;
  const matches: SearchResult["matches"] = [];
  let visibleMatches = 0;
  let previous = "";
  let excerpt: ReturnType<typeof excerpts> | undefined;
  let unreadable = 0;
  const budget = { remaining: config.analysisLimits?.maxScannedBytes ?? DEFAULT_ANALYSIS_LIMITS.maxScannedBytes };
  for (const match of positions.matches) {
    const absPath = path.resolve(match.snapshot);
    const rel = path.relative(workspace.root, absPath).split(path.sep).join("/");
    if (rel.startsWith("..") || guard.isBlockedRelativePath(rel)) continue;
    const fromSearchRoot = path.relative(target.absPath, absPath).split(path.sep).join("/");
    if (!options.includeIgnored && isExplorationNoisePath(fromSearchRoot)) continue;
    if (matches.length >= options.maxResults) { visibleMatches++; break; }
    if (previous !== rel) {
      previous = rel;
      excerpt = undefined;
      try {
        const resolved = guard.resolve(workspace, rel);
        const input = await readBoundedText(guard, workspace, resolved.absPath, rel, fileByteLimit, budget);
        excerpt = excerpts(input.text, options);
      } catch { unreadable++; }
    }
    if (!excerpt) continue;
    matches.push({ path: rel, line: match.line, text: excerpt(match.line, match.column) });
    visibleMatches++;
  }
  if (unreadable) {
    coverage.reasons.push("unreadable");
    coverage.skipped = { unreadableFiles: unreadable };
  }
  const matchLimitReached = visibleMatches > matches.length;
  const snippetsLimited = limitExcerpts(matches, config.maxOutputBytes);
  if (outputLimited || snippetsLimited) coverage.reasons.push("output");
  if (matchLimitReached) coverage.reasons.push("matches");
  const excluded = info.isFile() && coverage.scannedFiles === 0 && !outputLimited;
  if (excluded) {
    coverage.reasons.push("filtered");
    coverage.skipped = { filteredFiles: 1 };
  }
  const truncated = coverage.reasons.length > 0;
  let text = matches.map((m) => `${m.path}:${m.line}: ${m.text}`).join("\n") ||
    (excluded ? "Selected file not searched after applying the search filters." :
      truncated ? "No matches within scan budget." : "No matches in the files searched by ripgrep.");
  if (outputLimited || snippetsLimited || matchLimitReached) {
    const limit = outputLimited || snippetsLimited ? `the ${config.maxOutputBytes}-byte output limit` : `the ${options.maxResults}-result limit`;
    text += `\nSearch reached ${limit}. Retry with a narrower path or glob.`;
  } else if (!matches.length && !excluded) {
    text += `\nSearch applies text detection, filters, and a ${fileByteLimit}-byte per-file limit.`;
  }
  if (unreadable) text += "\nSome matches could not be previewed within the scan policy. Retry with a narrower path.";
  return { text: text + readHint(matches), matches, truncated, used: "ripgrep", coverage };
}

async function runBoundedSearch(config: WorkspaceConfig, guard: PathGuard, workspace: Workspace, options: SearchOptions, regex?: GuardedRipgrep): Promise<SearchResult> {
  const analysisLimits = config.analysisLimits ?? DEFAULT_ANALYSIS_LIMITS;
  const fileLimit = Math.min(20_000, analysisLimits.maxInventoryFiles);
  const byteLimit = regex ? Math.min(64 * 1024 * 1024, analysisLimits.maxScannedBytes) :
    config.geminiWritableRoots ? analysisLimits.maxScannedBytes : null;
  const selectedPath = options.root ? guard.resolve(workspace, options.root).relPath : undefined;
  let unreadableDirectories = 0;
  const files = await listFiles(guard, workspace, {
    root: options.root,
    glob: options.glob,
    includeHidden: options.includeHidden,
    excludeExplorationNoise: !options.includeIgnored,
    prioritizeExploration: true,
    onUnreadableDirectory: () => { unreadableDirectories++; },
    maxFiles: fileLimit + 1,
    signal: regex?.signal
  });
  const staged = new Map<string, { relative: string; state: Stats }>();
  const matches: Array<{ path: string; line: number; text: string }> = [];
  let visibleMatches = 0;
  const fileByteLimit = config.maxReadScanBytes ?? readScanLimit();
  const reasons: SearchCoverage["reasons"] = files.length > fileLimit ? ["files"] : [];
  let scannedFiles = 0;
  let scannedBytes = 0;
  let oversizedFiles = 0;
  let unreadableFiles = 0;
  let binaryFiles = 0;
  let nextPath: string | undefined;
  let regexCoverage: { scannedFiles: number | null; scannedBytes: number | null } | undefined;
  for (const rel of files.slice(0, fileLimit)) {
    if (regex?.signal.aborted || visibleMatches > options.maxResults) break;
    try {
      const resolved = guard.resolve(workspace, rel);
      const handle = await fsp.open(resolved.absPath, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
      let buffer: Buffer;
      let stat: Stats;
      try {
        stat = await handle.stat();
        guard.assertSingleLinkFile(stat);
        if (!stat.isFile()) { unreadableFiles++; continue; }
        if (stat.size > fileByteLimit) { oversizedFiles++; continue; }
        if (byteLimit !== null && scannedBytes + stat.size > byteLimit) {
          reasons.push("bytes");
          nextPath = resolved.relPath;
          break;
        }
        if (!sameFileVersion(stat, await fsp.lstat(guard.resolve(workspace, rel).absPath))) {
          unreadableFiles++; continue;
        }
        buffer = Buffer.allocUnsafe(stat.size);
        let offset = 0;
        while (offset < buffer.length && !regex?.signal.aborted) {
          const { bytesRead } = await handle.read(buffer, offset, buffer.length - offset, offset);
          if (bytesRead === 0) break;
          offset += bytesRead;
          scannedBytes += bytesRead;
        }
        if (regex?.signal.aborted) break;
        if (offset !== buffer.length || !sameFileVersion(stat, await handle.stat()) ||
            !sameFileVersion(stat, await fsp.lstat(guard.resolve(workspace, rel).absPath))) {
          unreadableFiles++; continue;
        }
      } finally {
        await handle.close();
      }
      if (buffer.includes(0)) {
        if (rel === selectedPath) binaryFiles++;
        continue;
      }
      if (regex) {
        const name = String(staged.size).padStart(5, "0");
        await fsp.writeFile(path.join(regex.directory, name), buffer, { flag: "wx", mode: 0o600 });
        staged.set(name, { relative: rel, state: stat });
        scannedFiles++;
        continue;
      }
      scannedFiles++;
      const source = buffer.toString("utf8");
      if (!source.includes(options.query) || options.query.includes("\n")) continue;
      const excerpt = excerpts(source, options);
      let number = 1, offset = 0;
      for (;;) {
        const hit = source.indexOf(options.query, offset);
        if (hit < 0) break;
        for (let i = offset; i < hit; i++) if (source.charCodeAt(i) === 10) number++;
        if (++visibleMatches > options.maxResults) break;
        matches.push({ path: rel, line: number, text: excerpt(number) });
        const end = source.indexOf("\n", hit);
        if (end < 0) break;
        number++;
        offset = end + 1;
      }
    } catch (error) {
      if (!(error instanceof WorkspaceError)) unreadableFiles++;
    }
  }
  if (regex) {
    const result = await searchGuardedRipgrep(regex, options.query, options.maxResults, config.maxOutputBytes);
    regexCoverage = { scannedFiles: result.scannedFiles, scannedBytes: result.scannedBytes };
    if (result.limit) reasons.push(result.limit);
    let previous = "";
    let excerpt: ReturnType<typeof excerpts> | undefined;
    for (const match of result.matches) {
      const origin = staged.get(match.snapshot);
      if (!origin) throw new WorkspaceError("Ripgrep returned a result outside its search snapshot.");
      if (match.snapshot !== previous) {
        previous = match.snapshot;
        excerpt = undefined;
        try {
          // Only operator-owned snapshots can supply excerpts. Recheck that
          // the source path is still allowed and describes the same file.
          const source = await fsp.readFile(path.join(regex.directory, match.snapshot), "utf8");
          if (sameFileVersion(origin.state, await fsp.lstat(guard.resolve(workspace, origin.relative).absPath))) {
            excerpt = excerpts(source, options);
          }
        } catch { /* A source path was removed or is no longer eligible. */ }
        if (!excerpt) unreadableFiles++;
      }
      if (excerpt) matches.push({ path: origin.relative, line: match.line, text: excerpt(match.line, match.column) });
    }
  } else if (visibleMatches > matches.length) {
    reasons.push("matches");
  }
  if (limitExcerpts(matches, config.maxOutputBytes) && !reasons.includes("output")) reasons.push("output");
  const limits = reasons.map((reason) => {
    if (reason === "files") return `${fileLimit}-file candidate limit`;
    if (reason === "bytes") return `${byteLimit}-byte limit before ${JSON.stringify(nextPath)}`;
    if (reason === "output") return `${config.maxOutputBytes}-byte search output limit`;
    if (reason === "time") return "ripgrep search deadline";
    return `${options.maxResults}-result limit`;
  });
  const notices: string[] = [];
  const skipped: NonNullable<SearchCoverage["skipped"]> = {};
  if (oversizedFiles > 0) {
    reasons.push("file_bytes");
    skipped.oversizedFiles = oversizedFiles;
    notices.push(`Skipped ${oversizedFiles} file${oversizedFiles === 1 ? "" : "s"} over the ${fileByteLimit}-byte per-file limit.`);
  }
  if (unreadableFiles || unreadableDirectories) {
    reasons.push("unreadable");
    if (unreadableFiles) skipped.unreadableFiles = unreadableFiles;
    if (unreadableDirectories) skipped.unreadableDirectories = unreadableDirectories;
    notices.push(`Unreadable inputs were skipped (${unreadableFiles} files and ${unreadableDirectories} directories).`);
  }
  if (binaryFiles) {
    reasons.push("binary");
    skipped.binaryFiles = binaryFiles;
    notices.push(`Skipped ${binaryFiles} binary file${binaryFiles === 1 ? "" : "s"}.`);
  }
  if (!files.length && !unreadableDirectories && options.root && !regex?.signal.aborted) {
    const target = guard.resolve(workspace, options.root);
    const stat = await fsp.stat(target.absPath);
    if (stat.isFile()) {
      reasons.push("filtered");
      skipped.filteredFiles = 1;
      notices.push("Selected file not searched after applying the search filters.");
    } else if (!stat.isDirectory()) {
      throw new WorkspaceError("Search target is not a regular file or directory.");
    }
  }
  const coverage: SearchCoverage = {
    scannedFiles, scannedBytes, fileLimit, byteLimit, fileByteLimit, reasons,
    ...(regexCoverage && { ...regexCoverage, preparedFiles: scannedFiles, preparedBytes: scannedBytes }),
    ...(notices.length ? { skipped } : {})
  };
  const truncated = reasons.length > 0;
  let text = matches.map((m) => `${m.path}:${m.line}: ${m.text}`).join("\n") ||
    (limits.length ? "No matches within scan budget." :
      truncated ? "No matches in the searched files. This search was incomplete." :
        files.length ? "No matches." : "No files matched the search scope and filters.");
  if (limits.length) {
    const work = regex ? `preparing ${scannedFiles} files and reading ${scannedBytes} bytes` :
      `scanning ${scannedFiles} files and ${scannedBytes} bytes`;
    text += `\nSearch reached the ${limits.join(", ")} after ${work}. Retry with a narrower path or glob.`;
  }
  if (notices.length) text += `\n${notices.join(" ")}`;
  return { text: text + readHint(matches), matches, truncated, used: regex ? "ripgrep" : "node", coverage };
}

export async function searchWorkspace(config: WorkspaceConfig, guard: PathGuard, workspace: Workspace, rawOptions: Partial<SearchOptions>): Promise<SearchResult> {
  const query = rawOptions.symbol?.toString() || rawOptions.query?.toString() || "";
  if (!query) throw new WorkspaceError("query is required.");
  const maxSearchResults = config.maxSearchResults ?? 200;
  const options: SearchOptions = {
    query,
    regex: Boolean(rawOptions.regex),
    root: rawOptions.root,
    glob: rawOptions.glob,
    includeHidden: Boolean(rawOptions.includeHidden),
    includeIgnored: rawOptions.includeIgnored,
    maxResults: Math.max(1, Math.min(rawOptions.maxResults ?? maxSearchResults, maxSearchResults)),
    intent: rawOptions.intent,
    symbol: rawOptions.symbol,
    includeTests: rawOptions.includeTests
  };
  const sharedGemini = config.geminiWritableRoots !== undefined;
  let lexical: SearchResult;
  if (sharedGemini && options.regex) {
    lexical = await withGuardedRipgrep(config.allowedRoots, options.query, runner =>
      runBoundedSearch(config, guard, workspace, options, runner));
  } else if (!sharedGemini && (await searchBackendStatus()).ripgrep_available) {
    lexical = await runRipgrep(config, guard, workspace, options);
  } else if (options.regex) {
    throw new WorkspaceError("regex search requires ripgrep. Install rg or retry with regex=false.");
  } else {
    lexical = await runBoundedSearch(config, guard, workspace, options);
  }
  const structuredRequested = rawOptions.intent !== undefined || rawOptions.symbol !== undefined || rawOptions.includeTests !== undefined;
  if (!structuredRequested) return lexical;
  const analysisEnabled = config.analysisEnabled !== false;
  if (!analysisEnabled || (sharedGemini && options.regex)) {
    const warnings = [analysisEnabled
      ? "Grouped results are unavailable for regular expression searches. Lexical regex matching used the guarded ripgrep backend."
      : "Repository analysis is disabled by configuration."];
    lexical.analysis = {
      schemaVersion: 1,
      status: analysisEnabled ? "lexical_fallback" : "disabled",
      query,
      intent: rawOptions.intent && rawOptions.intent !== "auto" ? rawOptions.intent : "text",
      groups: { definitions: [], references: [], tests: [], configuration: [], documentation: [], other: [] },
      matches: [],
      coverage: { inventoryFiles: 0, analyzedFiles: 0, scannedBytes: 0, symbolCount: 0, relationshipCount: 0, truncated: true, warnings },
      warnings,
      cache: { hit: false, key: analysisEnabled ? "lexical-only" : "disabled" }
    };
    return lexical;
  }
  try {
    lexical.analysis = await searchWorkspaceStructured(config, guard, workspace, {
      query,
      intent: rawOptions.intent ?? "auto",
      includeTests: Boolean(rawOptions.includeTests),
      regex: Boolean(rawOptions.regex),
      root: options.root,
      includeIgnored: options.includeIgnored,
      maxResults: options.maxResults
    });
  } catch (error) {
    lexical.analysis = {
      schemaVersion: 1,
      status: "error",
      query,
      intent: rawOptions.intent && rawOptions.intent !== "auto" ? rawOptions.intent : "text",
      groups: { definitions: [], references: [], tests: [], configuration: [], documentation: [], other: [] },
      matches: [],
      coverage: { inventoryFiles: 0, analyzedFiles: 0, scannedBytes: 0, symbolCount: 0, relationshipCount: 0, truncated: true, warnings: [] },
      warnings: [`Repository analysis unavailable: ${redactSensitiveText(error instanceof Error ? error.message : String(error))}`],
      cache: { hit: false, key: "unavailable" }
    };
  }
  return lexical;
}
