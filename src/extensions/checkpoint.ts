import { createHash, randomBytes } from "node:crypto";
import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";
import { z } from "zod";
import { checkpointConfigurations, type WorkspaceConfig } from "../config.js";
import { WorkspaceError, isSubpath, PathGuard, workspaceIdForRoot, type Workspace } from "../guard.js";
import {
  fileDigest, fileMissing, inspectFile, postimageMatches, readFileImage, sameFileVersion, sameFileVersionExceptCtime,
  type FileImage, type FilePostimage
} from "../fileImages.js";
import { copyNativeFile, macFileAcl, macFileMetadata, macRestorableMetadata, makePrivateStage, publishFileChanges, type FileChange } from "../filePublish.js";
import { withFileWriteLocks, type FileMutation, type FileMutationJournal, type FileMutationLimit, type FileMutationTool, type VerifyMacWriteOpen } from "../fsOps.js";

const STANDARD_FILE_BYTES = 5 * 1024 * 1024;
// Retained large edits must still be restorable if the operator lowers the scan limit.
const MAX_FILE_BYTES = 32 * 1024 * 1024;
const MAX_STORE_BYTES = 50 * 1024 * 1024;
const MAX_RESTORE_STORE_BYTES = 66 * 1024 * 1024;
const MAX_RECORDS = 30;
const MAX_METADATA_BYTES = 512 * 1024;
export const MAX_CHECKPOINT_PATHS = 128;
export const CHECKPOINT_ID = /^cp_[a-f0-9]{24}$/;

type CheckpointVisibility = { restrictPaths?: boolean };

type RestoreOptions = CheckpointVisibility & {
  paths?: readonly string[];
  dryRun?: boolean;
  beforeRestore?: (preview: CheckpointRestorePreview) => Promise<void>;
};

const metadataSchema = z.object({
  kind: z.literal("darwin"),
  sha256: z.string().regex(/^[a-f0-9]{64}$/),
  bytes: z.number().int().min(0).max(MAX_METADATA_BYTES),
  uid: z.number().int().nonnegative(),
  gid: z.number().int().nonnegative()
});
const stateSchema = z.discriminatedUnion("exists", [
  z.object({ exists: z.literal(false) }),
  z.object({
    exists: z.literal(true),
    sha256: z.string().regex(/^[a-f0-9]{64}$/),
    mode: z.number().int().min(0).max(0o777),
    bytes: z.number().int().min(0).max(MAX_FILE_BYTES),
    metadata: metadataSchema.optional()
  })
]);
const manifestSchema = z.object({
  version: z.literal(2).optional(),
  metadataFormat: z.enum(["darwin", "bytes"]).optional(),
  id: z.string().regex(CHECKPOINT_ID),
  createdAt: z.iso.datetime(),
  tool: z.enum(["write", "edit", "apply_patch", "import_file", "restore_backup"]),
  files: z.array(z.object({
    relative: z.string().min(1).max(4096),
    before: stateSchema,
    provenanceCopy: z.object({
      metadata: metadataSchema,
      restorableSha256: z.string().regex(/^[a-f0-9]{64}$/)
    }).optional(),
    after: stateSchema.optional()
  })).min(1).max(MAX_CHECKPOINT_PATHS)
});
type FileState = z.infer<typeof stateSchema>;
type Manifest = z.infer<typeof manifestSchema>;
type FileMetadata = z.infer<typeof metadataSchema>;
type CapturedFile = { state: FileState; image?: FileImage };
type MetadataRestore = {
  path: string;
  status: "historical" | "historical_except_provenance" | "current" | "bytes_and_mode" | "not_applicable";
};

export type CheckpointRestorePreview = {
  checkpoint_id: string;
  workspace_id: string;
  paths: string[];
  fingerprint: string;
  dry_run: boolean;
  metadata_restore: MetadataRestore[];
};

export function checkpointMetadataNotice(entries: CheckpointRestorePreview["metadata_restore"]): string {
  const native = entries.filter((entry) => entry.status === "historical_except_provenance").map((entry) => entry.path);
  const current = entries.filter((entry) => entry.status === "current").map((entry) => entry.path);
  const limited = entries.filter((entry) => entry.status === "bytes_and_mode").map((entry) => entry.path);
  return [
    ...(native.length ? [`Historical ownership, permissions, ACL and other extended attributes are preserved. macOS controls com.apple.provenance for ${native.join(", ")}.`] : []),
    ...(current.length ? [`Historical ACL and extended attributes are unavailable. Current metadata is retained for ${current.join(", ")}.`] : []),
    ...(limited.length ? [`Historical ACL and extended attributes are unavailable. Only bytes and mode can be restored for ${limited.join(", ")}.`] : [])
  ].join("\n");
}

