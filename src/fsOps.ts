import { largeFileDiff } from "./largeDiff.js";
import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";
import { createHash, randomBytes } from "node:crypto";
import { FILE_HEADERS_ONLY, formatPatch, structuredPatch } from "diff";
import { minimatch } from "minimatch";
import { readScanLimit, type WorkspaceConfig } from "./config.js";
import { compareExplorationEntries, isExplorationNoise, isLowPriorityDirectory } from "./exploreIgnore.js";
import {
  inspectFile, readFileImage, sameFileVersion, verifyFilePostimage,
  type FileImage, type FilePostimage, type RecordFilePostimage
} from "./fileImages.js";
import { publishNewFile } from "./filePublish.js";
import type { Workspace } from "./guard.js";
import { WorkspaceError, displayPath, normalizeRelPath, PathGuard } from "./guard.js";
import { findSecretMatch, redactSensitiveText } from "./redact.js";
import { applyTextEdits, validateTextEdits, type TextEdit } from "./textEdits.js";

export interface TreeOptions {
  path?: string;
  maxDepth: number;
  includeHidden: boolean;
  includeIgnored?: boolean;
  maxEntries: number;
}

export interface TreeResult {
  text: string;
  entries: number;
  truncated: boolean;
}

export interface ReadFileResult {
  path: string;
  text: string;
  startLine: number;
  endLine: number;
  totalLines: number;
  bytes: number;
  sha256: string;
  truncated: boolean;
}

export interface DiffResult {
  diff: string;
  additions: number;
  deletions: number;
  changed: boolean;
  statsIncomplete?: true;
  previewTruncated?: true;
}

export function sha256(text: string): string {
  return createHash("sha256").update(text).digest("hex");
}

export type FileMutationTool = "write" | "edit" | "apply_patch" | "import_file" | "restore_backup";
export type FileMutationLimit = { afterBytes?: number; growthBytes?: number };
export type VerifyMacWriteOpen = (relative: string, original: fs.Stats, opened: fs.Stats) => Promise<boolean>;
export type FileMutation<T> = (publish: RecordFilePostimage, verifyMacWriteOpen?: VerifyMacWriteOpen) => Promise<T>;

export interface FileMutationJournal {
  record<T>(
    workspace: Workspace,
    tool: FileMutationTool,
    paths: readonly string[],
    mutate: FileMutation<T>,
    limit?: FileMutationLimit
  ): Promise<{ result: T; checkpointId?: string }>;
}

export async function recordFileMutation<T>(
  journal: FileMutationJournal | undefined,
  workspace: Workspace,
  tool: FileMutationTool,
  paths: readonly string[],
  mutate: FileMutation<T>,
  limit?: FileMutationLimit
): Promise<{ result: T; checkpointId?: string }> {
  return journal ? journal.record(workspace, tool, paths, mutate, limit) : { result: await mutate(() => undefined) };
}

const fileWriteLocks = new Map<string, Promise<void>>();

function normalizeLockKey(absPath: string): string {
  const normalized = path.normalize(absPath);
  return process.platform === "win32" || process.platform === "darwin" ? normalized.toLowerCase() : normalized;
}

async function canonicalWriteKey(absPath: string): Promise<string> {
  try {
    return normalizeLockKey(await fsp.realpath(absPath));
  } catch {}

  let current = path.dirname(absPath);
  const suffix = [path.basename(absPath)];
  while (path.dirname(current) !== current) {
    try {
      return normalizeLockKey(path.join(await fsp.realpath(current), ...suffix));
    } catch {
      suffix.unshift(path.basename(current));
      current = path.dirname(current);
    }
  }
  return normalizeLockKey(path.resolve(absPath));
}

async function acquireWriteKey(key: string): Promise<() => void> {
  const previous = fileWriteLocks.get(key) ?? Promise.resolve();
  let releaseCurrent!: () => void;
  const current = new Promise<void>((resolve) => {
    releaseCurrent = resolve;
  });
  fileWriteLocks.set(key, current);
  await previous;
  return () => {
    releaseCurrent();
    if (fileWriteLocks.get(key) === current) fileWriteLocks.delete(key);
  };
}

