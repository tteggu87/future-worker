import { execFile } from "node:child_process";
import { constants } from "node:fs";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type { WorkspaceConfig } from "../config.js";
import { WorkspaceError, displayPath, isSubpath, type PathGuard, type Workspace } from "../guard.js";
import {
  captureGitOutput, collectReviewUntracked, formatGitReviewStatus, formatReviewDiff,
  gitReviewDiffBudget, maxUntrackedCaptureBytes, type UntrackedMode
} from "../gitReview.js";
import { redactSensitiveText } from "../redact.js";
import { redactPathsInText, pathRedactions } from "../pathLabels.js";
import {
  isAllowedGeminiSnapshotText, MAX_GEMINI_SNAPSHOT_FILE_BYTES, MAX_GEMINI_SNAPSHOT_TOTAL_BYTES
} from "./geminiSnapshot.js";

const maxGitMetadataBytes = 16 * 1024 * 1024;
const maxGitObjects = 100_000;
const maxPathSpecBytes = 128 * 1024;
const maxStatusCaptureBytes = 1_000_000;
const maxStatusResponseBytes = 30_000;
const gitReviewTimeoutMs = 20_000;
const maxConcurrentGitReviews = 2;
const maxGitLogCaptureBytes = 64 * 1024;
const maxGitLogSubjectLength = 512;
const maxDebateHistoryObjects = 128;
const logDate = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}[+-]\d{2}:\d{2}$/;
let activeGitReviews = 0;
const gitObjectId = /^[0-9a-f]{40}$/;
const emptyGitObjectId = "0".repeat(40);
const gitEnv = {
  PATH: "/usr/bin:/bin",
  LANG: "C",
  GIT_CONFIG_NOSYSTEM: "1",
  GIT_CONFIG_GLOBAL: "/dev/null",
  GIT_ATTR_NOSYSTEM: "1",
  GIT_OPTIONAL_LOCKS: "0",
  GIT_TERMINAL_PROMPT: "0",
  GIT_NO_LAZY_FETCH: "1"
};

interface GeminiGitOptions {
  path?: string;
  staged?: boolean;
  includeDiff?: boolean;
  status?: boolean;
  diff?: boolean;
  impact?: boolean;
  logLimit?: number;
  maxPreviewBytes?: number;
  untrackedMode?: UntrackedMode;
}

interface Change {
  code: string;
  file: string;
  from?: string;
}

class UnsupportedGeminiGit extends WorkspaceError {}
class GeminiGitBusy extends WorkspaceError {}

function localGitError(): never {
  throw new UnsupportedGeminiGit("Git review requires a regular repository rooted in the selected workspace.");
}

function remainingTime(deadline: number): number {
  const remaining = Math.ceil(deadline - performance.now());
  if (remaining <= 0) throw new WorkspaceError("Git review timed out.");
  return remaining;
}

async function inspect(filename: string) {
  try {
    return await fsp.lstat(filename);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw error;
  }
}

async function safePath(guard: PathGuard, workspace: Workspace, file: string): Promise<boolean> {
  const parts = file.split("/");
  if (!file || path.isAbsolute(file) || parts[0] === "~" || /[\\\x00-\x1f\x7f]/.test(file) ||
      parts.some((part) => part === "" || part === "." || part === "..") ||
      !isSubpath(path.join(workspace.root, file), workspace.root) ||
      guard.isBlockedRelativePath(file) || guard.isBlockedRelativePath(file.toLowerCase())) return false;
  try {
    let current = workspace.root;
    for (const part of parts) {
      current = path.join(current, part);
      const info = await inspect(current);
      if (!info) return true;
      if ((!info.isFile() && !info.isDirectory()) || (info.isFile() && info.nlink !== 1)) return false;
    }
    const realPath = await fsp.realpath(current);
    return isSubpath(realPath, workspace.root) &&
      !guard.isBlockedRelativePath(displayPath(realPath, workspace.root));
  } catch {
    return false;
  }
}

