import { constants, type Stats } from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";
import { spawn } from "node:child_process";
import type { WorkspaceConfig } from "./config.js";
import { explorationIgnoreGlobs, isExplorationNoisePath } from "./exploreIgnore.js";
import { sameFileVersion } from "./fileImages.js";
import { searchGuardedRipgrep, withGuardedRipgrep, type GuardedRipgrep } from "./guardedRipgrep.js";
import type { Workspace } from "./guard.js";
import { WorkspaceError, PathGuard } from "./guard.js";
import { listFiles, textScanByteLimit } from "./fsOps.js";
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

function truncateLine(line: string, max = 400): string {
  if (line.length <= max) return line;
  return `${line.slice(0, max)}…`;
}

async function runRipgrep(config: WorkspaceConfig, guard: PathGuard, workspace: Workspace, options: SearchOptions): Promise<SearchResult> {
  const target = guard.resolve(workspace, options.root ?? ".");
  const info = await fsp.stat(target.absPath);
  const fileByteLimit = textScanByteLimit(config);
  const coverage: SearchCoverage = { scannedFiles: null, scannedBytes: null, fileLimit: null, byteLimit: null, fileByteLimit, reasons: [] };
  if (info.isFile() && info.size > fileByteLimit) {
    return {
      text: `Selected file not searched: it exceeds the ${fileByteLimit}-byte per-file limit.`,
      matches: [], truncated: true, used: "ripgrep",
      coverage: { ...coverage, scannedFiles: 0, scannedBytes: 0, reasons: ["file_bytes"], skipped: { oversizedFiles: 1 } }
    };
  }
  if (!info.isFile() && !info.isDirectory()) throw new WorkspaceError("Search target is not a regular file or directory.");
  const args = [
    "--json", "--line-number", "--with-filename", "--no-heading", "--color=never",
    "--max-columns", "500", "--max-count", String(options.maxResults + 1), "--max-filesize", String(fileByteLimit)
  ];
  if (!options.regex) args.push("--fixed-strings");
  if (options.includeHidden) args.push("--hidden");
  for (const glob of config.blockedGlobs) args.push("-g", `!${glob}`);
  if (options.glob) args.push("-g", options.glob);
  if (!options.includeIgnored) {
    for (const glob of explorationIgnoreGlobs(target.relPath)) args.push("-g", glob);
  }
  args.push("-e", options.query, "--", target.absPath);
  if (config.geminiProfile) args.unshift("--no-config");

  return new Promise((resolve, reject) => {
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
      const matches: Array<{ path: string; line: number; text: string }> = [];
      const lines = stdout.split("\n").filter(Boolean);
      let visibleMatches = 0;
      for (const line of lines) {
        let value: any;
        try {
          value = JSON.parse(line);
        } catch (error) {
          if (outputLimited) continue;
          reject(new WorkspaceError(`ripgrep returned malformed JSON: ${error instanceof Error ? error.message : String(error)}`));
          return;
        }
        if (value.type === "summary") {
          const stats = value.data?.stats;
          if (Number.isSafeInteger(stats?.searches)) coverage.scannedFiles = stats.searches;
          if (Number.isSafeInteger(stats?.bytes_searched)) coverage.scannedBytes = stats.bytes_searched;
          continue;
        }
        if (value.type !== "match") continue;
        const absPath = path.resolve(value.data?.path?.text ?? "");
        const rel = path.relative(workspace.root, absPath).split(path.sep).join("/");
        if (rel.startsWith("..")) continue;
        if (guard.isBlockedRelativePath(rel)) continue;
        const fromSearchRoot = path.relative(target.absPath, absPath).split(path.sep).join("/");
        if (!options.includeIgnored && isExplorationNoisePath(fromSearchRoot)) continue;
        visibleMatches += 1;
        if (matches.length >= options.maxResults) continue;
        const lineText = String(value.data?.lines?.text ?? "").replace(/\r?\n$/, "");
        matches.push({ path: rel || ".", line: Number(value.data?.line_number ?? 0), text: redactSensitiveText(truncateLine(lineText)) });
      }
      const matchLimitReached = visibleMatches > matches.length;
      if (outputLimited) coverage.reasons.push("output");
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
      if (outputLimited || matchLimitReached) {
        const limit = outputLimited ? `the ${config.maxOutputBytes}-byte output limit` : `the ${options.maxResults}-result limit`;
        text += `\nSearch reached ${limit}. Retry with a narrower path or glob.`;
      } else if (!matches.length && !excluded) {
        text += `\nSearch applies text detection, filters, and a ${fileByteLimit}-byte per-file limit.`;
      }
      resolve({ text, matches, truncated, used: "ripgrep", coverage });
    });
  });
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
  const fileByteLimit = textScanByteLimit(config);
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
      const handle = await fsp.open(resolved.absPath, regex
        ? constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0) : "r");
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
        if (regex && !sameFileVersion(stat, await fsp.lstat(guard.resolve(workspace, rel).absPath))) {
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
        if (offset !== buffer.length ||
            (regex && (!sameFileVersion(stat, await handle.stat()) ||
              !sameFileVersion(stat, await fsp.lstat(guard.resolve(workspace, rel).absPath))))) {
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
      const lines = buffer.toString("utf8").split(/\r?\n/);
      for (let i = 0; i < lines.length; i += 1) {
        const line = lines[i];
        if (line.includes(options.query)) {
          visibleMatches += 1;
          if (matches.length < options.maxResults) {
            matches.push({ path: rel, line: i + 1, text: redactSensitiveText(truncateLine(line)) });
          }
          if (visibleMatches > options.maxResults) break;
        }
      }
    } catch (error) {
      if (!(error instanceof WorkspaceError)) unreadableFiles++;
    }
  }
  if (regex) {
    const result = await searchGuardedRipgrep(regex, options.query, options.maxResults, config.maxOutputBytes);
    regexCoverage = { scannedFiles: result.scannedFiles, scannedBytes: result.scannedBytes };
    if (result.limit) reasons.push(result.limit);
    const accepted = new Map<string, boolean>();
    for (const match of result.matches) {
      const origin = staged.get(match.snapshot);
      if (!origin) throw new WorkspaceError("Ripgrep returned a result outside its search snapshot.");
      if (!accepted.has(match.snapshot)) {
        let valid = false;
        try {
          valid = sameFileVersion(origin.state, await fsp.lstat(guard.resolve(workspace, origin.relative).absPath));
        } catch {
          // A source path was removed or is no longer eligible.
        }
        if (!valid) unreadableFiles++;
        accepted.set(match.snapshot, valid);
      }
      if (accepted.get(match.snapshot)) {
        matches.push({ path: origin.relative, line: match.line, text: truncateLine(redactSensitiveText(match.text)) });
      }
    }
  } else if (visibleMatches > matches.length) {
    reasons.push("matches");
  }
  const limits = reasons.map((reason) => {
    if (reason === "files") return `${fileLimit}-file candidate limit`;
    if (reason === "bytes") return `${byteLimit}-byte limit before ${JSON.stringify(nextPath)}`;
    if (reason === "output") return `${config.maxOutputBytes}-byte ripgrep output limit`;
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
  return { text, matches, truncated, used: regex ? "ripgrep" : "node", coverage };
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