export async function withFileWriteLocks<T>(absPaths: string[], task: () => Promise<T> | T): Promise<T> {
  const releases: Array<() => void> = [];
  const keys = [...new Set(await Promise.all(absPaths.map(canonicalWriteKey)))].sort();
  try {
    for (const key of keys) releases.push(await acquireWriteKey(key));
    return await task();
  } finally {
    for (const release of releases.reverse()) release();
  }
}

async function writeText(guard: PathGuard, workspace: Workspace, relPath: string, content: string,
                         original: FileImage | undefined, verifyMacWriteOpen?: VerifyMacWriteOpen): Promise<FilePostimage> {
  const { absPath } = guard.resolve(workspace, relPath, { forWrite: true });
  const buffer = Buffer.from(content, "utf8");
  const verifyPath = () => guard.resolve(workspace, relPath, { forWrite: true });
  const changed = () => new WorkspaceError(`File changed during write: ${relPath}. Read the file again before writing.`);
  if (original) {
    if (verifyMacWriteOpen && !sameFileVersion(original.stat, await inspectFile(absPath))) throw changed();
    const handle = await fsp.open(absPath,
      fs.constants.O_RDWR | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
    let written: fs.Stats;
    try {
      const stat = await handle.stat();
      guard.assertSingleLinkFile(stat);
      if (!sameFileVersion(original.stat, stat) && !await verifyMacWriteOpen?.(relPath, original.stat, stat)) throw changed();
      const before = Buffer.alloc(original.data.length);
      for (let offset = 0; offset < before.length;) {
        const { bytesRead } = await handle.read(before, offset, before.length - offset, offset);
        if (!bytesRead) throw changed();
        offset += bytesRead;
      }
      if (!before.equals(original.data) || !sameFileVersion(stat, await handle.stat()) ||
          !sameFileVersion(stat, await inspectFile(verifyPath().absPath))) throw changed();
      let offset = 0;
      while (offset < buffer.length) {
        const { bytesWritten } = await handle.write(buffer, offset, buffer.length - offset, offset);
        if (bytesWritten === 0) throw new WorkspaceError(`Write made no progress: ${relPath}.`);
        offset += bytesWritten;
      }
      await handle.truncate(buffer.length);
      await handle.sync();
      written = await handle.stat();
    } finally {
      await handle.close();
    }
    const image = await verifyFilePostimage(verifyPath().absPath, relPath, buffer, written, false);
    if (!image || !sameFileVersion(written, image.stat)) throw changed();
    guard.assertSingleLinkFile(image.stat);
    return image;
  }

  const parent = path.dirname(absPath);
  const tempBase = path.join(parent, `.future-worker-write-${randomBytes(12).toString("hex")}`);
  const tempPath = `${tempBase}.tmp`;
  const handle = await fsp.open(tempPath, "wx", 0o666);
  let staged: fs.Stats;
  try {
    await handle.writeFile(buffer);
    await handle.sync();
    try {
      staged = await publishNewFile(tempPath, verifyPath().absPath, {
        data: buffer, mode: 0o666, rollback: `${tempBase}-rollback.tmp`
      });
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "EEXIST") throw changed();
      throw error;
    }
    await fsp.unlink(tempPath);
  } finally {
    await handle.close();
    await fsp.unlink(tempPath).catch(() => undefined);
  }
  return verifyFilePostimage(verifyPath().absPath, relPath, buffer, staged);
}

// The source may exceed the request budget. Full writes retain their own limit.
export function partialEditLimit(config: WorkspaceConfig): number {
  return Math.max(config.maxWriteBytes, config.maxReadScanBytes ?? readScanLimit());
}