export { safePath as isSafeGeminiGitPath };

async function metadataFile(file: string, optional = false): Promise<Buffer | undefined> {
  let handle;
  try {
    handle = await fsp.open(file, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
  } catch (error) {
    if (optional && (error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    return localGitError();
  }
  try {
    const info = await handle.stat();
    if (!info.isFile() || info.nlink !== 1 || info.size > maxGitMetadataBytes) return localGitError();
    const data = Buffer.alloc(info.size);
    const { bytesRead } = await handle.read(data, 0, data.length, null);
    if (bytesRead !== data.length || (await handle.stat()).size !== bytesRead) return localGitError();
    return data;
  } finally {
    await handle.close();
  }
}

export async function validateObjectStore(objects: string, deadline: number, signal?: AbortSignal, requireOwnedDirectories = false): Promise<void> {
  const pending = [objects];
  let visited = 0;
  while (pending.length > 0) {
    const directory = pending.pop()!;
    signal?.throwIfAborted();
    remainingTime(deadline);
    const info = await inspect(directory);
    if (!info?.isDirectory() || await fsp.realpath(directory) !== directory) localGitError();
    if (requireOwnedDirectories && (info.uid !== process.getuid?.() || (info.mode & 0o022))) localGitError();
    for await (const entry of await fsp.opendir(directory)) {
      signal?.throwIfAborted();
      if (++visited > maxGitObjects || entry.name === "alternates" || entry.name === "http-alternates") localGitError();
      remainingTime(deadline);
      if (entry.isDirectory()) pending.push(path.join(directory, entry.name));
      else if (!entry.isFile()) localGitError();
    }
  }
}

interface GitHead {
  head: string;
  objectId?: string;
  ref?: string;
  branch: string;
}

async function readGitHead(source: string): Promise<GitHead> {
  const head = (await metadataFile(path.join(source, "HEAD")))!.toString("utf8").trim();
  if (gitObjectId.test(head)) return { head, objectId: head, branch: "HEAD (detached)" };
  const ref = /^ref: (refs\/heads\/[A-Za-z0-9._/-]+)$/.exec(head)?.[1];
  if (!ref || ref.split("/").some((part) => !part || part.startsWith(".") || part.endsWith(".") || part.endsWith(".lock")) ||
      ref.includes("..")) return localGitError();
  const refPath = path.join(source, ref);
  let parent = source;
  for (const part of ref.split("/").slice(0, -1)) {
    parent = path.join(parent, part);
    const info = await inspect(parent);
    if (info && (!info.isDirectory() || await fsp.realpath(parent) !== parent)) return localGitError();
  }
  let objectId = (await metadataFile(refPath, true))?.toString("utf8").trim();
  if (!objectId) {
    const packed = (await metadataFile(path.join(source, "packed-refs"), true))?.toString("utf8");
    objectId = packed?.split("\n").find((line) => line.slice(41) === ref)?.slice(0, 40);
  }
  if (objectId && !gitObjectId.test(objectId)) return localGitError();
  return { head, objectId, ref, branch: ref.slice("refs/heads/".length) };
}

async function writeGitHead(destination: string, { head, ref, objectId }: GitHead): Promise<void> {
  await fsp.writeFile(path.join(destination, "HEAD"), head + "\n");
  if (ref && objectId) {
    const refPath = path.join(destination, ref);
    await fsp.mkdir(path.dirname(refPath), { recursive: true });
    await fsp.writeFile(refPath, objectId + "\n");
  }
}

function gitRecords(output: Buffer): string[] {
  try {
    const records = new TextDecoder("utf-8", { fatal: true }).decode(output).split("\0");
    if (records.pop() === "") return records;
  } catch {
    // Reject ambiguous paths.
  }
  throw new WorkspaceError("Git emitted an unsupported record in this workspace.");
}

function withinScope(file: string, scope?: string): boolean {
  return !scope || file === scope || file.startsWith(scope + "/");
}

const unmergedCodes = new Set(["DD", "AU", "UD", "UA", "DU", "AA", "UU"]);

export function trackedImpactPaths(changes: readonly Change[], scope: string | undefined, staged: boolean) {
  const paths = new Set<string>();
  let conflicts = 0;
  for (const { code, file, from } of changes) {
    const state = code[staged ? 0 : 1];
    if (unmergedCodes.has(code)) {
      if (withinScope(file, scope)) { conflicts++; paths.add(file); }
      continue;
    }
    if (state === " " || state === "?" || state === "!") continue;
    if (withinScope(file, scope)) paths.add(file);
    if (state === "R" && from && withinScope(from, scope)) paths.add(from);
  }
  const sorted = [...paths].sort();
  return { paths: sorted.slice(0, 256), omitted: Math.max(0, sorted.length - 256), conflicts };
}

async function selectedChanges(
  output: Buffer, guard: PathGuard, workspace: Workspace, options: GeminiGitOptions, deadline: number
): Promise<Change[]> {
  const records = gitRecords(output);
  const selected: Change[] = [];
  for (let index = 0; index < records.length; index++) {
    remainingTime(deadline);
    const match = /^([ MADTRC?!U]{2}) (.+)$/s.exec(records[index]);
    if (!match) throw new WorkspaceError("Git emitted an unsupported change record.");
    const [, code, file] = match;
    const untrackedDir = code === "??" && file.endsWith("/");
    const checkedPath = untrackedDir ? file.slice(0, -1) : file;
    const moved = /[RC]/.test(code);
    const from = moved ? records[++index] : undefined;
    if (moved && !from) throw new WorkspaceError("Git emitted an incomplete rename record.");
    if (options.staged && (code[0] === " " || code[0] === "?")) continue;
    if (!withinScope(checkedPath, options.path) && !(from && withinScope(from, options.path)) &&
        !(untrackedDir && options.path?.startsWith(file))) continue;
    if (!await safePath(guard, workspace, checkedPath) || (from && !await safePath(guard, workspace, from))) continue;
    selected.push({ code, file, from });
  }
  return selected;
}

function diffStats(output: Buffer, allowedPaths: Set<string>): { additions: number; deletions: number } {
  let additions = 0;
  let deletions = 0;
  for (const record of gitRecords(output)) {
    const match = /^(\d+|-)\t(\d+|-)\t(.+)$/s.exec(record);
    if (!match || !allowedPaths.has(match[3])) {
      throw new WorkspaceError("Git diff does not match its approved workspace paths.");
    }
    additions += Number(match[1]) || 0;
    deletions += Number(match[2]) || 0;
  }
  return { additions, deletions };
}

const LOW_PRIORITY_DIFF_PATH = /(?:^|\/)(?:package-lock\.json|npm-shrinkwrap\.json|pnpm-lock\.yaml|yarn\.lock|bun\.lockb?|Cargo\.lock|poetry\.lock|uv\.lock|composer\.lock|Gemfile\.lock|Podfile\.lock|go\.sum)$|\.(?:min\.(?:js|css)|map)$/i;

function isLowPriorityDiffPath(file: string): boolean {
  return LOW_PRIORITY_DIFF_PATH.test(file);
}

export async function geminiGitChanges(
  config: WorkspaceConfig, guard: PathGuard, workspace: Workspace, options: GeminiGitOptions = {}
) {
  return withIsolatedGit(config, workspace, {}, async (git) => {
    const changes = await reviewWorkspace(config, guard, workspace, options, git);
    const log = options.logLimit === undefined ? undefined : await readGitLog(config, git, options.logLimit);
    return { ...changes, log };
  });
}

interface IsolatedGit {
  head: GitHead;
  deadline: number;
  run(args: string[], maxBuffer?: number, input?: string): Promise<Buffer>;
  capture(args: string[], bytes: number): ReturnType<typeof captureGitOutput>;
  verifyMetadata(): Promise<void>;
}

async function withIsolatedGit<T>(
  config: WorkspaceConfig, workspace: Workspace,
  options: { workTree?: string; historyOnly?: boolean; deadline?: number; signal?: AbortSignal },
  read: (git: IsolatedGit) => Promise<T>
): Promise<T> {
  if (activeGitReviews >= maxConcurrentGitReviews) throw new GeminiGitBusy("Git review is busy. Try again shortly.");
  activeGitReviews++;
  let metadata: string | undefined;
  const deadline = Math.min(options.deadline ?? Infinity, performance.now() + gitReviewTimeoutMs);
  try {
    options.signal?.throwIfAborted();
    if (!config.allowedRoots.includes(workspace.root) || process.platform === "win32" ||
        await fsp.realpath(workspace.root) !== workspace.root) localGitError();
    const source = path.join(workspace.root, ".git");
    if (!(await inspect(source))?.isDirectory() ||
        await fsp.realpath(source) !== source) localGitError();
    const objects = path.join(source, "objects");
    await validateObjectStore(objects, deadline, options.signal);
    metadata = await fsp.mkdtemp(path.join(os.tmpdir(), "future-worker-git-"));
    const cwd = options.historyOnly ? metadata : options.workTree ?? workspace.root;
    await fsp.mkdir(path.join(metadata, "refs"));
    await fsp.mkdir(path.join(metadata, "objects"));
    const head = await readGitHead(source);
    await writeGitHead(metadata, head);
    const index = options.historyOnly ? undefined : await metadataFile(path.join(source, "index"), true);
    if (index) await fsp.writeFile(path.join(metadata, "index"), index);
    const env = { ...gitEnv, GIT_OBJECT_DIRECTORY: objects };
    const command = (args: string[]) => [
      "--no-pager", "--literal-pathspecs", `--git-dir=${metadata}`, `--work-tree=${cwd}`,
      "-c", "core.attributesFile=/dev/null", "-c", "core.fsmonitor=false", "-c", "core.hooksPath=/dev/null",
      ...args
    ];
    const capture = (args: string[], bytes: number) => captureGitOutput(
      "/usr/bin/git", command(args), cwd, env, bytes, remainingTime(deadline)
    );
    const run = (args: string[], maxBuffer = config.maxOutputBytes, input?: string) => new Promise<Buffer>((resolve, reject) => {
      const child = execFile("/usr/bin/git", command(args), {
        cwd, env, encoding: "buffer", maxBuffer, timeout: remainingTime(deadline),
        signal: options.signal, killSignal: "SIGKILL"
      }, (error, stdout) => {
        if (error) reject(new WorkspaceError("Git review failed or exceeded its time or output limit."));
        else resolve(stdout);
      });
      if (input !== undefined) {
        child.stdin?.on("error", () => {});
        child.stdin?.end(input);
      }
    });
    const verifyMetadata = async () => {
      options.signal?.throwIfAborted();
      remainingTime(deadline);
      const currentHead = await readGitHead(source);
      const currentIndex = options.historyOnly ? undefined : await metadataFile(path.join(source, "index"), true);
      const sameIndex = index ? currentIndex && index.equals(currentIndex) : !currentIndex;
      if (head.head !== currentHead.head || head.objectId !== currentHead.objectId || !sameIndex) {
        throw new WorkspaceError("Git history or the index changed during snapshot review. Submit a new debate.");
      }
    };
    return await read({ head, deadline, run, capture, verifyMetadata });
  } finally {
    try {
      if (metadata) await fsp.rm(metadata, { recursive: true, force: true });
    } finally {
      activeGitReviews--;
    }
  }
}

interface GeminiCommit {
  hash: string;
  date: string;
  subject: string;
}

interface GeminiLog {
  commits: GeminiCommit[];
  available: boolean;
  reason?: "unsupported" | "unavailable" | "busy";
}

function unavailableGitLog(error: unknown): GeminiLog {
  return {
    commits: [],
    available: false,
    reason: error instanceof UnsupportedGeminiGit ? "unsupported" : error instanceof GeminiGitBusy ? "busy" : "unavailable"
  };
}

async function readGitLog(config: WorkspaceConfig, { head, run }: IsolatedGit, limit: number): Promise<GeminiLog> {
  const count = Number.isInteger(limit) ? Math.max(1, Math.min(10, limit)) : 5;
  try {
    if (!head.objectId) return { available: true, commits: [] };
    const data = await run([
      "log", "--no-show-signature", "--no-decorate", "-z", `--max-count=${count}`,
      "--format=%H%x00%cI%x00%s", head.objectId, "--"
    ], maxGitLogCaptureBytes);
    const records = gitRecords(data);
    if (records.length > count * 3 || records.length % 3 !== 0) {
      throw new WorkspaceError("Git returned an unsupported commit history.");
    }
    const paths = pathRedactions(config);
    const result: GeminiCommit[] = [];
    for (let index = 0; index < records.length; index += 3) {
      const [hash, date, rawSubject] = records.slice(index, index + 3);
      if (!gitObjectId.test(hash) || !logDate.test(date)) throw new WorkspaceError("Git returned an invalid commit.");
      const text = redactSensitiveText(rawSubject.replace(/[\x00-\x1f\x7f-\x9f]/g, " "));
      const subject = [...redactPathsInText(text, paths)].slice(0, maxGitLogSubjectLength).join("");
      result.push({ hash, date, subject });
    }
    return { available: true, commits: result };
  } catch (error) {
    return unavailableGitLog(error);
  }
}

export async function geminiGitLog(config: WorkspaceConfig, workspace: Workspace, limit = 5): Promise<GeminiLog> {
  try {
    return await withIsolatedGit(config, workspace, { historyOnly: true }, git => readGitLog(config, git, limit));
  } catch (error) {
    return unavailableGitLog(error);
  }
}

export interface DebateGitDiffSection {
  text: string;
  truncated: boolean;
}

export interface DebateGitDiff {
  staged: DebateGitDiffSection;
  unstaged: DebateGitDiffSection;
}

function debateHistoryPolicy(git: IsolatedGit, signal: AbortSignal) {
  const evaluated = new Map<string, boolean>();
  let bytesRead = 0;
  return async (object: string): Promise<boolean> => {
    if (object === emptyGitObjectId) return true;
    const approved = evaluated.get(object);
    if (approved !== undefined) return approved;
    if (evaluated.size >= maxDebateHistoryObjects) return false;
    evaluated.set(object, false);
    try {
      const information = (await git.run(["cat-file", "--batch-check"], 128, object + "\n")).toString("ascii").trim();
      const match = /^([a-f0-9]{40}) blob (\d+)$/.exec(information);
      if (!match || match[1] !== object) return false;
      const bytes = Number(match[2]);
      if (bytes > MAX_GEMINI_SNAPSHOT_FILE_BYTES || bytesRead + bytes > MAX_GEMINI_SNAPSHOT_TOTAL_BYTES) return false;
      bytesRead += bytes;
      const content = await git.run(["cat-file", "blob", object], Math.max(1, bytes));
      const safe = content.length === bytes && isAllowedGeminiSnapshotText(content);
      evaluated.set(object, safe);
      return safe;
    } catch {
      signal.throwIfAborted();
      remainingTime(git.deadline);
      return false;
    }
  };
}

async function approveDebateDiffPaths(
  git: IsolatedGit, diffArgs: string[], files: readonly string[], staged: boolean,
  approveHistory: (object: string) => Promise<boolean>
): Promise<string[]> {
  const raw = await git.run([...diffArgs, "--raw", "--no-abbrev", "-z", "--", ...files], maxStatusCaptureBytes);
  const records = gitRecords(raw);
  if (records.length % 2 !== 0) throw new WorkspaceError("Git returned an incomplete tracked diff.");
  const selected = new Set(files);
  const changes = new Map<string, string | undefined>();
  for (let index = 0; index < records.length; index += 2) {
    const file = records[index + 1];
    if (!selected.has(file)) throw new WorkspaceError("Git returned a diff outside the selected paths.");
    changes.set(file, changes.has(file) ? undefined : records[index]);
  }
  const approved: string[] = [];
  const regular = (mode: string) => mode === "100644" || mode === "100755";
  for (const [file, record] of changes) {
    if (record === undefined) continue;
    const match = /^:([0-7]{6}) ([0-7]{6}) ([a-f0-9]{40}) ([a-f0-9]{40}) ([A-Z])$/.exec(record);
    if (!match) continue;
    const [, oldMode, newMode, oldObject, newObject, change] = match;
    if (!["A", "M", "D"].includes(change)) continue;
    const oldRegular = regular(oldMode) && oldObject !== emptyGitObjectId;
    const newRegular = regular(newMode) && (!staged || newObject !== emptyGitObjectId);
    const oldAbsent = oldMode === "000000" && oldObject === emptyGitObjectId;
    const newAbsent = newMode === "000000" && newObject === emptyGitObjectId;
    if ((change === "A" ? !oldAbsent : !oldRegular) || (change === "D" ? !newAbsent : !newRegular)) continue;
    if (!await approveHistory(oldObject) || (staged && !await approveHistory(newObject))) continue;
    approved.push(file);
  }
  return approved;
}

function filterDebateDiff(output: Awaited<ReturnType<typeof captureGitOutput>>, maxBytes: number): DebateGitDiffSection {
  const newline = output.output.lastIndexOf(10);
  const complete = output.truncated ? output.output.subarray(0, Math.max(0, newline + 1)) : output.output;
  const chunks: Buffer[] = [];
  const nextFile = Buffer.from("\ndiff --git ");
  let omitted = false;
  let start = 0;
  while (start < complete.length) {
    const next = complete.indexOf(nextFile, start);
    const end = next < 0 ? complete.length : next + 1;
    const block = complete.subarray(start, end);
    if (isAllowedGeminiSnapshotText(block)) chunks.push(block);
    else omitted = true;
    start = end;
  }
  const result = formatReviewDiff({ output: Buffer.concat(chunks), truncated: false }, maxBytes);
  return { text: result.diff, truncated: result.truncated || output.truncated || omitted };
}

export async function geminiDebateGitDiff(
  config: WorkspaceConfig, workspace: Workspace,
  snapshot: { root: string; paths: ReadonlySet<string>; verifySource(): Promise<void> },
  options: { deadline: number; signal: AbortSignal; maxSectionBytes: number }
): Promise<DebateGitDiff | undefined> {
  const { deadline, signal, maxSectionBytes } = options;
  let opened = false;
  try {
    return await withIsolatedGit(config, workspace, { workTree: snapshot.root, deadline, signal }, async (git) => {
      opened = true;
      await snapshot.verifySource();
      if (!snapshot.paths.size) {
        const empty = { text: "", truncated: false };
        return { staged: empty, unstaged: empty };
      }
      const rawStatus = await git.run(["status", "--porcelain=v1", "-z", "--untracked-files=no", "--no-renames", "--ignore-submodules=all"], maxStatusCaptureBytes);
      const stages: Record<keyof DebateGitDiff, string[]> = { staged: [], unstaged: [] };
      for (const record of gitRecords(rawStatus)) {
        const match = /^([ MADTU]{2}) (.+)$/s.exec(record);
        if (!match) throw new WorkspaceError("Git returned an unsupported tracked change.");
        const [staged, unstaged] = match[1];
        if (!snapshot.paths.has(match[2])) continue;
        if (staged !== " ") stages.staged.push(match[2]);
        if (unstaged !== " ") stages.unstaged.push(match[2]);
      }
      const approveHistory = debateHistoryPolicy(git, signal);
      const section = async (files: readonly string[], staged: boolean): Promise<DebateGitDiffSection> => {
        signal.throwIfAborted();
        if (!files.length) return { text: "", truncated: false };
        if (files.reduce((bytes, file) => bytes + Buffer.byteLength(file) + 1, 0) > maxPathSpecBytes) {
          throw new WorkspaceError("Too many tracked paths for one debate diff. Select a narrower snapshot.");
        }
        const diffArgs = [
          "diff", "--no-color", "--no-ext-diff", "--no-textconv", "--no-renames", "--ignore-submodules=all",
          ...(staged ? ["--cached"] : [])
        ];
        const approved = await approveDebateDiffPaths(git, diffArgs, files, staged, approveHistory);
        if (!approved.length) return { text: "", truncated: true };
        const output = await git.capture([...diffArgs, "--", ...approved], maxSectionBytes);
        const filtered = filterDebateDiff(output, maxSectionBytes);
        return { ...filtered, truncated: filtered.truncated || approved.length < files.length };
      };
      const staged = await section(stages.staged, true);
      const unstaged = await section(stages.unstaged, false);
      await git.verifyMetadata();
      await snapshot.verifySource();
      return { staged, unstaged };
    });
  } catch (error) {
    if (error instanceof UnsupportedGeminiGit) {
      if (!opened) return undefined;
      throw new WorkspaceError("Git metadata changed during snapshot review. Submit a new debate.");
    }
    if (error instanceof WorkspaceError) throw error;
    signal.throwIfAborted();
    throw new WorkspaceError("Could not capture the requested debate diff.");
  }
}

async function reviewWorkspace(
  config: WorkspaceConfig, guard: PathGuard, workspace: Workspace, options: GeminiGitOptions,
  { head, deadline, run, capture }: IsolatedGit
) {
  const maxOutputBytes = Math.min(config.maxOutputBytes, options.maxPreviewBytes ?? config.maxOutputBytes);
  const scope = options.path?.split("/").filter(part => part !== "." && part !== "").join("/") || undefined;
  if (options.path && (path.isAbsolute(options.path) || options.path.includes("\\"))) {
    throw new WorkspaceError("Git review path is unavailable in the selected workspace.");
  }
  if (scope && !await safePath(guard, workspace, scope)) {
    throw new WorkspaceError("Git review path is unavailable in the selected workspace.");
  }
  const wantsStatus = options.status !== false;
  const wantsDiff = options.diff !== false;
  const reviewing = wantsStatus && options.untrackedMode !== undefined;
  const status = await run([
    "status", "--porcelain=v1", "-z",
    reviewing || !wantsStatus ? "--untracked-files=no" : "--untracked-files=normal", "--renames", "--ignore-submodules=all"
  ], maxStatusCaptureBytes);
  const selected = await selectedChanges(status, guard, workspace, { ...options, path: scope }, deadline);
  const impact = options.impact ? trackedImpactPaths(selected, scope, options.staged === true) : undefined;
  const changes = options.staged ? selected.map(change => ({ ...change, code: change.code[0] + " " })) : selected;
  const heading = `## ${redactSensitiveText(head.branch)}`;
  const filePaths = [...new Set(changes
    .filter(({ code }) => !code.startsWith("?") && (options.staged || code[1] !== " "))
    .flatMap(({ file, from }) => [file, ...(from ? [from] : [])]))];
  let additions = 0, deletions = 0, diff = "", diffTruncated = false;
  if (wantsDiff && filePaths.length > 0) {
    if (filePaths.reduce((total, file) => total + Buffer.byteLength(file) + 1, 0) > maxPathSpecBytes) {
      throw new WorkspaceError("Too many changed paths for one Git review. Select a narrower path.");
    }
    const args = [
      "diff", "--no-color", "--no-ext-diff", "--no-textconv", "--no-renames", "--ignore-submodules=all",
      ...(options.staged ? ["--cached"] : [])
    ];
    ({ additions, deletions } = diffStats(await run([...args, "--numstat", "-z", "--", ...filePaths]), new Set(filePaths)));
    if (options.includeDiff !== false) {
      const primaryPaths = !scope ? filePaths.filter((file) => !isLowPriorityDiffPath(file)) : filePaths;
      const deferredPaths = !scope && primaryPaths.length > 0 ? filePaths.filter((file) => isLowPriorityDiffPath(file)) : [];
      const diffPaths = deferredPaths.length > 0 ? primaryPaths : filePaths;
      const diffArgs = [...args, "--", ...diffPaths];
      if (reviewing || !wantsStatus) {
        try {
          const budget = gitReviewDiffBudget(maxOutputBytes);
          ({ diff, truncated: diffTruncated } = formatReviewDiff(await capture(diffArgs, budget), budget));
        } catch {
          throw new WorkspaceError("Git review failed or exceeded its time or output limit.");
        }
      } else {
        diff = redactSensitiveText((await run(diffArgs)).toString("utf8").trimEnd());
      }
      if (deferredPaths.length > 0) {
        const sanitized = deferredPaths
          .slice(0, 8)
          .map((file) => redactSensitiveText(file.replace(/[\x00-\x1f\x7f-\x9f]/g, " ")));
        const listed = sanitized.join(", ") + (deferredPaths.length > 8 ? `, +${deferredPaths.length - 8} more` : "");
        const note = `[Deferred low-priority diff previews (${deferredPaths.length}): ${listed}. Pass path="<file>" to inspect.]`;
        diff = diff ? `${diff}\n\n${note}` : note;
      }
    }
  }
  if (wantsStatus && options.untrackedMode !== undefined) {
    let untracked: { paths: string[]; directories: string[]; truncated: boolean } = {
      paths: [], directories: [], truncated: false
    };
    if (!options.staged) {
      try {
        const entries = await capture([
          "ls-files", "--others", "--exclude-standard", "-z", ...(scope ? ["--", scope] : [])
        ], maxUntrackedCaptureBytes);
        untracked = await collectReviewUntracked(entries, (file) => safePath(guard, workspace, file), deadline);
      } catch {
        untracked.truncated = true;
      }
    }
    const display = formatGitReviewStatus({
      tracked: changes, untrackedPaths: untracked.paths, untrackedDirectories: untracked.directories,
      untrackedTruncated: untracked.truncated,
      mode: options.untrackedMode, staged: options.staged, heading, maxOutputBytes
    });
    return { ...display, scope, impact, diff, diffChanged: filePaths.length > 0, diffTruncated, additions, deletions };
  }

  let statusBytes = Buffer.byteLength(heading);
  const changedFiles: string[] = [];
  for (const { code, file, from } of changes) {
    const line = redactSensitiveText(`${code} ${from ? `${from} -> ` : ""}${file}`);
    statusBytes += 1 + Buffer.byteLength(line);
    if (statusBytes > Math.min(maxOutputBytes, maxStatusResponseBytes)) break;
    changedFiles.push(line);
  }
  const truncated = changedFiles.length < changes.length;
  const displayStatus = [
    heading, ...changedFiles,
    ...(truncated ? [`[${changes.length - changedFiles.length} additional change records omitted]`] : [])
  ].join("\n");
  const changed = wantsDiff ? filePaths.length > 0 : changes.length > 0;
  remainingTime(deadline);
  return {
    status: displayStatus, trackedStatus: displayStatus, untrackedText: "", untracked: undefined,
    scope, impact, diff, diffChanged: filePaths.length > 0, diffTruncated, changedFiles, additions, deletions, changed, truncated
  };
}
