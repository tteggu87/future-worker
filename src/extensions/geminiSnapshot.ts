import { createHash } from "node:crypto";
import { constants, type Stats } from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";
import { expandHome, type WorkspaceConfig } from "../config.js";
import { WorkspaceError, isSubpath, PathGuard, type Workspace } from "../guard.js";
import { hasSecretValue } from "../redact.js";

const MAX_ENTRIES = 12_000;
const MAX_FILES = 6_000;
export const MAX_GEMINI_SNAPSHOT_TOTAL_BYTES = 32 * 1024 * 1024;
export const MAX_GEMINI_SNAPSHOT_FILE_BYTES = 2 * 1024 * 1024;
const MAX_DEPTH = 32;
const PRIVATE_NAME = /^(?:node_modules|venv|__pycache__|credentials?|secrets?|id_(?:rsa|ed25519))(?:[_.-]|$)|\.(?:key|pem|p12|pfx|kdbx)$/i;
const PRIVATE_TEXT = /-----BEGIN [A-Z ]*PRIVATE KEY-----|\b(?:AKIA|ASIA)[A-Z0-9]{16}\b/;
const RUFF_CONFIG_FILES = new Set(["pyproject.toml", "ruff.toml", ".ruff.toml"]);
const UTF8 = new TextDecoder("utf-8", { fatal: true });

interface Snapshot {
  sha256: string;
  files: number;
  bytes: number;
  excluded: number;
  verifySource(): Promise<void>;
}

interface SnapshotSelection {
  paths: readonly string[];
  includeRuffConfig?: boolean;
}

const snapshotError = () => new WorkspaceError("Could not take a bounded workspace snapshot. A source file changed or a snapshot limit was exceeded.");

function unchanged(left: Stats, right: Stats): boolean {
  return left.dev === right.dev && left.ino === right.ino && left.mode === right.mode &&
    left.size === right.size && left.nlink === right.nlink && left.mtimeMs === right.mtimeMs &&
    left.ctimeMs === right.ctimeMs;
}

function excludedName(name: string, ruffConfig = false): boolean {
  return (name.startsWith(".") && !ruffConfig) || PRIVATE_NAME.test(name) ||
    /[\\:\x00-\x1f\x7f]/.test(name) || Buffer.byteLength(name) > 240;
}

export { excludedName as isExcludedGeminiSnapshotName };

export function isAllowedGeminiSnapshotText(bytes: Buffer, configuredToken?: string): boolean {
  if (bytes.includes(0)) return false;
  let text: string;
  try {
    text = UTF8.decode(bytes);
  } catch {
    return false;
  }
  return !PRIVATE_TEXT.test(text) && !hasSecretValue(text) && !(configuredToken && text.includes(configuredToken));
}