async function readWritableText(config: WorkspaceConfig, guard: PathGuard, absPath: string, relPath: string,
                                limit = Math.max(config.maxWriteBytes, config.maxReadBytes)) {
  const image = await readFileImage(absPath, limit, relPath, false);
  if (image) {
    guard.assertSingleLinkFile(image.stat);
    if (image.data.includes(0)) throw new WorkspaceError("Refusing to read binary file.");
  }
  return image;
}

function assertExpectedSha(expectedSha256: string | undefined, actualText: string, relPath: string): void {
  if (!expectedSha256) return;
  const actualSha256 = sha256(actualText);
  if (actualSha256.toLowerCase() !== expectedSha256.toLowerCase()) {
    throw new WorkspaceError(
      `File changed since it was read: ${relPath}. Expected SHA-256 ${expectedSha256}, found ${actualSha256}. Read the file again before writing.`
    );
  }
}

// ponytail: bounded scan window covers normal source files over the read cap; add a separate knob only if real repos need larger files.
export function textScanByteLimit(config: WorkspaceConfig): number {
  return Math.min(2_000_000, config.maxReadBytes * 4);
}

function splitLines(text: string): string[] {
  return text.replace(/\r\n/g, "\n").split("\n");
}

function withLineNumbers(lines: string[], startLine: number): string {
  const width = String(startLine + lines.length - 1).length;
  return lines.map((line, idx) => `${String(startLine + idx).padStart(width, " ")} | ${line}`).join("\n");
}

export function makeUnifiedDiff(oldText: string, newText: string, relPath: string, maxChars = 60_000): DiffResult {
  if (oldText === newText) {
    return { diff: `No changes in ${relPath}.`, additions: 0, deletions: 0, changed: false };
  }

  if (Buffer.byteLength(oldText) > 1_000_000 || Buffer.byteLength(newText) > 1_000_000) {
    return largeFileDiff(oldText, newText, relPath, maxChars);
  }
  const patch = structuredPatch(`a/${relPath}`, `b/${relPath}`, oldText, newText, undefined, undefined,
    { context: 3, timeout: 100, maxEditLength: 4096 });
  if (!patch) {
    return { diff: "", additions: 0, deletions: 0, changed: true, statsIncomplete: true };
  }

  // Compare raw lines first, then map the hunks onto the redacted sources so
  // even a secret whose context lies outside a hunk stays hidden.
  const oldRedacted = redactSensitiveText(oldText);
  const newRedacted = redactSensitiveText(newText);
  const oldLines = oldRedacted === oldText ? undefined : oldRedacted.split("\n");
  const newLines = newRedacted === newText ? undefined : newRedacted.split("\n");
  let additions = 0;
  let deletions = 0;
  for (const hunk of patch.hunks) {
    let oldPosition = hunk.oldStart - 1;
    let newPosition = hunk.newStart - 1;
    hunk.lines = hunk.lines.map(line => {
      const prefix = line[0];
      if (prefix === "-") {
        deletions += 1;
        const masked = oldLines?.[oldPosition];
        oldPosition += 1;
        return masked === undefined ? line : prefix + masked;
      }
      if (prefix === "+") {
        additions += 1;
        const masked = newLines?.[newPosition];
        newPosition += 1;
        return masked === undefined ? line : prefix + masked;
      }
      if (prefix !== " ") return line;
      const before = oldLines?.[oldPosition];
      const after = newLines?.[newPosition];
      oldPosition += 1;
      newPosition += 1;
      const masked = after !== undefined && after !== line.slice(1) ? after : before;
      return masked === undefined ? line : prefix + masked;
    });
  }
  const output = redactSensitiveText(formatPatch(patch, FILE_HEADERS_ONLY)).replace(/\n$/, "");
  const previewTruncated = output.length > maxChars;
  return {
    diff: output.slice(0, maxChars),
    additions,
    deletions,
    changed: true,
    ...(previewTruncated ? { previewTruncated: true } : {})
  };
}

function isHiddenName(name: string): boolean {
  return name.startsWith(".") && name !== "." && name !== "..";
}

