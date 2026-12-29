import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import type { WorkspaceConfig } from "./config.js";
import { resolveBashInvocation } from "./bashOps.js";
import type { Workspace } from "./guard.js";
import { isSubpath, normalizeRelPath, PathGuard } from "./guard.js";
import {
  GIT_LOG_DATE, appendDeferredDiffNote, captureGitOutput, collectReviewUntracked, formatGitReviewStatus,
  formatReviewDiff, gitReviewDiffBudget, isLowPriorityDiffPath, maxUntrackedCaptureBytes, reviewGitRecords,
  type GitReviewChange, type UntrackedMode
} from "./gitReview.js";
import { pathRedactions, redactPathsInText } from "./pathLabels.js";
import { redactSensitiveText } from "./redact.js";
export type { UntrackedMode } from "./gitReview.js";

interface GitContext {
  cwd: string;
  root: string;
  targetPath?: string;
}

export interface GitRuntimeStatus {
  executable?: string;
  version?: string;
  source?: "configured" | "git-for-windows" | "path";
  available: boolean;
  reason?: string;
  bash_runtime?: string;
}

export function gitEnv(config: WorkspaceConfig): NodeJS.ProcessEnv {
  if (!config.geminiProfile) return { ...process.env, NO_COLOR: "1" };
  const env: NodeJS.ProcessEnv = {
    NO_COLOR: "1",
    GIT_CONFIG_GLOBAL: process.platform === "win32" ? "NUL" : "/dev/null",
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_TERMINAL_PROMPT: "0"
  };
  for (const name of ["PATH", "SystemRoot", "LANG", "LC_ALL", "TMPDIR"]) {
    if (process.env[name] !== undefined) env[name] = process.env[name];
  }
  return env;
}

function gitArgs(config: WorkspaceConfig, args: string[]): string[] {
  if (!config.geminiProfile) return args;
  return ["--literal-pathspecs", "-c", "core.fsmonitor=false", "-c", "core.hooksPath=/dev/null", ...args];
}

export function gitExecutableInfo(config: WorkspaceConfig): { executable: string; source: GitRuntimeStatus["source"] } {
  if (config.gitExecutable) return { executable: config.gitExecutable, source: "configured" };
  if (process.platform === "win32") {
    try {
      const bash = resolveBashInvocation(config);
      if (bash.runtime === "native-bash" && /[\\/]Git[\\/]bin[\\/]bash\.exe$/i.test(bash.executable)) {
        const gitForWindows = path.win32.join(path.win32.dirname(path.win32.dirname(bash.executable)), "cmd", "git.exe");
        if (fs.existsSync(gitForWindows)) return { executable: gitForWindows, source: "git-for-windows" };
      }
    } catch {
      // Preserve the normal PATH lookup so Git diagnostics can report the actual failure.
    }
  }
  return { executable: "git", source: "path" };
}

export function gitRuntimeStatus(config: WorkspaceConfig): GitRuntimeStatus {
  const info = gitExecutableInfo(config);
  const result = spawnSync(info.executable, ["--version"], {
    encoding: "utf8",
    maxBuffer: config.maxOutputBytes,
    env: gitEnv(config),
    windowsHide: true
  });
  if (result.error || result.status !== 0) {
    return {
      executable: info.executable,
      source: info.source,
      available: false,
      reason: result.error?.message ?? String(result.stderr ?? result.stdout ?? `git exited with status ${result.status}`)
    };
  }
  return {
    executable: info.executable,
    source: info.source,
    version: String(result.stdout ?? "").trim().split(/\r?\n/)[0] || undefined,
    available: true
  };
}

export function gitExecutable(config: WorkspaceConfig): string {
  return gitExecutableInfo(config).executable;
}

function defaultGitContext(workspace: Workspace): GitContext {
  return { cwd: workspace.root, root: workspace.root };
}