const active = new Set<string>();
const pinned = new Map<string, number>();
const sha256 = (value: Buffer | string) => createHash("sha256").update(value).digest("hex");
const randomId = () => randomBytes(12).toString("hex");
const blobPath = (dir: string, index: number) => path.join(dir, `${index}.bin`);
const sameMetadata = (left: FileMetadata | undefined, right: FileMetadata) =>
  left?.sha256 === right.sha256 && left.bytes === right.bytes && left.uid === right.uid && left.gid === right.gid;
const sameState = (current: FileState, expected: FileState) => current.exists === expected.exists &&
  (!current.exists || (expected.exists && current.sha256 === expected.sha256 && current.mode === expected.mode &&
    current.bytes === expected.bytes && (!expected.metadata || sameMetadata(current.metadata, expected.metadata))));
const stateBytes = (state: FileState) => state.exists ? state.bytes + (state.metadata?.bytes ?? 0) : 0;
const totalBytes = (manifest: Manifest) => manifest.files.reduce((total, file) => total +
  (file.before.exists ? file.before.bytes + (file.provenanceCopy?.metadata.bytes ?? file.before.metadata?.bytes ?? 0) : 0), 0);
const pathKey = (value: string) => process.platform === "darwin" ? value.toLowerCase() : value;

async function fileMetadata(filename: string, stat: fs.Stats): Promise<FileMetadata | undefined> {
  if (process.platform !== "darwin") return undefined;
  const { acl, xattrs, flags } = await macFileMetadata(filename);
  if (flags !== 0) throw new WorkspaceError("Checkpoint cannot preserve macOS file flags.");
  const serialized = Buffer.from(JSON.stringify([acl, xattrs]));
  if (serialized.length > MAX_METADATA_BYTES) throw new WorkspaceError("Checkpoint file metadata exceeds the storage limit.");
  return { kind: "darwin", bytes: serialized.length, sha256: fileDigest(serialized), uid: stat.uid, gid: stat.gid };
}

async function restorableMetadata(filename: string, stat: fs.Stats) {
  const { acl, attributes, provenance } = await macRestorableMetadata(filename);
  if (!sameFileVersion(stat, await inspectFile(filename))) throw new WorkspaceError("File changed while checking macOS metadata.");
  return { sha256: sha256(JSON.stringify([stat.uid, stat.gid, acl, attributes])), provenance };
}

async function syncDirectory(directory: string): Promise<void> {
  if (process.platform === "win32") return;
  const handle = await fsp.open(directory, fs.constants.O_RDONLY | (fs.constants.O_DIRECTORY ?? 0) | (fs.constants.O_NOFOLLOW ?? 0));
  try {
    await handle.sync();
  } finally {
    await handle.close();
  }
}

async function writeExclusive(filename: string, data: Buffer | string, mode = 0o600): Promise<void> {
  const handle = await fsp.open(filename, "wx", 0o600);
  try {
    await handle.writeFile(data);
    if (mode !== 0o600 && process.platform !== "win32") await handle.chmod(mode);
    await handle.sync();
  } finally {
    await handle.close();
  }
}

async function privateDirectory(directory: string, create: boolean): Promise<void> {
  if (create) {
    const created = await fsp.mkdir(directory, { mode: 0o700 }).then(() => true, (error: unknown) => {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
      return false;
    });
    if (created) await makePrivateStage(directory);
  }
  const stat = await fsp.lstat(directory);
  if (!stat.isDirectory() || await fsp.realpath(directory) !== directory) {
    throw new WorkspaceError("Checkpoint state requires a private, operator-owned directory.");
  }
  if (process.platform !== "win32") {
    if (stat.uid !== process.getuid?.() || (stat.mode & 0o777) !== 0o700 ||
        (process.platform === "darwin" && await macFileAcl(directory) !== "")) {
      throw new WorkspaceError("Checkpoint state requires a private, operator-owned directory.");
    }
  }
}