export async function repoTree(config: WorkspaceConfig, guard: PathGuard, workspace: Workspace, options: TreeOptions): Promise<TreeResult> {
  const target = guard.resolve(workspace, options.path ?? ".");
  const stat = await fsp.stat(target.absPath);
  if (!stat.isDirectory()) {
    throw new WorkspaceError(`Not a directory: ${target.relPath}`);
  }

  const lines: string[] = [target.relPath === "." ? "." : `${target.relPath}/`];
  let entries = 0;
  let truncated = false;

  async function walk(absDir: string, relDir: string, depth: number, prefix: string): Promise<void> {
    if (depth >= options.maxDepth || truncated) return;
    let dirents = await fsp.readdir(absDir, { withFileTypes: true });
    dirents = dirents
      .filter((entry) => options.includeHidden || !isHiddenName(entry.name))
      .filter((entry) => !guard.isBlockedRelativePath(normalizeRelPath(path.join(relDir, entry.name))))
      .filter((entry) => options.includeIgnored || !isExplorationNoise(entry))
      .sort((a, b) => {
        if (a.isDirectory() && !b.isDirectory()) return -1;
        if (!a.isDirectory() && b.isDirectory()) return 1;
        return a.name.localeCompare(b.name);
      });

    for (let i = 0; i < dirents.length; i += 1) {
      if (entries >= options.maxEntries) {
        truncated = true;
        return;
      }
      const entry = dirents[i];
      const isLast = i === dirents.length - 1;
      const branch = isLast ? "└── " : "├── ";
      const childPrefix = prefix + (isLast ? "    " : "│   ");
      const childAbs = path.join(absDir, entry.name);
      const childRel = normalizeRelPath(path.join(relDir, entry.name));
      const displayName = entry.isDirectory() ? `${entry.name}/` : entry.name;
      lines.push(`${prefix}${branch}${displayName}`);
      entries += 1;
      if (entry.isDirectory()) {
        await walk(childAbs, childRel, depth + 1, childPrefix);
      }
      if (truncated) return;
    }
  }

  await walk(target.absPath, target.relPath === "." ? "" : target.relPath, 0, "");
  if (truncated) lines.push(`...[tree truncated after ${entries} entries]`);
  return { text: lines.join("\n"), entries, truncated };
}

export async function listFiles(
  guard: PathGuard,
  workspace: Workspace,
  options: {
    root?: string;
    glob?: string;
    includeHidden?: boolean;
    excludeExplorationNoise?: boolean;
    prioritizeExploration?: boolean;
    onUnreadableDirectory?: () => void;
    maxFiles: number;
    signal?: AbortSignal;
  }
): Promise<string[]> {
  const target = guard.resolve(workspace, options.root ?? ".");
  const stat = await fsp.stat(target.absPath);
  const files: string[] = [];
  const deferred: string[] = [];

  async function addFile(absFile: string): Promise<void> {
    const rel = displayPath(absFile, workspace.root);
    if (guard.isBlockedRelativePath(rel)) return;
    if (!options.includeHidden && rel.split("/").some(isHiddenName)) return;
    if (options.glob && !minimatch(rel, options.glob, { dot: true })) return;
    files.push(rel);
  }

  async function walk(absDir: string, deferLowPriority: boolean): Promise<void> {
    if (options.signal?.aborted || files.length >= options.maxFiles) return;
    let entries: fs.Dirent[];
    try {
      entries = await fsp.readdir(absDir, { withFileTypes: true });
    } catch {
      options.onUnreadableDirectory?.();
      return;
    }
    entries.sort(options.prioritizeExploration ? compareExplorationEntries : (a, b) => a.name.localeCompare(b.name));
    for (const entry of entries) {
      if (options.signal?.aborted || files.length >= options.maxFiles) return;
      const abs = path.join(absDir, entry.name);
      const rel = displayPath(abs, workspace.root);
      if (guard.isBlockedRelativePath(rel)) continue;
      if (!options.includeHidden && rel.split("/").some(isHiddenName)) continue;
      if (options.excludeExplorationNoise && isExplorationNoise(entry)) continue;
      if (deferLowPriority && isLowPriorityDirectory(entry)) deferred.push(abs);
      else if (entry.isDirectory()) await walk(abs, deferLowPriority);
      else if (entry.isFile()) await addFile(abs);
    }
  }

  if (stat.isFile()) await addFile(target.absPath);
  else await walk(target.absPath, Boolean(options.prioritizeExploration));
  // Defer these across the discovered tree so a nested output directory in an
  // early source tree cannot exhaust the budget before another source tree.
  for (const directory of deferred) {
    if (options.signal?.aborted || files.length >= options.maxFiles) break;
    await walk(directory, false);
  }
  return files;
}

