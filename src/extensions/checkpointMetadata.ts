import { createHash, randomBytes } from "node:crypto";
import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";
import { z } from "zod";
import { WorkspaceError } from "../guard.js";
import { fileDigest, fileMissing, inspectFile, sameFileVersion, type FileImage } from "../fileImages.js";
import { macFileAcl, macFileMetadata, macRestorableMetadata, makePrivateStage } from "../filePublish.js";

export const STANDARD_FILE_BYTES = 5 * 1024 * 1024;
// Retained large edits must still be restorable if the operator lowers the scan limit.
export const MAX_FILE_BYTES = 32 * 1024 * 1024;
export const MAX_STORE_BYTES = 50 * 1024 * 1024;
export const MAX_RESTORE_STORE_BYTES = 66 * 1024 * 1024;
export const MAX_RECORDS = 30;
export const MAX_METADATA_BYTES = 512 * 1024;
export const MAX_CHECKPOINT_PATHS = 128;
export const CHECKPOINT_ID = /^cp_[a-f0-9]{24}$/;

export const metadataSchema = z.object({
  kind: z.literal("darwin"),
  sha256: z.string().regex(/^[a-f0-9]{64}$/),
  bytes: z.number().int().min(0).max(MAX_METADATA_BYTES),
  uid: z.number().int().nonnegative(),
  gid: z.number().int().nonnegative()
});
export const stateSchema = z.discriminatedUnion("exists", [
  z.object({ exists: z.literal(false) }),
  z.object({
    exists: z.literal(true),
    sha256: z.string().regex(/^[a-f0-9]{64}$/),
    mode: z.number().int().min(0).max(0o777),
    bytes: z.number().int().min(0).max(MAX_FILE_BYTES),
    metadata: metadataSchema.optional()
  })
]);
export const manifestSchema = z.object({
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

export type FileState = z.infer<typeof stateSchema>;
export type Manifest = z.infer<typeof manifestSchema>;
export type FileMetadata = z.infer<typeof metadataSchema>;
export type CapturedFile = { state: FileState; image?: FileImage };
export type MetadataRestore = {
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

export const sha256 = (value: Buffer | string) => createHash("sha256").update(value).digest("hex");
export const randomId = () => randomBytes(12).toString("hex");
export const blobPath = (dir: string, index: number) => path.join(dir, `${index}.bin`);
export const sameMetadata = (left: FileMetadata | undefined, right: FileMetadata) =>
  left?.sha256 === right.sha256 && left.bytes === right.bytes && left.uid === right.uid && left.gid === right.gid;
export const sameState = (current: FileState, expected: FileState) => current.exists === expected.exists &&
  (!current.exists || (expected.exists && current.sha256 === expected.sha256 && current.mode === expected.mode &&
    current.bytes === expected.bytes && (!expected.metadata || sameMetadata(current.metadata, expected.metadata))));
export const stateBytes = (state: FileState) => state.exists ? state.bytes + (state.metadata?.bytes ?? 0) : 0;
export const totalBytes = (manifest: Manifest) => manifest.files.reduce((total, file) => total +
  (file.before.exists ? file.before.bytes + (file.provenanceCopy?.metadata.bytes ?? file.before.metadata?.bytes ?? 0) : 0), 0);
export const pathKey = (value: string) => process.platform === "darwin" ? value.toLowerCase() : value;

export async function fileMetadata(filename: string, stat: fs.Stats): Promise<FileMetadata | undefined> {
  if (process.platform !== "darwin") return undefined;
  const { acl, xattrs, flags } = await macFileMetadata(filename);
  if (flags !== 0) throw new WorkspaceError("Checkpoint cannot preserve macOS file flags.");
  const serialized = Buffer.from(JSON.stringify([acl, xattrs]));
  if (serialized.length > MAX_METADATA_BYTES) throw new WorkspaceError("Checkpoint file metadata exceeds the storage limit.");
  return { kind: "darwin", bytes: serialized.length, sha256: fileDigest(serialized), uid: stat.uid, gid: stat.gid };
}

export async function restorableMetadata(filename: string, stat: fs.Stats) {
  const { acl, attributes, provenance } = await macRestorableMetadata(filename);
  if (!sameFileVersion(stat, await inspectFile(filename))) throw new WorkspaceError("File changed while checking macOS metadata.");
  return { sha256: sha256(JSON.stringify([stat.uid, stat.gid, acl, attributes])), provenance };
}

export async function syncDirectory(directory: string): Promise<void> {
  if (process.platform === "win32") return;
  const handle = await fsp.open(directory, fs.constants.O_RDONLY | (fs.constants.O_DIRECTORY ?? 0) | (fs.constants.O_NOFOLLOW ?? 0));
  try {
    await handle.sync();
  } finally {
    await handle.close();
  }
}

export async function writeExclusive(filename: string, data: Buffer | string, mode = 0o600): Promise<void> {
  const handle = await fsp.open(filename, "wx", 0o600);
  try {
    await handle.writeFile(data);
    if (mode !== 0o600 && process.platform !== "win32") await handle.chmod(mode);
    await handle.sync();
  } finally {
    await handle.close();
  }
}

export async function privateDirectory(directory: string, create: boolean): Promise<void> {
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

export function canonicalStatePath(directory: string): string {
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