function canonicalStatePath(directory: string): string {
  const suffix: string[] = [];
  let current = path.resolve(directory);
  for (;;) {
    try {
      const stat = fs.lstatSync(current);
      if (stat.isSymbolicLink() && suffix.length === 0) {
        throw new WorkspaceError("Checkpoint state directory must not be a symlink.");
      }
      return path.join(fs.realpathSync.native(current), ...suffix);
    } catch (error) {
      if (!fileMissing(error)) throw error;
      suffix.unshift(path.basename(current));
      current = path.dirname(current);
    }
  }
}

// Older single-workspace servers placed the journal directly in the base.
// Keep using it if present; new and existing multi-root stores use a stable
// per-root directory regardless of how many other projects are registered.
export function checkpointDirectoryForRoot(base: string, root: string): string {
  const scoped = path.join(base, sha256(root).slice(0, 16));
  const scope = sha256(JSON.stringify([root, "future-worker"]));
  const hasJournal = (dir: string) => [scope, scope + "-v2"].some(name =>
    fs.lstatSync(path.join(dir, name), { throwIfNoEntry: false }) !== undefined);
  return !hasJournal(scoped) && hasJournal(base) ? base : scoped;
}

export class CheckpointStore implements FileMutationJournal {
  private readonly base: string;
  private readonly directory: string;
  private readonly legacyDirectory: string;

  constructor(private readonly config: WorkspaceConfig, private readonly guard: PathGuard,
              private readonly root: string, directory: string) {
    this.base = canonicalStatePath(directory);
    if (config.allowedRoots.some((allowed) => isSubpath(this.base, allowed) || isSubpath(allowed, this.base))) {
      throw new WorkspaceError("Checkpoint state must be outside all allowed workspaces.");
    }
    const scope = sha256(JSON.stringify([root, "future-worker"]));
    this.legacyDirectory = path.join(this.base, scope);
    this.directory = path.join(this.base, `${scope}-v2`);
  }

  appliesTo(workspace: Workspace): boolean {
    return workspace.root === this.root && workspace.id === workspaceIdForRoot(this.root);
  }

  overlaps(workspace: Workspace): boolean {
    return isSubpath(workspace.root, this.root) || isSubpath(this.root, workspace.root);
  }

  assertMutationScope(workspace: Workspace, paths: readonly string[]): void {
    if (this.overlaps(workspace) && paths.some((relative) => {
      const { absPath } = this.guard.resolve(workspace, relative, { forWrite: true });
      return isSubpath(canonicalStatePath(absPath), this.root);
    })) throw new WorkspaceError("Open the exact checkpoint workspace before changing files in it.");
  }

  private assertWorkspace(workspace: Workspace): void {
    if (!this.appliesTo(workspace)) throw new WorkspaceError("Checkpoints are unavailable for this workspace.");
  }

  private isContext(relative: string): boolean {
    const context = pathKey(this.config.contextDir);
    const normalized = pathKey(relative);
    return normalized === context || normalized.startsWith(`${context}/`);
  }

  private async target(workspace: Workspace, relative: string, allowContext = false): Promise<string> {
    const entry = this.guard.resolve(workspace, relative, { forWrite: true });
    if (entry.relPath !== relative || relative === "." || relative.includes("\\") || /[\x00-\x1f]/.test(relative) ||
        (!allowContext && this.isContext(relative))) {
      throw new WorkspaceError("Checkpoint targets must be source files with canonical workspace-relative paths.");
    }
    if (await fsp.realpath(workspace.root) !== workspace.root) {
      throw new WorkspaceError("Checkpoint workspace changed on disk.");
    }
    let current = workspace.root;
    for (const part of relative.split("/").slice(0, -1)) {
      current = path.join(current, part);
      try {
        if (!(await fsp.lstat(current)).isDirectory()) {
          throw new WorkspaceError("Checkpoint paths cannot traverse a symlink or non-directory.");
        }
      } catch (error) {
        if (fileMissing(error)) break;
        throw error;
      }
    }
    return entry.absPath;
  }

  private async captureFile(target: string, relative: string, maximum = MAX_FILE_BYTES): Promise<CapturedFile> {
    const image = await readFileImage(target, maximum, relative);
    if (!image) return { state: { exists: false } };
    if ((image.stat.mode & 0o7000) !== 0) throw new WorkspaceError("Checkpoint file mode is unsupported.");
    const metadata = await fileMetadata(target, image.stat);
    if (!sameFileVersion(image.stat, await inspectFile(target))) {
      throw new WorkspaceError(`Checkpoint target changed while reading metadata: ${relative}.`);
    }
    return { state: { exists: true, bytes: image.data.length, sha256: fileDigest(image.data),
      mode: image.stat.mode & 0o777, metadata }, image };
  }