function nearestGitContext(config: WorkspaceConfig, guard: PathGuard, workspace: Workspace, filePath?: string): GitContext {
  if (!filePath?.trim()) return defaultGitContext(workspace);
  const resolved = guard.resolve(workspace, filePath);
  let probe = resolved.absPath;
  try {
    if (!fs.statSync(probe).isDirectory()) probe = path.dirname(probe);
  } catch {
    probe = path.dirname(probe);
  }
  const result = spawnSync(gitExecutable(config), gitArgs(config, ["rev-parse", "--show-toplevel"]), {
    cwd: probe,
    encoding: "utf8",
    maxBuffer: config.maxOutputBytes,
    env: gitEnv(config),
    windowsHide: true
  });
  if (result.error || result.status !== 0) return { ...defaultGitContext(workspace), targetPath: resolved.relPath };
  const rootText = String(result.stdout ?? "").trim();
  if (!rootText) return { ...defaultGitContext(workspace), targetPath: resolved.relPath };
  const root = fs.realpathSync.native(path.resolve(rootText));
  if (!config.allowedRoots.some((allowedRoot) => isSubpath(root, allowedRoot)) || !isSubpath(resolved.absPath, root)) {
    return { ...defaultGitContext(workspace), targetPath: resolved.relPath };
  }
  return { cwd: root, root, targetPath: normalizeRelPath(path.relative(root, resolved.absPath)) };
}

function workspacePathForGitPath(gitRoot: string, workspace: Workspace, gitPath: string): string {
  if (!gitPath || gitPath === "/dev/null") return gitPath;
  const absPath = path.resolve(gitRoot, gitPath.replace(/^\.[/\\]/, ""));
  if (!isSubpath(absPath, workspace.root)) return gitPath;
  return normalizeRelPath(path.relative(workspace.root, absPath));
}

function rewriteStatusPaths(output: string, context: GitContext, workspace: Workspace): string {
  if (context.root === workspace.root) return output;
  return output.split("\n").map((line) => {
    if (!line || line.startsWith("##")) return line;
    if (line.includes("\t")) {
      const parts = line.split("\t");
      return [parts[0], ...parts.slice(1).map((value) => workspacePathForGitPath(context.root, workspace, value))].join("\t");
    }
    const match = line.match(/^(\s*\S{1,2}\s+)(.+)$/);
    if (!match) return line;
    const pathText = match[2];
    if (pathText.includes(" -> ")) {
      const [from, to] = pathText.split(" -> ", 2);
      return `${match[1]}${workspacePathForGitPath(context.root, workspace, from)} -> ${workspacePathForGitPath(context.root, workspace, to)}`;
    }
    return `${match[1]}${workspacePathForGitPath(context.root, workspace, pathText)}`;
  }).join("\n");
}

function runGit(config: WorkspaceConfig, workspace: Workspace, args: string[], maxOutputBytes: number, context = defaultGitContext(workspace), rewritePaths = false): string {
  const result = spawnSync(gitExecutable(config), gitArgs(config, args), {
    cwd: context.cwd,
    encoding: "utf8",
    maxBuffer: maxOutputBytes,
    env: gitEnv(config),
    windowsHide: true
  });
  if (result.error) return `git unavailable or failed: ${result.error.message}`;
  if (result.status !== 0) {
    const stderr = result.stderr?.trim() || "";
    const stdout = result.stdout?.trim() || "";
    return stderr || stdout || `git exited with status ${result.status}`;
  }
  const output = result.stdout.trim() || "(no output)";
  return redactSensitiveText(rewritePaths ? rewriteStatusPaths(output, context, workspace) : output);
}

function isGitFailure(output: string): boolean {
  const trimmed = output.trim().toLowerCase();
  return (
    trimmed.startsWith("fatal:") ||
    trimmed.startsWith("error:") ||
    trimmed.startsWith("git unavailable or failed:") ||
    trimmed.startsWith("git exited with status") ||
    trimmed.startsWith("usage: git ") ||
    trimmed.includes("not a git repository")
  );
}

