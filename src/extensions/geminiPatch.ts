import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { checkpointConfigurations, effectiveGeminiFileTools, type WorkspaceConfig } from "../config.js";
import { fileDigest, readFileImage, type FileImage } from "../fileImages.js";
import { publishFileChanges } from "../filePublish.js";
import { makeUnifiedDiff, partialEditLimit, recordFileMutation, withFileWriteLocks, type FileMutationJournal } from "../fsOps.js";
import { gitExecutable } from "../gitOps.js";
import { WorkspaceError, isSubpath, type PathGuard, type Workspace } from "../guard.js";
import { findSecretMatch, hasSecretValue, redactSensitiveText } from "../redact.js";
import { applyTextEdits, validateTextEdits, type TextEdit } from "../textEdits.js";

export const MAX_GEMINI_PATCH_PATHS = 32;
const MAX_BYTES = 8 * 1024 * 1024;
const GIT_MAX_OUTPUT_BYTES = 128_000;
const MAX_STRUCTURED_HUNKS = 128;
const MAX_DIFF_PREVIEW = 24_000;
const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });

export interface CandidateFileChange {
  path: string;
  expected_sha256: string | null;
  sha256: string;
  content: string;
}

type Change = { relative: string; before?: FileImage; after?: { data: Buffer; stat: Pick<FileImage["stat"], "mode"> } };
type PatchFileReceipt =
  | { path: string; status: "created" | "updated"; sha256_after: string }
  | { path: string; status: "deleted"; sha256_after: null }
  | { path: string; status: "unchanged"; sha256_at_check: string | null };

function includeDirectPatchReceipts(config: WorkspaceConfig): boolean {
  const mode = effectiveGeminiFileTools(config);
  return mode === "batch" || mode === "compact";
}

export interface GeminiTextChange {
  path: string;
  expected_sha256: string | null;
  edits?: readonly TextEdit[];
  content?: string;
}

type GeminiReviewChange = { path: string; before_sha256: string; unified_diff: string };
type ReviewOptions = { changes: readonly GeminiReviewChange[]; dryRun: boolean };