async function readRegular(filename: string, before: Stats): Promise<Buffer> {
  const handle = await fsp.open(filename, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
  try {
    if (!unchanged(before, await handle.stat())) throw snapshotError();
    const bytes = Buffer.alloc(before.size + 1);
    let offset = 0;
    while (offset < bytes.length) {
      const result = await handle.read(bytes, offset, bytes.length - offset, offset);
      if (!result.bytesRead) break;
      offset += result.bytesRead;
    }
    if (offset !== before.size || !unchanged(before, await handle.stat()) ||
        !unchanged(before, await fsp.lstat(filename)) || await fsp.realpath(filename) !== filename) throw snapshotError();
    return bytes.subarray(0, offset);
  } finally {
    await handle.close();
  }
}

export async function readGeminiSnapshotTarget(
  config: Pick<WorkspaceConfig, "allowedRoots" | "blockedGlobs" | "contextDir" | "geminiProfile" | "exposeAbsolutePaths">,
  root: string,
  target: string
): Promise<Buffer | undefined> {
  const unavailable = () => new WorkspaceError("A preset target is missing or excluded by the workspace snapshot policy.");
  try {
    if (!config.allowedRoots.includes(root) || !(await fsp.lstat(root)).isDirectory() || await fsp.realpath(root) !== root) {
      throw unavailable();
    }
    if (target === ".") return undefined;
    const guard = new PathGuard(config as WorkspaceConfig);
    const otherRoots = config.allowedRoots.filter(other => other !== root && !isSubpath(root, other));
    const components = target.split("/");
    if (expandHome(target) !== target || components.length > MAX_DEPTH + 1 ||
        components.some(name => !name || name.startsWith("-") || excludedName(name))) {
      throw unavailable();
    }
    let filename = root;
    let relative = "";
    for (const [index, name] of components.entries()) {
      filename = path.join(filename, name);
      relative = path.posix.join(relative, name);
      if (guard.isBlockedRelativePath(relative) || otherRoots.some(other => isSubpath(filename, other))) throw unavailable();
      const stat = await fsp.lstat(filename);
      if (stat.isSymbolicLink() || await fsp.realpath(filename) !== filename) throw unavailable();
      if (stat.isDirectory() && index < MAX_DEPTH) continue;
      if (index !== components.length - 1 || !stat.isFile() || stat.nlink !== 1 ||
          stat.size > MAX_GEMINI_SNAPSHOT_FILE_BYTES) throw unavailable();
      const bytes = await readRegular(filename, stat);
      if (!isAllowedGeminiSnapshotText(bytes)) throw unavailable();
      return bytes;
    }
    return undefined;
  } catch {
    throw unavailable();
  }
}

export async function takeGeminiSnapshot(
  config: WorkspaceConfig,
  workspace: Workspace,
  destination: string,
  signal: AbortSignal,
  selection?: SnapshotSelection
): Promise<Snapshot> {
  const guard = new PathGuard(config);
  const summary: Snapshot = { sha256: "", files: 0, bytes: 0, excluded: 0, verifySource };
  const manifest: Array<[string, string, number]> = [];
  const copiedFiles: Array<[string, Stats]> = [];
  const copiedDirectories: Array<[string, Stats]> = [];
  let seen = 0;
  const otherRoots = config.allowedRoots.filter((root) => root !== workspace.root);
  const targets = selection?.paths.includes(".") ? undefined : selection?.paths;

  async function verifySource(): Promise<void> {
    try {
      if (await fsp.realpath(workspace.root) !== workspace.root) throw snapshotError();
      for (const [filename, before] of [...copiedFiles, ...copiedDirectories]) {
        signal.throwIfAborted();
        if (!unchanged(before, await fsp.lstat(filename))) throw snapshotError();
      }
    } catch {
      signal.throwIfAborted();
      throw snapshotError();
    }
  }

  async function copyDirectory(directory: string, output: string, relative: string, before: Stats, depth: number): Promise<void> {
    signal.throwIfAborted();
    if (depth > MAX_DEPTH || !before.isDirectory() || await fsp.realpath(directory) !== directory) throw snapshotError();
    if (targets?.length === 0) return;
    const entries = await fsp.opendir(directory);
    for await (const entry of entries) {
      signal.throwIfAborted();
      if (++seen > MAX_ENTRIES) throw snapshotError();
      const filename = path.join(directory, entry.name);
      const destination = path.join(output, entry.name);
      const rel = path.posix.join(relative, entry.name);
      const ruffConfig = selection?.includeRuffConfig === true && entry.isFile() && RUFF_CONFIG_FILES.has(entry.name);
      const inScope = !targets || targets.some((target) =>
        rel === target || rel.startsWith(target + "/") || target.startsWith(rel + "/"));
      if ((!inScope && !ruffConfig) || excludedName(entry.name, ruffConfig) || guard.isBlockedRelativePath(rel) ||
          otherRoots.some((root) => isSubpath(filename, root) && !isSubpath(workspace.root, root))) {
        summary.excluded++;
        continue;
      }
      const stat = await fsp.lstat(filename);
      if (!inScope && !stat.isFile()) throw snapshotError();
      if (stat.isDirectory()) {
        await fsp.mkdir(destination, { mode: 0o700 });
        await copyDirectory(filename, destination, rel, stat, depth + 1);
        manifest.push([rel, "", 0o700]);
        continue;
      }
      if (!stat.isFile() || stat.nlink !== 1 || stat.size > MAX_GEMINI_SNAPSHOT_FILE_BYTES) {
        summary.excluded++;
        continue;
      }
      const resolved = guard.resolve(workspace, rel);
      if (resolved.absPath !== filename || await fsp.realpath(filename) !== filename) throw snapshotError();
      const bytes = await readRegular(filename, stat);
      if (!isAllowedGeminiSnapshotText(bytes)) {
        summary.excluded++;
        continue;
      }
      if (summary.files >= MAX_FILES || summary.bytes + bytes.length > MAX_GEMINI_SNAPSHOT_TOTAL_BYTES) throw snapshotError();
      const mode = (stat.mode & 0o100) ? 0o700 : 0o600;
      await fsp.writeFile(destination, bytes, { flag: "wx", mode });
      manifest.push([rel, createHash("sha256").update(bytes).digest("hex"), mode]);
      copiedFiles.push([filename, stat]);
      summary.files++;
      summary.bytes += bytes.length;
    }
    if (!unchanged(before, await fsp.lstat(directory)) || await fsp.realpath(directory) !== directory) throw snapshotError();
    copiedDirectories.push([directory, before]);
  }

  const root = await fsp.lstat(workspace.root);
  await fsp.mkdir(destination, { mode: 0o700 });
  await copyDirectory(workspace.root, destination, "", root, 0);
  if (targets) {
    const retained = new Set(manifest.map(([relative]) => relative));
    if (targets.some((target) => !retained.has(target))) {
      throw new WorkspaceError("A selected snapshot path is missing or excluded by the workspace snapshot policy.");
    }
  }
  await verifySource();
  manifest.sort(([left], [right]) => Buffer.compare(Buffer.from(left), Buffer.from(right)));
  summary.sha256 = createHash("sha256").update(JSON.stringify(manifest)).digest("hex");
  return summary;
}