function outputLines(output: string): string[] {
  return output.trim() === "(no output)" ? [] : output.split("\n").map((line) => line.trim()).filter(Boolean);
}

export function gitStatus(config: WorkspaceConfig, workspace: Workspace, guard?: PathGuard, filePath?: string, staged = false): string {
  const args = staged ? ["diff", "--cached", "--name-status"] : ["status", "--short", "--branch"];
  const context = guard && filePath?.trim() ? nearestGitContext(config, guard, workspace, filePath) : defaultGitContext(workspace);
  if (filePath?.trim()) {
    if (!guard) return "path-scoped git status requires a path guard";
    args.push("--", context.targetPath ?? guard.resolve(workspace, filePath).relPath);
  }
  return runGit(config, workspace, args, config.maxOutputBytes, context, true);
}

export function gitDiff(config: WorkspaceConfig, guard: PathGuard, workspace: Workspace, filePath?: string, staged = false): string {
  const args = ["diff", "--no-color", "--no-ext-diff", "--no-textconv"];
  const context = nearestGitContext(config, guard, workspace, filePath);
  if (staged) args.push("--staged");
  if (filePath?.trim()) args.push("--", context.targetPath ?? guard.resolve(workspace, filePath).relPath);
  return runGit(config, workspace, args, config.maxOutputBytes, context);
}

export function gitDiffStats(
  config: WorkspaceConfig, guard: PathGuard, workspace: Workspace, filePath?: string, staged = false
): { additions: number; deletions: number; changed: boolean; error?: string } {
  const args = ["diff", "--numstat", "--no-ext-diff", "--no-textconv"];
  const context = nearestGitContext(config, guard, workspace, filePath);
  if (staged) args.push("--staged");
  if (filePath?.trim()) args.push("--", context.targetPath ?? guard.resolve(workspace, filePath).relPath);
  const output = runGit(config, workspace, args, config.maxOutputBytes, context);
  if (isGitFailure(output)) return { additions: 0, deletions: 0, changed: false, error: output };
  const lines = outputLines(output);
  let additions = 0, deletions = 0;
  for (const line of lines) {
    const [added, deleted] = line.split("\t", 2);
    if (/^\d+$/.test(added)) additions += Number(added);
    if (/^\d+$/.test(deleted)) deletions += Number(deleted);
  }
  return { additions, deletions, changed: lines.length > 0 };
}

export function gitDiffStatus(config: WorkspaceConfig, guard: PathGuard, workspace: Workspace, filePath?: string, staged = false): string {
  const args = ["diff", "--name-status"];
  const context = nearestGitContext(config, guard, workspace, filePath);
  if (staged) args.push("--staged");
  const untrackedArgs = ["ls-files", "--others", "--exclude-standard"];
  if (filePath?.trim()) {
    args.push("--", context.targetPath ?? guard.resolve(workspace, filePath).relPath);
    untrackedArgs.push("--", context.targetPath ?? guard.resolve(workspace, filePath).relPath);
  }
  const diffStatus = runGit(config, workspace, args, config.maxOutputBytes, context, true);
  if (staged || isGitFailure(diffStatus)) return diffStatus;
  const untracked = runGit(config, workspace, untrackedArgs, config.maxOutputBytes, context, true);
  if (isGitFailure(untracked)) return diffStatus;
  const lines = [...outputLines(diffStatus), ...outputLines(untracked).map((line) => `?? ${line}`)];
  return lines.length ? lines.join("\n") : "(no output)";
}

const gitReviewTimeoutMs = 20_000;

function runReviewGit(config: WorkspaceConfig, context: GitContext, args: string[], bytes: number, timeout = gitReviewTimeoutMs) {
  return captureGitOutput(gitExecutable(config), gitArgs(config, ["--literal-pathspecs", ...args]),
    context.cwd, gitEnv(config), bytes, timeout);
}