  private async capture(workspace: Workspace, relative: string, maximum = MAX_FILE_BYTES): Promise<CapturedFile> {
    return this.captureFile(await this.target(workspace, relative), relative, maximum);
  }

  private async pathsVisible(workspace: Workspace, record: Manifest): Promise<boolean> {
    try {
      for (const file of record.files) await this.target(workspace, file.relative);
      return true;
    } catch {
      return false;
    }
  }

  private async prepareDirectories(): Promise<void> {
    try {
      const parent = path.dirname(this.base);
      const firstNew = await fsp.mkdir(parent, { recursive: true, mode: 0o700 });
      await privateDirectory(this.base, true);
      await privateDirectory(this.directory, true);
      await syncDirectory(this.base);
      await syncDirectory(parent);
      if (firstNew) {
        const stop = path.dirname(firstNew);
        for (let ancestor = path.dirname(parent); ; ancestor = path.dirname(ancestor)) {
          await syncDirectory(ancestor);
          if (ancestor === stop || ancestor === path.dirname(ancestor)) break;
        }
      }
    } catch (error) {
      if (error instanceof WorkspaceError) throw error;
      throw new WorkspaceError("Checkpoint storage is unavailable. No protected write can begin.");
    }
  }

  private async manifest(id: string, parent = this.directory): Promise<Manifest> {
    if (!CHECKPOINT_ID.test(id)) throw new WorkspaceError("Checkpoint ID is invalid.");
    try {
      const directory = path.join(parent, id);
      await privateDirectory(directory, false);
      const filename = path.join(directory, "manifest.json");
      const stat = await fsp.lstat(filename);
      if (!stat.isFile() || stat.nlink !== 1 || stat.size > 1024 * 1024 ||
          (process.platform !== "win32" && (stat.uid !== process.getuid?.() || (stat.mode & 0o777) !== 0o600))) {
        throw new Error("manifest");
      }
      const parsed = manifestSchema.parse(JSON.parse(await fsp.readFile(filename, "utf8")));
      if (parsed.id !== id || (parsed.version === 2) !== (parent === this.directory) ||
          Boolean(parsed.metadataFormat) !== (parsed.version === 2) ||
          new Set(parsed.files.map((file) => file.relative)).size !== parsed.files.length ||
          parsed.files.some((file) => Boolean(file.after) !== Boolean(parsed.files[0]?.after) ||
            (file.provenanceCopy && (parsed.metadataFormat !== "darwin" || !file.before.exists || !file.before.metadata)) ||
            [file.before, file.after].some((state) =>
              state?.exists && Boolean(state.metadata) !== (parsed.metadataFormat === "darwin")))) {
        throw new Error("manifest");
      }
      return parsed;
    } catch {
      throw new WorkspaceError("Checkpoint is unavailable or its manifest is invalid.");
    }
  }

  private async records(): Promise<Manifest[]> {
    const manifests: Manifest[] = [];
    for (const parent of [this.directory, this.legacyDirectory]) {
      if (!(await inspectFile(parent))) continue;
      await privateDirectory(parent, false);
      const entries = await fsp.readdir(parent);
      for (const id of entries.filter((name) => CHECKPOINT_ID.test(name))) {
        manifests.push(await this.manifest(id, parent));
      }
    }
    return manifests.sort((a, b) => a.createdAt.localeCompare(b.createdAt) || a.id.localeCompare(b.id));
  }

  private checkpointDirectory(record: Manifest): string {
    return path.join(record.version === 2 ? this.directory : this.legacyDirectory, record.id);
  }

