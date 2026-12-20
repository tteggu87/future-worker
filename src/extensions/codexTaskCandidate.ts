import { createHash } from "node:crypto";
import { constants } from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";
import { z } from "zod";
import type { WorkspaceConfig } from "../config.js";
import { WorkspaceError, isSubpath, PathGuard, type Workspace } from "../guard.js";
import { cleanGeminiJobOutput, validGeminiSnapshotTarget } from "./geminiJobQueue.js";
import { MAX_GEMINI_PATCH_PATHS } from "./geminiPatch.js";
import {
  isAllowedGeminiSnapshotText, MAX_GEMINI_SNAPSHOT_FILE_BYTES, MAX_GEMINI_SNAPSHOT_TOTAL_BYTES,
  readGeminiSnapshotTarget
} from "./geminiSnapshot.js";

const digest = z.string().regex(/^[a-f0-9]{64}$/);
export const codexTaskChangeSchema = z.strictObject({
  path: z.string().min(1).max(1024), expected_sha256: digest.nullable(), sha256: digest, content: z.string()
});
export type CodexTaskChange = z.infer<typeof codexTaskChangeSchema>;
type FileImage = { hash: string; mode: number };
export interface CandidateBaseline {
  files: Map<string, FileImage>;
  directories: Map<string, number>;
}

const MAX_PROPOSAL_BYTES = 112 * 1024;
const sha256 = (bytes: Buffer | string) => createHash("sha256").update(bytes).digest("hex");
const unsupported = () => new WorkspaceError(
  "The candidate includes an unsupported, private, oversized or unstable change. Return a complete proposal limited to regular text files."
);
const conflict = () => new WorkspaceError(
  "The previous proposal's baseline no longer matches this snapshot. Review the current workspace and submit a new task."
);

async function scanCandidate(
  candidate: string, config: WorkspaceConfig, signal: AbortSignal,
  visit?: (relative: string, bytes: Buffer, image: FileImage) => Promise<void>
): Promise<CandidateBaseline> {
  const image: CandidateBaseline = { files: new Map(), directories: new Map() };
  const candidateConfig = { ...config, allowedRoots: [candidate] };
  let entries = 0;
  let bytesRead = 0;
  async function descend(relative: string, depth: number): Promise<void> {
    signal.throwIfAborted();
    const directory = path.join(candidate, relative);
    const before = await fs.lstat(directory);
    if (!before.isDirectory() || await fs.realpath(directory) !== directory || depth > 32) throw unsupported();
    image.directories.set(relative, before.mode & 0o7777);
    for await (const entry of await fs.opendir(directory)) {
      signal.throwIfAborted();
      if (++entries > 12_000) throw unsupported();
      const name = relative ? relative + "/" + entry.name : entry.name;
      if (!validGeminiSnapshotTarget(name) || Buffer.byteLength(entry.name) > 240 || name.length > 1024) throw unsupported();
      const target = path.join(candidate, name);
      const stat = await fs.lstat(target);
      if (stat.isDirectory()) {
        await descend(name, depth + 1);
        continue;
      }
      bytesRead += stat.size;
      if (!stat.isFile() || stat.nlink !== 1 || stat.size > MAX_GEMINI_SNAPSHOT_FILE_BYTES ||
          image.files.size >= 6000 || bytesRead > MAX_GEMINI_SNAPSHOT_TOTAL_BYTES) throw unsupported();
      const bytes = await readGeminiSnapshotTarget(candidateConfig, candidate, name);
      const after = await fs.lstat(target);
      if (!bytes || !isAllowedGeminiSnapshotText(bytes, config.authToken) || stat.ino !== after.ino ||
          stat.dev !== after.dev || stat.ctimeMs !== after.ctimeMs || stat.mode !== after.mode) throw unsupported();
      const file = { hash: sha256(bytes), mode: stat.mode & 0o7777 };
      image.files.set(name, file);
      await visit?.(name, bytes, file);
    }
    const after = await fs.lstat(directory);
    if (before.dev !== after.dev || before.ino !== after.ino || before.ctimeMs !== after.ctimeMs ||
        await fs.realpath(directory) !== directory) throw unsupported();
  }
  await descend("", 0);
  return image;
}

export async function snapshotCandidateBaseline(candidate: string, config: WorkspaceConfig, signal: AbortSignal) {
  return scanCandidate(candidate, config, signal);
}