function reviewScope(context: GitContext): string[] {
  return context.targetPath && context.targetPath !== "." ? ["--", context.targetPath] : [];
}

export async function readGitReviewDiff(
  config: WorkspaceConfig, guard: PathGuard, workspace: Workspace, filePath?: string, staged = false
): Promise<{ diff: string; truncated: boolean; error?: string }> {
  const context = nearestGitContext(config, guard, workspace, filePath);
  const budget = gitReviewDiffBudget(config.maxOutputBytes);
  const isAllowedGitFile = (file: string): boolean => {
    const absolute = path.resolve(context.root, file);
    const rel = normalizeRelPath(path.relative(workspace.root, absolute));
    return !path.isAbsolute(file) && rel !== "." && isSubpath(absolute, workspace.root) &&
      !guard.isBlockedRelativePath(rel) && !guard.isBlockedRelativePath(rel.toLowerCase());
  };
  try {
    const scope = reviewScope(context);
    let diffPaths: string[] | undefined;
    let deferredPaths: string[] = [];
    const nameCapture = await runReviewGit(config, context, [
      "diff", "--name-only", "-z", "--no-ext-diff", "--no-textconv", "--no-renames",
      ...(staged ? ["--staged"] : []), ...scope
    ], maxUntrackedCaptureBytes);
    if (nameCapture.truncated) {
      return { diff: "", truncated: true };
    }
    const changedFiles = [...new Set(reviewGitRecords(nameCapture).filter(Boolean))];
    if (!changedFiles.length) {
      return { diff: "", truncated: false };
    }
    const allowedFiles = changedFiles.filter(isAllowedGitFile);
    const blockedRemoved = allowedFiles.length < changedFiles.length;
    if (!allowedFiles.length) {
      return { diff: "", truncated: false };
    }
    if (!scope.length) {
      const primary = allowedFiles.filter((file) => !isLowPriorityDiffPath(file));
      const deferred = primary.length > 0 ? allowedFiles.filter((file) => isLowPriorityDiffPath(file)) : [];
      const selected = deferred.length > 0 ? primary : allowedFiles;
      const pathSpecBytes = selected.reduce((sum, file) => sum + Buffer.byteLength(file) + 1, 0);
      if (pathSpecBytes <= 16 * 1024) {
        if (deferred.length > 0 || blockedRemoved) {
          diffPaths = selected;
          deferredPaths = deferred;
        }
      } else if (blockedRemoved) {
        return { diff: "", truncated: true };
      }
    } else if (blockedRemoved) {
      const pathSpecBytes = allowedFiles.reduce((sum, file) => sum + Buffer.byteLength(file) + 1, 0);
      if (pathSpecBytes <= 16 * 1024) diffPaths = allowedFiles;
      else return { diff: "", truncated: true };
    }
    const capture = await runReviewGit(config, context, [
      "diff", "--no-color", "--no-ext-diff", "--no-textconv", "--no-renames",
      ...(staged ? ["--staged"] : []), ...(diffPaths ? ["--", ...diffPaths] : scope)
    ], budget);
    const formatted = formatReviewDiff(capture, budget);
    return { ...formatted, diff: appendDeferredDiffNote(formatted.diff, deferredPaths) };
  } catch (error) {
    return { diff: "", truncated: false, error: redactSensitiveText(String(error instanceof Error ? error.message : error)) };
  }
}