function safeDiagnosticLabel(label: string): string {
  return label.replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}`]/gu, " ").trim().slice(0, 200);
}

function secretBlockedMessage(label: string, match: { line: number; rule: string }): string {
  return `Secret-looking patched content is blocked (${safeDiagnosticLabel(label)}:${match.line}, rule: ${match.rule}).`;
}

function decode(bytes: Buffer): string {
  try {
    const text = decoder.decode(bytes);
    if (text.includes("\0")) throw new Error();
    return text;
  } catch {
    throw new WorkspaceError("Patches support UTF-8 text only.");
  }
}

async function readImage(filename: string, maximum: number, relative: string, verifyText = true): Promise<FileImage | undefined> {
  const image = await readFileImage(filename, maximum, relative);
  if (image) {
    if ((image.stat.mode & 0o7000) !== 0) throw new WorkspaceError("Unsupported patch target mode.");
    if (verifyText) decode(image.data);
  }
  return image;
}

async function guardedPath(guard: PathGuard, workspace: Workspace, relative: string, createParents = false): Promise<string> {
  if (relative.length > 1024 || relative.startsWith("~") || /[\\\x00-\x1f\x7f]/.test(relative) ||
      relative.split("/").some(part => !part || part === "." || part === "..") ||
      guard.isBlockedRelativePath(relative.toLowerCase())) {
    throw new WorkspaceError("Patch targets must be allowed canonical workspace-relative paths.");
  }
  const resolved = guard.resolve(workspace, relative, { forWrite: true });
  const parent = path.dirname(resolved.absPath);
  if (resolved.relPath !== relative || await fsp.realpath(workspace.root) !== workspace.root) {
    throw new WorkspaceError("Patch target workspace changed.");
  }
  let existing = parent;
  for (;;) {
    const real = await fsp.realpath(existing).catch(() => undefined);
    if (real === existing) break;
    if (real !== undefined || !createParents || existing === workspace.root) {
      throw new WorkspaceError("Patch targets require a parent directory without symlinks.");
    }
    const entry = await fsp.lstat(existing).catch((error: unknown) => {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    });
    if (entry) throw new WorkspaceError("Patch targets cannot traverse a symlink or non-directory.");
    existing = path.dirname(existing);
  }
  return resolved.absPath;
}

async function gitApply(config: WorkspaceConfig, stage: string, patch: string, flags: string[]): Promise<Buffer> {
  const binary = process.platform === "win32" ? gitExecutable(config) : "/usr/bin/git";
  return new Promise((resolve, reject) => {
    const child = spawn(binary, ["apply", "--whitespace=nowarn", ...flags, "-"], {
      cwd: stage,
      stdio: ["pipe", "pipe", "ignore"],
      windowsHide: true,
      env: {
        HOME: stage,
        PATH: process.platform === "win32" ? process.env.PATH : "/usr/bin:/bin",
        ...(process.platform === "win32" && process.env.SystemRoot ? { SystemRoot: process.env.SystemRoot } : {}),
        LC_ALL: "C",
        GIT_ATTR_NOSYSTEM: "1",
        GIT_CONFIG_NOSYSTEM: "1",
        GIT_CONFIG_GLOBAL: process.platform === "win32" ? "NUL" : "/dev/null",
        GIT_CEILING_DIRECTORIES: path.dirname(stage)
      }
    });
    const chunks: Buffer[] = [];
    let bytes = 0;
    const timer = setTimeout(() => child.kill("SIGKILL"), 5_000);
    child.stdout.on("data", (chunk: Buffer) => {
      bytes += chunk.length;
      if (bytes > GIT_MAX_OUTPUT_BYTES) child.kill("SIGKILL");
      else chunks.push(chunk);
    });
    child.stdin.on("error", () => child.kill("SIGKILL"));
    child.on("error", () => reject(new WorkspaceError("The isolated patch parser is unavailable.")));
    child.on("close", code => {
      clearTimeout(timer);
      if (code !== 0 || bytes > GIT_MAX_OUTPUT_BYTES) {
        reject(new WorkspaceError("The unified diff could not be applied to the verified files."));
        return;
      }
      resolve(Buffer.concat(chunks));
    });
    child.stdin.end(patch);
  });
}

function parseTargets(output: Buffer, maximumPaths: number): Array<{ relative: string; additions: number; deletions: number }> {
  const records = output.toString("utf8").split("\0");
  if (!Buffer.from(output.toString("utf8")).equals(output)) {
    throw new WorkspaceError("A patch target path is not valid UTF-8.");
  }
  if (records.pop() !== "" || !records.length || records.length > maximumPaths) {
    throw new WorkspaceError("Invalid patch target list.");
  }
  const targets = records.map(record => {
    const match = /^(\d+)\t(\d+)\t(.+)$/.exec(record);
    if (!match) throw new WorkspaceError("Patch targets must be regular text files.");
    return { relative: match[3], additions: Number(match[1]), deletions: Number(match[2]) };
  });
  assertUniquePaths(targets.map(target => target.relative));
  return targets;
}

function assertUniquePaths(paths: readonly string[]): void {
  const keys = new Set(paths.map(relative => relative.normalize("NFD").toLowerCase()));
  if (keys.size !== paths.length) throw new WorkspaceError("Patch targets must be unique.");
}

function assertPatchAllowed(config: WorkspaceConfig, workspace: Workspace, journal: FileMutationJournal | undefined): void {
  if (!config.geminiProfile || config.writeMode !== "workspace" || !config.geminiWritableRoots?.includes(workspace.root)) {
    throw new WorkspaceError("This workspace is not writable.");
  }
  if (!journal && checkpointConfigurations(config).some(({ root }) =>
    isSubpath(workspace.root, root) || isSubpath(root, workspace.root)
  )) {
    throw new WorkspaceError("The protected workspace requires a checkpoint journal.");
  }
}

async function finishPatch(
  guard: PathGuard, workspace: Workspace, changes: Change[], journal: FileMutationJournal | undefined,
  summary: { diff: string; additions: number; deletions: number; statsIncomplete?: true; previewTruncated?: true },
  { createParents = false, dryRun = false, includeReceipts = false } = {}
) {
  const changed = changes.filter(({ before, after }) =>
    before && after ? !before.data.equals(after.data) : Boolean(before || after)
  );
  const verified = includeReceipts ? new Map<string, string | null>() : undefined;
  const { checkpointId } = changed.length && !dryRun
    ? await recordFileMutation(journal, workspace, "apply_patch", changed.map(change => change.relative),
      (publish) => publishFileChanges(
        (relative) => guardedPath(guard, workspace, relative, createParents),
        changed.map(({ relative, before, after }) => ({ relative, before,
          after: after && {
            data: after.data,
            mode: (before ?? after).stat.mode,
            metadata: before && process.platform !== "win32" ? "current" : undefined
          } })),
        (relative, postimage) => {
          publish(relative, postimage);
          verified?.set(relative, postimage?.sha256 ?? null);
        }, "patch"),
      { afterBytes: Math.max(...changed.map(change => change.after?.data.length ?? 0)) })
    : {};
  if (verified && verified.size !== changed.length) {
    throw new WorkspaceError("Patch publication could not be confirmed for every file. Check the workspace before retrying.");
  }
  const files = verified && changes.map(({ relative: path, before }): PatchFileReceipt => {
    const digest = verified.get(path);
    if (digest === undefined) return { path, status: "unchanged", sha256_at_check: before ? fileDigest(before.data) : null };
    if (digest === null) return { path, status: "deleted", sha256_after: null };
    return { path, status: before ? "updated" : "created", sha256_after: digest };
  });
  return {
    paths: changes.map(change => change.relative),
    stdout: "",
    stderr: "",
    ...summary,
    changed: changed.length > 0,
    changedFiles: changed.length,
    checkpointId,
    ...(files && { files })
  };
}

export async function applyGeminiPatch(
  config: WorkspaceConfig, guard: PathGuard, workspace: Workspace,
  patch: string, expected: Record<string, string | null>, journal?: FileMutationJournal
) {
  assertPatchAllowed(config, workspace, journal);
  return applyVerifiedTextPatch(config, guard, workspace, patch, expected, journal, MAX_GEMINI_PATCH_PATHS);
}

export function applyGeminiReviewPatch(
  config: WorkspaceConfig, guard: PathGuard, workspace: Workspace, review: ReviewOptions, journal?: FileMutationJournal
) {
  assertPatchAllowed(config, workspace, journal);
  const { changes } = review;
  assertUniquePaths(changes.map(change => change.path));
  const patch = changes.map(change => change.unified_diff.endsWith("\n") ? change.unified_diff : change.unified_diff + "\n").join("");
  const expected = Object.fromEntries(changes.map(change => [change.path, change.before_sha256]));
  return applyVerifiedTextPatch(config, guard, workspace, patch, expected, journal, MAX_GEMINI_PATCH_PATHS, review);
}

export async function applyGeminiCandidateChanges(
  config: WorkspaceConfig, guard: PathGuard, workspace: Workspace,
  files: readonly CandidateFileChange[],
  dryRun: boolean, journal?: FileMutationJournal, beforePublish?: () => void
) {
  assertPatchAllowed(config, workspace, journal);
  if (!files.length || files.length > MAX_GEMINI_PATCH_PATHS) {
    throw new WorkspaceError("The task needs a bounded, nonempty change set.");
  }
  assertUniquePaths(files.map(file => file.path));
  const absolute = await Promise.all(files.map(file => guardedPath(guard, workspace, file.path, true)));
  return withFileWriteLocks(absolute, async () => {
    const changes: Change[] = [];
    let diff = "";
    let additions = 0;
    let deletions = 0;
    let remaining = MAX_BYTES;
    const previewBudget = 32 * 1024;
    for (const [index, file] of files.entries()) {
      const filename = await guardedPath(guard, workspace, file.path, true);
      if (filename !== absolute[index]) throw new WorkspaceError("A task target changed before acquiring its lock.", "apply_conflict");
      const before = await readImage(filename, Math.min(remaining, config.maxWriteBytes), file.path);
      if ((before ? fileDigest(before.data) : null) !== file.expected_sha256) {
        throw new WorkspaceError(`Task conflicts with current file: ${file.path}. No files were applied.`, "apply_conflict");
      }
      const data = Buffer.from(file.content, "utf8");
      if (data.length > Math.min(remaining, config.maxWriteBytes) || fileDigest(data) !== file.sha256 ||
          data.includes(0) || hasSecretValue(file.content)) {
        throw new WorkspaceError("The saved candidate is incomplete or exceeds the workspace publication policy.");
      }
      remaining -= Math.max(before?.data.length ?? 0, data.length);
      const change = makeUnifiedDiff(before ? decode(before.data) : "", file.content, file.path, previewBudget);
      const section = `${before ? "Update" : "Create"} ${file.path}\n${!before && !data.length ? "(empty file)" : change.diff}`;
      diff += (diff ? "\n\n" : "") + section;
      if (change.statsIncomplete || change.previewTruncated || Buffer.byteLength(diff) > previewBudget) {
        throw new WorkspaceError("A complete task preview exceeds the review limit. Submit a smaller implementation task.");
      }
      additions += change.additions;
      deletions += change.deletions;
      changes.push({ relative: file.path, before, after: { data, stat: { mode: before?.stat.mode ?? 0o644 } } });
    }
    if (!dryRun) beforePublish?.();
    return finishPatch(guard, workspace, changes, journal, { diff, additions, deletions }, { createParents: true, dryRun });
  });
}

async function applyVerifiedTextPatch(
  config: WorkspaceConfig, guard: PathGuard, workspace: Workspace, patch: string,
  expected: Record<string, string | null> | undefined, journal: FileMutationJournal | undefined, maximumPaths: number,
  review?: ReviewOptions
) {
  const createParents = expected === undefined;
  const fileLimit = review ? config.maxWriteBytes : partialEditLimit(config);
  const totalLimit = review ? MAX_BYTES : Math.max(MAX_BYTES, fileLimit);
  if (!patch.trim() || Buffer.byteLength(patch) > Math.min(config.maxWriteBytes, MAX_BYTES) ||
      Buffer.from(patch).toString("utf8") !== patch || patch.includes("\0") ||
      /^(?:(?:rename|copy) (?:from|to) |(?:old|new) mode |GIT binary patch|Binary files |(?:new|deleted) file mode (?!100(?:644|755)\r?$)|index [0-9a-f]+\.\.[0-9a-f]+ (?!100(?:644|755)\r?$))/m.test(patch)) {
    throw new WorkspaceError("Provide a bounded regular text patch without secrets, renames, or mode changes.");
  }
  const patchSecret = findSecretMatch(patch);
  if (patchSecret) {
    throw new WorkspaceError(`Provide a bounded regular text patch without secrets, renames, or mode changes (patch:${patchSecret.line}, rule: ${patchSecret.rule}).`);
  }

  let staging: string | undefined;
  try {
    const stage = await fsp.mkdtemp(path.join(await fsp.realpath(os.tmpdir()), "future-worker-patch-"));
    staging = stage;
    if (config.allowedRoots.some(root => isSubpath(stage, root))) {
      throw new WorkspaceError("An isolated patch staging directory is unavailable.");
    }
    const targets = parseTargets(await gitApply(config, stage, patch, ["--numstat", "-z"]), maximumPaths);
    const paths = targets.map(target => target.relative);
    if (expected && (Object.keys(expected).length !== paths.length || paths.some(relative =>
      !Object.hasOwn(expected, relative) || (expected[relative] !== null && !/^[a-f0-9]{64}$/.test(expected[relative]))))) {
      throw new WorkspaceError("Provide a SHA-256 or null for every patch target, with no extra paths.");
    }
    for (const change of review?.changes ?? []) {
      const header = `--- a/${change.path}\n+++ b/${change.path}\n@@ `;
      if (!change.unified_diff.startsWith(header)) throw new WorkspaceError("Invalid existing-file VM review diff.");
      const [target] = parseTargets(await gitApply(config, stage, change.unified_diff, ["--numstat", "-z"]), 1);
      if (target.relative !== change.path) throw new WorkspaceError("Each VM review diff must match its recorded path.");
    }
    const absolute = await Promise.all(paths.map(relative => guardedPath(guard, workspace, relative, createParents)));
    return await withFileWriteLocks(absolute, async () => {
      const changes: Change[] = [];
      const conflicts: string[] = [];
      let beforeBytes = 0;
      for (const [index, relative] of paths.entries()) {
        const filename = await guardedPath(guard, workspace, relative, createParents);
        if (review && filename !== absolute[index]) throw new WorkspaceError("A patch target changed before acquiring its lock.");
        const before = await readImage(filename, Math.min(totalLimit - beforeBytes, fileLimit), relative, !review);
        const digest = before ? createHash("sha256").update(before.data).digest("hex") : null;
        if (expected && expected[relative] !== digest) {
          if (review) { conflicts.push(relative); continue; }
          throw new WorkspaceError(`Patch precondition failed for ${relative}. Read the file or verify that it is absent.`);
        }
        if (before) {
          if (review) decode(before.data);
          beforeBytes += before.data.length;
          const staged = path.join(stage, relative);
          await fsp.mkdir(path.dirname(staged), { recursive: true });
          await fsp.writeFile(staged, before.data, { flag: "wx", mode: before.stat.mode & 0o777 });
        }
        changes.push({ relative, before });
      }
      if (conflicts.length) {
        throw new WorkspaceError(`VM review conflicts with current files: ${conflicts.join(", ")}. No files were applied.`);
      }

      await gitApply(config, stage, patch, []);
      let afterBytes = 0;
      for (const change of changes) {
        const after = await readImage(path.join(stage, change.relative),
          Math.min(totalLimit - afterBytes, change.before ? fileLimit : config.maxWriteBytes), change.relative);
        if (review && !after) throw new WorkspaceError("VM review diffs must preserve their existing files.");
        if (after) {
          const decodedAfter = decode(after.data);
          const match = findSecretMatch(decodedAfter);
          if (match) {
            throw new WorkspaceError(secretBlockedMessage(change.relative, match));
          }
        }
        change.after = after;
        afterBytes += after?.data.length ?? 0;
      }
      return finishPatch(guard, workspace, changes, journal, {
        diff: redactSensitiveText(patch.trimEnd()),
        additions: targets.reduce((sum, target) => sum + target.additions, 0),
        deletions: targets.reduce((sum, target) => sum + target.deletions, 0)
      }, { createParents, dryRun: review?.dryRun,
        includeReceipts: expected !== undefined && review === undefined && includeDirectPatchReceipts(config) });
    });
  } catch (error) {
    if (error instanceof WorkspaceError) throw error;
    throw new WorkspaceError("Patch staging or file verification failed.");
  } finally {
    if (staging) await fsp.rm(staging, { force: true, recursive: true }).catch(() => undefined);
  }
}

export async function applyGeminiEdits(
  config: WorkspaceConfig, guard: PathGuard, workspace: Workspace,
  targets: readonly GeminiTextChange[], journal?: FileMutationJournal
) {
  assertPatchAllowed(config, workspace, journal);
  if (!Array.isArray(targets) || !targets.length || targets.length > MAX_GEMINI_PATCH_PATHS) {
    throw new WorkspaceError(`Provide between 1 and ${MAX_GEMINI_PATCH_PATHS} structured patch targets.`);
  }
  let inputRemaining = Math.min(config.maxWriteBytes, MAX_BYTES);
  let hunks = 0;
  for (const target of targets) {
    if (!target || typeof target.path !== "string" || !target.path ||
        (target.expected_sha256 !== null &&
          (typeof target.expected_sha256 !== "string" || !/^[a-f0-9]{64}$/.test(target.expected_sha256)))) {
      throw new WorkspaceError("Provide a canonical path and either the current SHA-256 or null for each target.");
    }
    const hasEdits = target.edits !== undefined;
    const hasContent = target.content !== undefined;
    if (hasEdits === hasContent) {
      throw new WorkspaceError("Each change must provide either edits or content, not both.");
    }
    if (hasEdits) {
      if (target.expected_sha256 === null) {
        throw new WorkspaceError("Partial edits require a non-null expected_sha256 from read.");
      }
      inputRemaining -= Buffer.byteLength(target.path) + target.expected_sha256.length;
      inputRemaining -= validateTextEdits(target.edits!, inputRemaining);
      hunks += target.edits!.length;
      if (hunks > MAX_STRUCTURED_HUNKS) throw new WorkspaceError(`A structured patch supports at most ${MAX_STRUCTURED_HUNKS} edits.`);
    } else {
      if (typeof target.content !== "string" || target.content.includes("\0")) {
        throw new WorkspaceError("Patches support UTF-8 text only.");
      }
      const contentBytes = Buffer.byteLength(target.content, "utf8");
      if (contentBytes > config.maxWriteBytes) {
        throw new WorkspaceError(`File exceeds write limit of ${config.maxWriteBytes} bytes.`);
      }
      inputRemaining -= Buffer.byteLength(target.path) + (target.expected_sha256?.length ?? 4) + contentBytes;
      if (inputRemaining < 0) throw new WorkspaceError("Patch exceeds the maximum write size.");
    }
  }
  assertUniquePaths(targets.map(target => target.path));
  const hasCreates = targets.some(target => target.expected_sha256 === null);

  try {
    const absolute = await Promise.all(
      targets.map(target => guardedPath(guard, workspace, target.path, target.expected_sha256 === null))
    );
    return await withFileWriteLocks(absolute, async () => {
      const changes: Change[] = [];
      const identities = new Set<string>();
      const fileLimit = partialEditLimit(config);
      let beforeRemaining = Math.max(MAX_BYTES, fileLimit);
      let afterRemaining = beforeRemaining;
      let additions = 0;
      let deletions = 0;
      let diff = "";
      let previewTruncated = false;
      let statsIncomplete = false;
      const appendPreview = (original: string, updated: string, relative: string) => {
        const remaining = Math.max(0, MAX_DIFF_PREVIEW - diff.length);
        const preview = makeUnifiedDiff(original, updated, relative, remaining);
        additions += preview.additions;
        deletions += preview.deletions;
        statsIncomplete ||= preview.statsIncomplete === true;
        const separator = diff && preview.diff ? "\n" : "";
        previewTruncated ||= preview.previewTruncated === true || separator.length + preview.diff.length > remaining;
        diff += (separator + preview.diff).slice(0, remaining);
      };
      for (const [index, target] of targets.entries()) {
        const { path: relative, expected_sha256: expectedSha, edits, content } = target;
        const isCreate = expectedSha === null;
        const filename = await guardedPath(guard, workspace, relative, isCreate);
        if (filename !== absolute[index]) throw new WorkspaceError("A patch target changed before acquiring its lock.");
        if (isCreate) {
          const existing = await fsp.lstat(filename).then(() => true, (error: unknown) => {
            if ((error as NodeJS.ErrnoException)?.code === "ENOENT") return false;
            throw error;
          });
          if (existing) {
            throw new WorkspaceError(`Patch precondition failed for ${relative}. File already exists.`);
          }
          const nextText = content!;
          const secretMatch = findSecretMatch(nextText);
          if (secretMatch) throw new WorkspaceError(secretBlockedMessage(relative, secretMatch));
          const data = Buffer.from(nextText, "utf8");
          if (data.length > afterRemaining) throw new WorkspaceError("Patch exceeds the maximum write size.");
          afterRemaining -= data.length;
          changes.push({ relative, before: undefined, after: { data, stat: { mode: 0o644 } } });
          if (nextText.length > 0) appendPreview("", nextText, relative);
          continue;
        }
        const before = await readImage(filename, Math.min(beforeRemaining, fileLimit), relative);
        if (!before || createHash("sha256").update(before.data).digest("hex") !== expectedSha) {
          throw new WorkspaceError(`Patch precondition failed for ${relative}. Read the existing file again.`);
        }
        const identity = `${before.stat.dev}:${before.stat.ino}`;
        if (identities.has(identity)) throw new WorkspaceError("Patch targets must be unique.");
        identities.add(identity);
        beforeRemaining -= before.data.length;

        const original = decode(before.data);
        const nextText = edits !== undefined
          ? applyTextEdits(original, edits, relative, Math.min(afterRemaining, fileLimit, before.data.length + config.maxWriteBytes)).text
          : content!;
        const secretMatch = findSecretMatch(nextText);
        if (secretMatch) throw new WorkspaceError(secretBlockedMessage(relative, secretMatch));
        const data = Buffer.from(nextText, "utf8");
        if (data.length > afterRemaining) throw new WorkspaceError("Patch exceeds the maximum write size.");
        afterRemaining -= data.length;
        changes.push({ relative, before, after: { data, stat: before.stat } });
        if (original !== nextText) appendPreview(original, nextText, relative);
      }
      return finishPatch(guard, workspace, changes, journal, {
        diff, additions, deletions,
        ...(statsIncomplete ? { statsIncomplete: true } : {}),
        ...(previewTruncated ? { previewTruncated: true } : {})
      }, { createParents: hasCreates, includeReceipts: includeDirectPatchReceipts(config) });
    });
  } catch (error) {
    if (error instanceof WorkspaceError) throw error;
    throw new WorkspaceError("The structured patch or file verification failed.");
  }
}