  private async backup(stage: string, index: number, workspace: Workspace, relative: string, saved: CapturedFile) {
    if (!saved.image || !saved.state.exists) return;
    const destination = blobPath(stage, index);
    if (!saved.state.metadata) {
      await writeExclusive(destination, saved.image.data);
      return;
    }
    const original = await this.target(workspace, relative);
    await copyNativeFile(original, destination);
    const copied = await this.captureFile(destination, relative);
    if (!copied.image || !copied.state.exists || !copied.state.metadata ||
        !sameState(copied.state, { ...saved.state, metadata: undefined })) {
      throw new WorkspaceError(`Checkpoint copy differs in contents or permissions: ${relative}.`);
    }
    let provenanceCopy: Manifest["files"][number]["provenanceCopy"];
    if (!sameMetadata(copied.state.metadata, saved.state.metadata)) {
      const [before, after] = await Promise.all([
        restorableMetadata(original, saved.image.stat), restorableMetadata(destination, copied.image.stat)
      ]);
      if (before.provenance === after.provenance || before.sha256 !== after.sha256) {
        throw new WorkspaceError(`Checkpoint could not preserve native metadata: ${relative}.`);
      }
      provenanceCopy = { metadata: copied.state.metadata, restorableSha256: before.sha256 };
    }
    if (!sameFileVersion(saved.image.stat, await inspectFile(original))) throw new WorkspaceError(`Checkpoint source changed during backup: ${relative}.`);
    const handle = await fsp.open(destination, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0));
    try {
      await handle.sync();
    } finally {
      await handle.close();
    }
    return provenanceCopy;
  }

  async record<T>(workspace: Workspace, tool: FileMutationTool, paths: readonly string[],
                  mutate: FileMutation<T>, limit: FileMutationLimit = {}): Promise<{ result: T; checkpointId?: string }> {
    if (!this.appliesTo(workspace)) {
      this.assertMutationScope(workspace, paths);
      return { result: await mutate(() => undefined) };
    }
    if (paths.every((relative) => this.isContext(relative))) {
      for (const relative of paths) await this.target(workspace, relative, true);
      return { result: await mutate(() => undefined) };
    }
    if (paths.length > MAX_CHECKPOINT_PATHS || paths.some((relative) => this.isContext(relative))) {
      throw new WorkspaceError("A protected write must target at most 128 source files and cannot mix context files.");
    }
    const fileLimit = tool === "restore_backup" ? MAX_FILE_BYTES :
      tool === "edit" || tool === "apply_patch"
        ? Math.min(MAX_FILE_BYTES, Math.max(STANDARD_FILE_BYTES, this.config.maxReadScanBytes ?? 8 * 1024 * 1024))
        : STANDARD_FILE_BYTES;
    if ((limit.afterBytes ?? 0) > fileLimit) throw new WorkspaceError(`Checkpoint limit is ${fileLimit} bytes per file.`);
    const selected = [...paths];
    if (new Set(selected.map(pathKey)).size !== paths.length) throw new WorkspaceError("Checkpoint targets must be unique.");
    await this.prepareDirectories();
    const id = `cp_${randomId()}`;
    const directory = path.join(this.directory, id);
    const beforeImages: CapturedFile[] = [];
    await withFileWriteLocks([this.directory], async () => {
      let bytes = 0;
      for (const relative of selected) {
        const captured = await this.capture(workspace, relative, fileLimit);
        const beforeBytes = captured.state.exists ? captured.state.bytes : 0;
        if (beforeBytes + (limit.growthBytes ?? 0) > fileLimit) {
          throw new WorkspaceError(`A protected patch could exceed the ${fileLimit}-byte file limit.`);
        }
        bytes += stateBytes(captured.state);
        if (bytes > MAX_STORE_BYTES) throw new WorkspaceError("Checkpoint exceeds the workspace storage limit.");
        beforeImages.push(captured);
      }
      const records = await this.records();
      // Restoration pins the original backup while saving its inverse. Permit only
      // that pair to exceed normal retention, with room for copied macOS metadata.
      const pinnedBytes = tool === "restore_backup" ? records.reduce((sum, record) =>
        sum + (pinned.has(this.checkpointDirectory(record)) ? totalBytes(record) : 0), 0) : 0;
      const storeLimit = tool === "restore_backup"
        ? Math.min(MAX_RESTORE_STORE_BYTES, Math.max(MAX_STORE_BYTES, pinnedBytes + bytes + MAX_METADATA_BYTES))
        : MAX_STORE_BYTES;
      let usedBytes = records.reduce((total, record) => total + totalBytes(record), 0);
      let usedRecords = records.length;
      for (const record of records) {
        if (usedRecords < MAX_RECORDS && usedBytes + bytes <= storeLimit) break;
        const candidate = this.checkpointDirectory(record);
        if (!record.files[0]?.after || active.has(candidate) || pinned.has(candidate)) continue;
        await fsp.rm(candidate, { recursive: true });
        await syncDirectory(path.dirname(candidate));
        usedRecords--;
        usedBytes -= totalBytes(record);
      }
      if (usedRecords >= MAX_RECORDS || usedBytes + bytes > storeLimit) {
        throw new WorkspaceError("Checkpoint storage is full. Unresolved and active records are retained.");
      }
      const stage = path.join(this.directory, `.stage-${process.pid}-${randomId()}`);
      const manifest: Manifest = {
        version: 2,
        metadataFormat: process.platform === "darwin" ? "darwin" : "bytes",
        id,
        createdAt: new Date().toISOString(),
        tool,
        files: selected.map((relative, index) => ({ relative, before: beforeImages[index]!.state }))
      };
      let step = "inspect staging directory";
      try {
        for (const entry of await fsp.readdir(this.directory)) {
          const match = /^\.stage-(\d+)-[a-f0-9]{24}$/.exec(entry);
          if (!match) continue;
          try { process.kill(Number(match[1]), 0); }
          catch (error) {
            if ((error as NodeJS.ErrnoException).code === "ESRCH") {
              await fsp.rm(path.join(this.directory, entry), { recursive: true, force: true });
            }
          }
        }
        step = "create private stage";
        await privateDirectory(stage, true);
        for (const [index, image] of beforeImages.entries()) {
          step = `back up ${selected[index]}`;
          manifest.files[index]!.provenanceCopy = await this.backup(stage, index, workspace, selected[index], image);
        }
        if (usedBytes + totalBytes(manifest) > storeLimit) {
          throw new WorkspaceError("Checkpoint copy exceeds the remaining workspace storage limit.");
        }
        step = "save manifest";
        await writeExclusive(path.join(stage, "manifest.json"), JSON.stringify(manifest));
        step = "publish journal";
        await syncDirectory(stage);
        await fsp.rename(stage, directory);
        await syncDirectory(this.directory);
        active.add(directory);
      } catch (error) {
        await fsp.rm(stage, { recursive: true, force: true }).catch(() => undefined);
        const code = (error as NodeJS.ErrnoException | undefined)?.code;
        const detail = error instanceof WorkspaceError ? error.message : typeof code === "string" && /^E[A-Z0-9]+$/.test(code) ? code : "";
        throw new WorkspaceError(`Checkpoint could not be saved (${step}). The protected write did not start.${detail ? " " + detail : ""}`);
      }
    });

    let mutationStarted = false;
    try {
      const manifest = await this.manifest(id);
      for (const [index, file] of manifest.files.entries()) {
        const current = await this.capture(workspace, file.relative);
        if (!sameState(current.state, file.before) || !sameFileVersion(beforeImages[index].image?.stat, current.image?.stat)) {
          throw new WorkspaceError(`Checkpoint target changed before the operation: ${file.relative}.`);
        }
      }
      const postimages = new Map<string, FilePostimage>();
      const verifyOpen: VerifyMacWriteOpen = async (relative, original, opened) => {
        const index = selected.indexOf(relative);
        const copy = manifest.files[index]?.provenanceCopy;
        if (!copy || !sameFileVersion(beforeImages[index]?.image?.stat, original) ||
            !sameFileVersionExceptCtime(original, opened)) return false;
        const filename = await this.target(workspace, relative);
        return sameMetadata(await fileMetadata(filename, opened), copy.metadata) &&
          sameFileVersion(opened, await inspectFile(filename));
      };
      mutationStarted = true;
      const result = await mutate((relative, image) => {
        if (!selected.includes(relative) || postimages.has(relative)) {
          throw new WorkspaceError("Checkpoint operation reported an unexpected target.");
        }
        postimages.set(relative, image);
      }, manifest.files.some(file => file.provenanceCopy) ? verifyOpen : undefined);
      const parents = new Set<string>();
      for (const file of manifest.files) {
        const destination = await this.target(workspace, file.relative);
        const current = await this.captureFile(destination, file.relative);
        if (!postimages.has(file.relative) || !postimageMatches(postimages.get(file.relative)!, current.image)) {
          throw new WorkspaceError(`Published file changed before checkpoint completion: ${file.relative}.`);
        }
        if (tool !== "restore_backup" && current.image && file.provenanceCopy &&
            (await restorableMetadata(destination, current.image.stat)).sha256 !== file.provenanceCopy.restorableSha256) {
          throw new WorkspaceError(`Published file metadata changed before checkpoint completion: ${file.relative}.`);
        }
        file.after = current.state;
        for (let parent = path.dirname(destination); isSubpath(parent, workspace.root); parent = path.dirname(parent)) {
          if (parents.has(parent)) break;
          parents.add(parent);
          if (parent === workspace.root) break;
        }
      }
      for (const parent of [...parents].sort((a, b) => b.length - a.length)) await syncDirectory(parent);
      const next = path.join(directory, "completed.json");
      await writeExclusive(next, JSON.stringify(manifest));
      await fsp.rename(next, path.join(directory, "manifest.json"));
      await syncDirectory(directory);
      return { result, checkpointId: id };
    } catch (error) {
      const reason = error instanceof WorkspaceError ? ` ${error.message}` : "";
      throw new WorkspaceError(`Protected write ${mutationStarted ? "did not finish" : "did not start"}. Checkpoint ${id} requires review.${reason}`);
    } finally {
      active.delete(directory);
    }
  }

  async list(workspace: Workspace, limit = 15, options: CheckpointVisibility = {}) {
    this.assertWorkspace(workspace);
    await this.prepareDirectories();
    return withFileWriteLocks([this.directory], async () => {
      const records: Manifest[] = [];
      for (const record of (await this.records()).reverse()) {
        if (records.length >= limit) break;
        if (!options.restrictPaths || await this.pathsVisible(workspace, record)) records.push(record);
      }
      return records.map((record) => ({
        checkpoint_id: record.id,
        created_at: record.createdAt,
        tool: record.tool,
        state: record.files[0]?.after ? "completed" : active.has(this.checkpointDirectory(record)) ? "pending" : "recovery_required",
        paths: record.files.map((file) => file.relative),
        bytes: totalBytes(record)
      }));
    });
  }

  async restore(workspace: Workspace, checkpointId: string, options: RestoreOptions = {}): Promise<CheckpointRestorePreview & { restore_checkpoint_id?: string }> {
    this.assertWorkspace(workspace);
    await this.prepareDirectories();
    const { manifest, directory } = await withFileWriteLocks([this.directory], async () => {
      if (!CHECKPOINT_ID.test(checkpointId)) throw new WorkspaceError("Checkpoint ID is invalid.");
      const parent = (await inspectFile(path.join(this.directory, checkpointId))) !== undefined
        ? this.directory : this.legacyDirectory;
      await privateDirectory(parent, false).catch(() => {
        throw new WorkspaceError("Checkpoint is unavailable or its state directory is invalid.");
      });
      const manifest = await this.manifest(checkpointId, parent);
      if (options.restrictPaths && !await this.pathsVisible(workspace, manifest)) {
        throw new WorkspaceError("Checkpoint is unavailable for this workspace.");
      }
      const directory = this.checkpointDirectory(manifest);
      pinned.set(directory, (pinned.get(directory) ?? 0) + 1);
      return { manifest, directory };
    });
    try {
      const selected = options.paths ? new Set(options.paths) : undefined;
      const files = manifest.files.filter((file) => !selected || selected.has(file.relative));
      if (!files.length || (selected && selected.size !== files.length)) {
        throw new WorkspaceError("Select one or more paths present in this checkpoint.");
      }
      const absolute = await Promise.all(files.map((file) => this.target(workspace, file.relative)));
      return await withFileWriteLocks(absolute, async () => {
        const dryRun = options.dryRun !== false;
        const changes: FileChange[] = [];
        const metadata_restore: MetadataRestore[] = [];
        for (const file of files) {
          const current = await this.capture(workspace, file.relative);
          if (!file.after) throw new WorkspaceError("Checkpoint was interrupted. Review the preserved copies locally.");
          if (!sameState(current.state, file.after)) {
            throw new WorkspaceError(`Checkpoint conflicts with current file: ${file.relative}.`);
          }
          const currentMetadata = current.state.exists ? current.state.metadata : undefined;
          const verifyMetadata = (expected: FileMetadata, message: string, restorableSha256?: string) => async (filename: string) => {
            const stat = await fsp.lstat(filename);
            if (!sameMetadata(await fileMetadata(filename, stat), expected) &&
                (!restorableSha256 || (await restorableMetadata(filename, stat)).sha256 !== restorableSha256)) {
              throw new WorkspaceError(message);
            }
          };
          const change: FileChange = { relative: file.relative, before: current.image,
            verifyBeforeMetadata: currentMetadata && verifyMetadata(currentMetadata,
              `Checkpoint conflicts with current metadata: ${file.relative}.`) };
          let status: MetadataRestore["status"] = "not_applicable";
          if (file.before.exists) {
            const backup = blobPath(directory, manifest.files.indexOf(file));
            const historical = file.before.metadata;
            const native = process.platform === "darwin" && historical !== undefined;
            const backupMetadata = file.provenanceCopy?.metadata ?? historical;
            const saved = await this.captureFile(backup, file.relative);
            if (!saved.image || !saved.state.exists || saved.state.sha256 !== file.before.sha256 ||
                saved.state.bytes !== file.before.bytes ||
                (native ? !sameState(saved.state, { ...file.before, metadata: backupMetadata }) : (!historical &&
                  process.platform !== "win32" && (saved.image.stat.uid !== process.getuid?.() || saved.state.mode !== 0o600)))) {
              throw new WorkspaceError("Checkpoint backup is unavailable or its digest does not match.");
            }
            const preserveCurrent = Boolean(current.image && process.platform !== "win32");
            status = native ? "historical" : preserveCurrent ? "current" : "bytes_and_mode";
            if (native && file.provenanceCopy) status = "historical_except_provenance";
            const expected = native ? backupMetadata : preserveCurrent ? currentMetadata : undefined;
            change.after = {
              data: saved.image.data,
              mode: file.before.mode,
              metadata: native ? backup : preserveCurrent ? "current" : undefined,
              verifyMetadata: expected && verifyMetadata(expected, "Could not preserve the requested checkpoint metadata.",
                native ? file.provenanceCopy?.restorableSha256 : undefined)
            };
          }
          changes.push(change);
          metadata_restore.push({ path: file.relative, status });
        }
        const paths = files.map((file) => file.relative);
        const preview = { checkpoint_id: checkpointId, workspace_id: workspace.id, paths, metadata_restore,
          fingerprint: sha256(JSON.stringify([workspace.id, checkpointId, files])), dry_run: dryRun };
        if (dryRun) return preview;
        await options.beforeRestore?.(preview);
        const { checkpointId: restoreId } = await this.record(workspace, "restore_backup", paths, (publish) =>
          publishFileChanges((relative) => this.target(workspace, relative), changes, publish, "restore"));
        return { ...preview, restore_checkpoint_id: restoreId };
      });
    } finally {
      const count = (pinned.get(directory) ?? 1) - 1;
      if (count) pinned.set(directory, count);
      else pinned.delete(directory);
    }
  }
}