export async function readGitReviewStats(
  config: WorkspaceConfig, guard: PathGuard, workspace: Workspace, filePath?: string, staged = false
): Promise<{ additions: number | null; deletions: number | null; changed: boolean; error?: string }> {
  const context = nearestGitContext(config, guard, workspace, filePath);
  try {
    const capture = await runReviewGit(config, context, [
      "diff", "--numstat", "-z", "--no-ext-diff", "--no-textconv",
      ...(staged ? ["--staged"] : []), ...reviewScope(context)
    ], maxUntrackedCaptureBytes);
    if (capture.truncated) throw new Error("Git diff statistics exceeded their time or output limit.");
    const records = reviewGitRecords(capture);
    let additions = 0, deletions = 0;
    for (let index = 0; index < records.length; index++) {
      const counts = /^(\d+|-)\t(\d+|-)\t(.*)$/s.exec(records[index]);
      if (!counts) throw new Error("Git emitted an unsupported diff statistics record.");
      if (!counts[3]) {
        if (!records[index + 1] || !records[index + 2]) throw new Error("Git emitted an incomplete diff statistics record.");
        index += 2;
      }
      additions += Number(counts[1]) || 0;
      deletions += Number(counts[2]) || 0;
    }
    return { additions, deletions, changed: records.length > 0 };
  } catch (error) {
    return { additions: null, deletions: null, changed: false, error: redactSensitiveText(String(error instanceof Error ? error.message : error)) };
  }
}

export async function readGitReviewStatus(config: WorkspaceConfig, guard: PathGuard, workspace: Workspace, options: {
  path?: string; staged?: boolean; untrackedMode?: UntrackedMode;
} = {}) {
  const context = nearestGitContext(config, guard, workspace, options.path);
  const deadline = performance.now() + gitReviewTimeoutMs;
  const scope = reviewScope(context);
  const tracked: GitReviewChange[] = [];
  const untrackedPaths: string[] = [];
  let untrackedDirectories: string[] = [];
  let trackedTruncated = false;
  let untrackedTruncated = false;
  let error: string | undefined;
  const workspaceFile = (file: string) => {
    const absolute = path.resolve(context.root, file);
    const rel = normalizeRelPath(path.relative(workspace.root, absolute));
    return !path.isAbsolute(file) && rel !== "." && isSubpath(absolute, workspace.root) && !guard.isBlockedRelativePath(rel) ? rel : undefined;
  };

  try {
    const status = await runReviewGit(config, context, [
      "diff", "--name-status", "-z", "--no-ext-diff", "--no-textconv",
      ...(options.staged ? ["--staged"] : []), ...scope
    ], maxUntrackedCaptureBytes);
    trackedTruncated = status.truncated;
    const records = reviewGitRecords(status);
    for (let offset = 0; offset < records.length;) {
      const code = records[offset++];
      const moved = /^[RC]/.test(code);
      const first = records[offset++];
      const last = moved ? records[offset++] : first;
      if (!first || !last) {
        if (status.truncated) break;
        throw new Error("Git emitted an incomplete tracked change.");
      }
      const file = workspaceFile(last);
      const from = moved ? workspaceFile(first) : undefined;
      if (file && (!moved || from)) tracked.push({ code, file, from });
    }
  } catch (cause) {
    error = redactSensitiveText(cause instanceof Error ? cause.message : String(cause));
  }

  if (!options.staged && !error) {
    try {
      const timeout = Math.ceil(deadline - performance.now());
      if (timeout <= 0) untrackedTruncated = true;
      else {
        const capture = await runReviewGit(config, context, [
          "ls-files", "--others", "--exclude-standard", "-z", ...scope
        ], maxUntrackedCaptureBytes, timeout);
        const result = await collectReviewUntracked(capture, (file) => workspaceFile(file) !== undefined, deadline);
        untrackedPaths.push(...result.paths.map((file) => workspaceFile(file)!));
        untrackedDirectories = result.directories.map((file) => workspaceFile(file)!);
        untrackedTruncated = result.truncated;
      }
    } catch {
      untrackedTruncated = true;
    }
  }

  const display = formatGitReviewStatus({
    tracked, trackedTruncated, untrackedPaths, untrackedDirectories, untrackedTruncated,
    staged: options.staged, mode: options.untrackedMode ?? "summary", maxOutputBytes: config.maxOutputBytes
  });
  const allUntracked = [...untrackedPaths, ...untrackedDirectories];
  const changedPaths = [...new Set([...tracked.map(({ file }) => file), ...allUntracked])];
  return { ...display, changedPaths, untrackedPaths: allUntracked, error };
}