export async function readTextFile(
  config: WorkspaceConfig,
  guard: PathGuard,
  workspace: Workspace,
  filePath: string,
  options: { startLine?: number; endLine?: number; maxBytes?: number } = {}
): Promise<ReadFileResult> {
  const resolved = guard.resolve(workspace, filePath);
  const maxBytes = Math.min(options.maxBytes ?? config.maxReadBytes, config.maxReadBytes);
  const hasRange = options.startLine !== undefined || options.endLine !== undefined;
  await guard.assertTextFile(resolved.absPath, hasRange ? textScanByteLimit(config) : maxBytes);
  const buffer = await fsp.readFile(resolved.absPath);
  const text = buffer.toString("utf8");
  const allLines = splitLines(text);
  const totalLines = allLines.length;
  const startLine = Math.max(1, Math.floor(options.startLine ?? 1));
  const endLine = Math.min(totalLines, Math.floor(options.endLine ?? totalLines));
  if (endLine < startLine) {
    throw new WorkspaceError(`end_line (${endLine}) must be >= start_line (${startLine}).`);
  }
  const selected = allLines.slice(startLine - 1, endLine);
  const numbered = withLineNumbers(selected, startLine);
  if (hasRange && Buffer.byteLength(numbered, "utf8") > maxBytes) {
    throw new WorkspaceError(`Selected line range is too large. Limit: ${maxBytes} bytes.`);
  }
  const truncated = startLine > 1 || endLine < totalLines;
  return {
    path: resolved.relPath,
    text: numbered,
    startLine,
    endLine,
    totalLines,
    bytes: buffer.byteLength,
    sha256: sha256(text),
    truncated
  };
}