export class WorkspaceCheckpoints implements FileMutationJournal {
  private readonly stores = new Map<string, CheckpointStore>();

  constructor(config: WorkspaceConfig, guard: PathGuard) {
    for (const { root, directory } of checkpointConfigurations(config)) {
      if (!config.allowedRoots.includes(root) || [...this.stores.keys()].some(existing => isSubpath(existing, root) || isSubpath(root, existing))) {
        throw new WorkspaceError("Checkpoint roots must exactly match distinct, non-overlapping registered workspaces.");
      }
      this.stores.set(root, new CheckpointStore(config, guard, root, directory));
    }
  }

  forWorkspace(workspace: Workspace): CheckpointStore | undefined {
    const store = this.stores.get(workspace.root);
    return store?.appliesTo(workspace) ? store : undefined;
  }

  appliesTo(workspace: Workspace): boolean {
    return this.forWorkspace(workspace) !== undefined;
  }

  overlaps(workspace: Workspace): boolean {
    return [...this.stores.values()].some((store) => store.overlaps(workspace));
  }

  async record<T>(workspace: Workspace, tool: FileMutationTool, paths: readonly string[],
                  mutate: FileMutation<T>, limit: FileMutationLimit = {}): Promise<{ result: T; checkpointId?: string }> {
    const store = this.forWorkspace(workspace);
    if (store) return store.record(workspace, tool, paths, mutate, limit);
    for (const other of this.stores.values()) other.assertMutationScope(workspace, paths);
    return { result: await mutate(() => undefined) };
  }

  private requireWorkspace(workspace: Workspace): CheckpointStore {
    const store = this.forWorkspace(workspace);
    if (!store) throw new WorkspaceError("Checkpoints are unavailable for this workspace.");
    return store;
  }

  list(workspace: Workspace, limit?: number, options?: CheckpointVisibility) {
    return this.requireWorkspace(workspace).list(workspace, limit, options);
  }

  restore(workspace: Workspace, checkpointId: string, options?: RestoreOptions) {
    return this.requireWorkspace(workspace).restore(workspace, checkpointId, options);
  }
}

export function createWorkspaceCheckpoints(config: WorkspaceConfig, guard: PathGuard): WorkspaceCheckpoints | undefined {
  if (config.writeMode !== "workspace" || !checkpointConfigurations(config).length) return;
  return new WorkspaceCheckpoints(config, guard);
}