const gitLogObjectId = /^[0-9a-f]{40}$/;
const maxGitLogSubjectLength = 512;

export interface StructuredGitLog {
  available: boolean;
  commits: Array<{ hash: string; date: string; subject: string }>;
  reason?: "unavailable";
}

export function readGitLogStructured(config: WorkspaceConfig, workspace: Workspace, limit = 5): StructuredGitLog {
  const count = Number.isInteger(limit) ? Math.max(1, Math.min(10, limit)) : 5;
  const executable = gitExecutable(config);
  const env = { ...gitEnv(config), LANG: "C", LC_ALL: "C" };
  const inside = spawnSync(
    executable,
    gitArgs(config, ["rev-parse", "--is-inside-work-tree"]),
    { cwd: workspace.root, encoding: "utf8", maxBuffer: 4 * 1024, timeout: gitReviewTimeoutMs, env, windowsHide: true }
  );
  if (inside.error || inside.status !== 0 || inside.stdout.trim() !== "true") {
    return { available: false, commits: [], reason: "unavailable" };
  }
  const head = spawnSync(
    executable,
    gitArgs(config, ["rev-parse", "--verify", "--quiet", "HEAD^{commit}"]),
    { cwd: workspace.root, encoding: "utf8", maxBuffer: 4 * 1024, timeout: gitReviewTimeoutMs, env, windowsHide: true }
  );
  if (head.error) return { available: false, commits: [], reason: "unavailable" };
  if (head.status !== 0) return { available: true, commits: [] };
  const headOid = head.stdout.trim();
  if (!gitLogObjectId.test(headOid)) return { available: false, commits: [], reason: "unavailable" };
  const result = spawnSync(
    executable,
    gitArgs(config, [
      "log", "--no-show-signature", "--no-decorate", "-z", `--max-count=${count}`,
      "--format=%H%x00%cI%x00%s", headOid, "--"
    ]),
    {
      cwd: workspace.root,
      encoding: "buffer",
      maxBuffer: 64 * 1024,
      timeout: gitReviewTimeoutMs,
      env,
      windowsHide: true
    }
  );
  if (result.error || result.status !== 0) return { available: false, commits: [], reason: "unavailable" };
  const output = result.stdout ?? Buffer.alloc(0);
  if (!output.length) return { available: true, commits: [] };
  try {
    const records = new TextDecoder("utf-8", { fatal: true }).decode(output).split("\0");
    if (records.pop() !== "" || records.length > count * 3 || records.length % 3 !== 0) {
      return { available: false, commits: [], reason: "unavailable" };
    }
    const paths = pathRedactions(config);
    const commits: StructuredGitLog["commits"] = [];
    for (let index = 0; index < records.length; index += 3) {
      const [hash, date, rawSubject] = records.slice(index, index + 3);
      if (!gitLogObjectId.test(hash) || !GIT_LOG_DATE.test(date)) {
        return { available: false, commits: [], reason: "unavailable" };
      }
      const text = redactSensitiveText(rawSubject.replace(/[\x00-\x1f\x7f-\x9f]/g, " "));
      const subject = [...redactPathsInText(text, paths)].slice(0, maxGitLogSubjectLength).join("");
      commits.push({ hash, date, subject });
    }
    return { available: true, commits };
  } catch {
    return { available: false, commits: [], reason: "unavailable" };
  }
}

export function gitLog(config: WorkspaceConfig, workspace: Workspace, maxCount = 8): string {
  const count = Math.max(1, Math.min(Math.floor(maxCount), 30));
  return runGit(config, workspace, ["log", `--max-count=${count}`, "--oneline", "--decorate"], config.maxOutputBytes);
}