export async function writeTextFile(
  config: WorkspaceConfig,
  guard: PathGuard,
  workspace: Workspace,
  filePath: string,
  content: string,
  options: { createDirs?: boolean; overwrite?: boolean; expectedSha256?: string; journal?: FileMutationJournal } = {}
): Promise<{ path: string; bytes: number; sha256: string; existed: boolean; diff: DiffResult; checkpointId?: string }> {
  const resolved = guard.resolve(workspace, filePath, { forWrite: true });
  const contentBytes = Buffer.byteLength(content, "utf8");
  if (contentBytes > config.maxWriteBytes) {
    throw new WorkspaceError(`Write content is too large (${contentBytes} bytes). Limit: ${config.maxWriteBytes} bytes.`);
  }
  const writeSecret = findSecretMatch(content);
  if (writeSecret) {
    const safeLabel = resolved.relPath.replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}`]/gu, " ").trim().slice(0, 200);
    throw new WorkspaceError(`Secret-looking content is blocked from write (${safeLabel}:${writeSecret.line}, rule: ${writeSecret.rule}). Use placeholders such as [REDACTED_SECRET] in handoff files.`);
  }

  return withFileWriteLocks([resolved.absPath], async () => {
    guard.resolve(workspace, resolved.relPath, { forWrite: true });
    const original = await readWritableText(config, guard, resolved.absPath, resolved.relPath);
    const existed = original !== undefined;
    const oldText = original?.data.toString("utf8") ?? "";

    if (existed && options.overwrite === false) {
      throw new WorkspaceError(`File already exists and overwrite=false: ${resolved.relPath}`);
    }
    if (options.expectedSha256 && !existed) {
      throw new WorkspaceError(`File does not exist, so expected_sha256 cannot be verified: ${resolved.relPath}`);
    }
    if (existed) assertExpectedSha(options.expectedSha256, oldText, resolved.relPath);
    const diff = makeUnifiedDiff(oldText, content, resolved.relPath);
    const { checkpointId } = await recordFileMutation(options.journal, workspace, "write", [resolved.relPath], async (publish, verifyOpen) => {
      if (options.createDirs) {
        const destination = guard.resolve(workspace, resolved.relPath, { forWrite: true });
        await fsp.mkdir(path.dirname(destination.absPath), { recursive: true });
      }
      publish(resolved.relPath, await writeText(guard, workspace, resolved.relPath, content, original, verifyOpen));
    }, { afterBytes: contentBytes });
    return { path: resolved.relPath, bytes: contentBytes, sha256: sha256(content), existed, diff, ...(checkpointId ? { checkpointId } : {}) };
  });
}

export async function editTextFile(
  config: WorkspaceConfig,
  guard: PathGuard,
  workspace: Workspace,
  filePath: string,
  oldText: string,
  newText: string,
  options: {
    replaceAll?: boolean; expectedReplacements?: number; expectedSha256?: string; journal?: FileMutationJournal;
    startLine?: number; endLine?: number; edits?: readonly TextEdit[];
  } = {}
): Promise<{ path: string; replacements: number; bytes: number; sha256: string; diff: DiffResult; checkpointId?: string }> {
  if (options.edits !== undefined && (oldText || newText || options.replaceAll ||
      options.expectedReplacements !== undefined || options.startLine !== undefined || options.endLine !== undefined)) {
    throw new WorkspaceError("Use edits or old_text and new_text, not both.");
  }
  const edits = options.edits ?? [{
    old_text: oldText, new_text: newText, replace_all: options.replaceAll,
    expected_replacements: options.expectedReplacements, start_line: options.startLine, end_line: options.endLine
  }];
  validateTextEdits(edits, config.maxWriteBytes);
  const limit = partialEditLimit(config);
  const resolved = guard.resolve(workspace, filePath, { forWrite: true });
  return withFileWriteLocks([resolved.absPath], async () => {
    guard.resolve(workspace, resolved.relPath, { forWrite: true });
    const original = await readWritableText(config, guard, resolved.absPath, resolved.relPath, limit);
    if (!original) throw new WorkspaceError(`File does not exist: ${resolved.relPath}.`);
    const before = original.data.toString("utf8");
    if (!Buffer.from(before).equals(original.data)) throw new WorkspaceError("Edits require valid UTF-8 text.");
    assertExpectedSha(options.expectedSha256, before, resolved.relPath);

    const { text: after, replacements } = applyTextEdits(before, edits, resolved.relPath,
      Math.min(limit, original.data.length + config.maxWriteBytes),
      !options.edits && options.startLine === undefined && options.endLine === undefined);
    const afterBytes = Buffer.byteLength(after);
    const editSecret = findSecretMatch(after);
    if (editSecret) {
      const safeLabel = resolved.relPath.replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}`]/gu, " ").trim().slice(0, 200);
      throw new WorkspaceError(`Secret-looking content is blocked from edit (${safeLabel}:${editSecret.line}, rule: ${editSecret.rule}). Use placeholders such as [REDACTED_SECRET] in handoff files.`);
    }

    const diff = makeUnifiedDiff(before, after, resolved.relPath);
    const { checkpointId } = await recordFileMutation(options.journal, workspace, "edit", [resolved.relPath],
      async (publish, verifyOpen) => publish(resolved.relPath, await writeText(guard, workspace, resolved.relPath, after, original, verifyOpen)),
      { afterBytes });
    return { path: resolved.relPath, replacements, bytes: afterBytes, sha256: sha256(after), diff, ...(checkpointId ? { checkpointId } : {}) };
  });
}