async function assertAbsent(root: string, relative: string): Promise<void> {
  let current = root;
  if (await fs.realpath(root) !== root) throw conflict();
  for (const name of relative.split("/")) {
    current = path.join(current, name);
    try {
      const stat = await fs.lstat(current);
      if (!stat.isDirectory() || current === path.join(root, relative) || await fs.realpath(current) !== current) throw conflict();
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
      throw error;
    }
  }
}

export async function collectCodexTaskChanges(
  candidate: string, config: WorkspaceConfig, workspace: Workspace, baseline: CandidateBaseline,
  paths: readonly string[], signal: AbortSignal
): Promise<CodexTaskChange[]> {
  const guard = new PathGuard(config);
  const changes: CodexTaskChange[] = [];
  const jobDirectory = path.dirname(candidate);
  const replacements = [[jobDirectory, "[job]"], [path.dirname(jobDirectory), "[job-state]"]] as const;
  let proposalBytes = 2;
  const after = await scanCandidate(candidate, config, signal, async (relative, bytes, file) => {
    const original = baseline.files.get(relative);
    if (original && original.mode !== file.mode) throw unsupported();
    if (original?.hash === file.hash) return;
    if ((!original && (file.mode & 0o7111)) || !paths.some(p => p === "." || relative === p || relative.startsWith(p + "/"))) {
      throw unsupported();
    }
    const resolved = guard.resolve(workspace, relative, { forWrite: true });
    if (resolved.relPath !== relative || config.allowedRoots.some(root => root !== workspace.root &&
        isSubpath(root, workspace.root) && isSubpath(resolved.absPath, root))) throw unsupported();
    if (!original) await assertAbsent(workspace.root, relative);
    const content = bytes.toString("utf8");
    const display = content.replaceAll("\r\n", "\n");
    if (!isAllowedGeminiSnapshotText(Buffer.from(display), config.authToken) ||
        cleanGeminiJobOutput(config, content, replacements) !== display ||
        cleanGeminiJobOutput(config, relative, replacements) !== relative) throw unsupported();
    const change = { path: relative, expected_sha256: original?.hash ?? null, sha256: file.hash, content };
    proposalBytes += Buffer.byteLength(JSON.stringify(change)) + 1;
    if (changes.length >= MAX_GEMINI_PATCH_PATHS || proposalBytes > Math.min(MAX_PROPOSAL_BYTES, config.maxWriteBytes)) throw unsupported();
    changes.push(change);
  });
  for (const relative of baseline.files.keys()) if (!after.files.has(relative)) throw unsupported();
  for (const [relative, mode] of baseline.directories) if (after.directories.get(relative) !== mode) throw unsupported();
  for (const relative of after.directories.keys()) {
    if (!baseline.directories.has(relative) && !changes.some(change => change.path.startsWith(relative + "/"))) throw unsupported();
  }
  return changes.sort((left, right) => left.path < right.path ? -1 : left.path > right.path ? 1 : 0);
}

export async function applyCodexParentChanges(
  candidate: string, changes: readonly CodexTaskChange[], baseline: CandidateBaseline, signal: AbortSignal
): Promise<void> {
  const seen = new Set<string>();
  for (const change of changes) {
    signal.throwIfAborted();
    if (change.path === "." || !validGeminiSnapshotTarget(change.path) || seen.has(change.path) ||
        (baseline.files.get(change.path)?.hash ?? null) !== change.expected_sha256 ||
        sha256(change.content) !== change.sha256) throw conflict();
    seen.add(change.path);
    const target = path.join(candidate, change.path);
    if (!change.expected_sha256) {
      await assertAbsent(candidate, change.path);
      await fs.mkdir(path.dirname(target), { mode: 0o700, recursive: true });
      if (await fs.realpath(path.dirname(target)) !== path.dirname(target)) throw conflict();
      await fs.writeFile(target, change.content, { mode: 0o600, flag: "wx", signal });
      continue;
    }
    if (await fs.realpath(target) !== target) throw conflict();
    const flags = constants.O_RDWR | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0);
    const handle = await fs.open(target, flags);
    try {
      const stat = await handle.stat();
      if (!stat.isFile() || stat.nlink !== 1 || stat.size > MAX_GEMINI_SNAPSHOT_FILE_BYTES ||
          sha256(await handle.readFile()) !== change.expected_sha256) throw conflict();
      await handle.truncate(0);
      const bytes = Buffer.from(change.content, "utf8");
      let offset = 0;
      while (offset < bytes.length) {
        signal.throwIfAborted();
        const { bytesWritten } = await handle.write(bytes, offset, bytes.length - offset, offset);
        if (!bytesWritten) throw conflict();
        offset += bytesWritten;
      }
    } finally {
      await handle.close();
    }
  }
}
