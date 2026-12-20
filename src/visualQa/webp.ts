import { createHash, randomUUID } from "node:crypto";
import { constants, type Stats } from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";
import { z } from "zod";
import { WorkspaceError } from "../guard.js";
import { identifyImage } from "../imageOps.js";
import type { VisualDriveAsset } from "./driveRclone.js";
import {
  MAX_OVERVIEW_BYTES, MAX_VISUAL_BYTES, MAX_VISUAL_DIMENSION, MAX_VISUAL_PIXELS, MAX_VISUAL_SHOTS, VISUAL_QUALITY,
  visualIdSchema, visualShotAuditSchema, visualViewportSchema,
  type VisualAsset, type VisualPreset, type VisualShotMetadata
} from "./types.js";

const MAX_CAPTURE_BYTES = 4 * 1024 * 1024;
const MAX_MANIFEST_BYTES = 64 * 1024;
const MAX_STAGING_ENTRIES = 64;
const MANIFEST_NAME = "capture-manifest.json";
const QUALITY_LEVELS = [VISUAL_QUALITY, 75, 65, 55, 45];
const artifactName = /^(?:00-overview|diff)-[a-z0-9][a-z0-9_-]{0,95}\.webp$/;

type SharpFactory = typeof import("sharp").default;

export async function loadOptionalSharp(): Promise<SharpFactory | undefined> {
  try {
    const moduleName = "sharp";
    const mod = await import(moduleName);
    return (mod.default ?? mod) as SharpFactory;
  } catch {
    return undefined;
  }
}

const captureManifestSchema = z.strictObject({
  schemaVersion: z.union([z.literal(1), z.literal(2)]).optional(),
  assets: z.array(z.strictObject({
    id: visualIdSchema,
    fileName: z.string().max(101).optional(),
    viewport: visualViewportSchema.optional(),
    fullPage: z.boolean().optional(),
    audit: visualShotAuditSchema.optional(),
    routeId: visualIdSchema.optional()
  })).min(1).max(MAX_VISUAL_SHOTS)
});

function invalidWebp(message: string): never {
  throw new WorkspaceError(message);
}

export function visualWebpDimensions(bytes: Buffer): { width: number; height: number } {
  const { mimeType, width, height } = identifyImage(bytes);
  if (mimeType !== "image/webp" || !width || !height || bytes.readUInt32LE(4) + 8 !== bytes.length) {
    invalidWebp("Visual capture must be a single complete WebP file.");
  }
  if (width > MAX_VISUAL_DIMENSION || height > MAX_VISUAL_DIMENSION || width * height > MAX_VISUAL_PIXELS) {
    invalidWebp("Visual capture exceeds the supported dimensions.");
  }
  for (let offset = 12; offset < bytes.length;) {
    if (offset + 8 > bytes.length) invalidWebp("Visual capture has a truncated WebP chunk header.");
    const type = bytes.toString("latin1", offset, offset + 4);
    const size = bytes.readUInt32LE(offset + 4);
    const next = offset + 8 + size + (size % 2);
    if (next > bytes.length || (type === "VP8X" && size < 1)) {
      invalidWebp("Visual capture has an out-of-bounds WebP chunk.");
    }
    if (type === "ANIM" || type === "ANMF" || (type === "VP8X" && (bytes[offset + 8]! & 0x02))) {
      invalidWebp("Visual capture must be a still WebP image.");
    }
    offset = next;
  }
  return { width, height };
}

export async function decodeVisualWebp(bytes: Buffer): Promise<{ data: Buffer; width: number; height: number }> {
  const sharp = await loadOptionalSharp();
  if (!sharp) {
    throw new WorkspaceError("Visual WebP pixel decoding requires the optional 'sharp' package (npm install sharp).", "sharp_unavailable");
  }
  return decodePixels(sharp, bytes, visualWebpDimensions(bytes));
}

async function decodePixels(sharp: SharpFactory, bytes: Buffer, { width, height }: { width: number; height: number }) {
  let decoded: { data: Buffer; info: { width: number; height: number; channels: number } };
  try {
    decoded = await sharp(bytes, { failOn: "warning", limitInputPixels: MAX_VISUAL_PIXELS })
      .toColourspace("srgb").ensureAlpha().raw().toBuffer({ resolveWithObject: true });
  } catch {
    invalidWebp("Visual WebP pixel data could not be decoded.");
  }
  if (decoded.info.width !== width || decoded.info.height !== height || decoded.info.channels !== 4 ||
      decoded.data.length !== width * height * 4) {
    invalidWebp("Decoded WebP dimensions do not match the RIFF header.");
  }
  return { data: decoded.data, width, height };
}

interface StagingDirectory {
  path: string;
  identity: Stats;
}

function sameIdentity(left: Stats, right: Stats): boolean {
  return left.dev === right.dev && left.ino === right.ino;
}

async function ownedStagingDirectory(directory: string): Promise<StagingDirectory> {
  const requested = path.resolve(directory);
  const resolvedParent = await fs.realpath(path.dirname(requested));
  const canonical = path.join(resolvedParent, path.basename(requested));
  const identity = await fs.lstat(canonical);
  if (!identity.isDirectory() || (typeof process.getuid === "function" &&
      (identity.uid !== process.getuid() || (identity.mode & 0o077) !== 0))) {
    throw new WorkspaceError("Visual staging path must be a private, owned directory.");
  }
  return { path: canonical, identity };
}

async function assertStagingDirectory(staging: StagingDirectory): Promise<void> {
  const current = await fs.lstat(staging.path);
  if (!current.isDirectory() || !sameIdentity(staging.identity, current)) {
    throw new WorkspaceError("Visual staging directory changed during capture processing.");
  }
}

async function safeStagedRead(staging: StagingDirectory, fileName: string, maxBytes: number, signal: AbortSignal) {
  signal.throwIfAborted();
  await assertStagingDirectory(staging);
  const filePath = path.join(staging.path, fileName);
  const beforeOpen = await fs.lstat(filePath);
  const validFile = (stat: Stats) => stat.isFile() && stat.nlink === 1 && stat.size <= maxBytes &&
    (typeof process.getuid !== "function" || stat.uid === process.getuid());
  if (!validFile(beforeOpen)) {
    throw new WorkspaceError(`Visual output ${fileName} must be a regular file under the ${maxBytes}-byte limit.`);
  }
  const handle = await fs.open(filePath, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
  try {
    const stat = await handle.stat();
    if (!validFile(stat) || !sameIdentity(beforeOpen, stat)) {
      throw new WorkspaceError(`Visual output ${fileName} changed before it could be read.`);
    }
    const bytes = Buffer.alloc(stat.size + 1);
    let offset = 0;
    while (offset < bytes.length) {
      signal.throwIfAborted();
      const { bytesRead } = await handle.read(bytes, offset, bytes.length - offset, offset);
      if (!bytesRead) break;
      offset += bytesRead;
    }
    const after = await handle.stat();
    const current = await fs.lstat(filePath);
    await assertStagingDirectory(staging);
    if (offset !== stat.size || after.mtimeMs !== stat.mtimeMs || after.ctimeMs !== stat.ctimeMs ||
        !validFile(after) || !validFile(current) || !sameIdentity(stat, current)) {
      throw new WorkspaceError(`Visual output ${fileName} changed while being read.`);
    }
    return { bytes: bytes.subarray(0, offset), identity: after };
  } finally {
    await handle.close();
  }
}

export async function readNormalizedWebp(filename: string, asset: VisualAsset, signal: AbortSignal): Promise<Buffer> {
  if (path.basename(filename) !== asset.fileName || asset.fileName !== `${asset.id}.webp` ||
      !visualIdSchema.safeParse(asset.id).success) {
    throw new WorkspaceError("Visual cache filename does not match the shot ID.");
  }
  return readVerifiedWebp(filename, asset, MAX_VISUAL_BYTES, signal);
}

async function readVerifiedWebp(filename: string, asset: VisualDriveAsset, maxBytes: number, signal: AbortSignal) {
  const staging = await ownedStagingDirectory(path.dirname(filename));
  const { bytes } = await safeStagedRead(staging, asset.fileName, maxBytes, signal);
  if (bytes.length !== asset.bytes || createHash("sha256").update(bytes).digest("hex") !== asset.sha256) {
    throw new WorkspaceError("Visual cache file differs from the recorded asset.");
  }
  return bytes;
}

export function readVisualArtifact(filename: string, asset: VisualDriveAsset, signal: AbortSignal): Promise<Buffer> {
  if (!artifactName.test(asset.fileName) || path.basename(filename) !== asset.fileName) {
    throw new WorkspaceError("Invalid Visual QA artifact filename.");
  }
  return readVerifiedWebp(filename, asset, MAX_OVERVIEW_BYTES, signal);
}

export async function writeVisualArtifact(filename: string, bytes: Buffer, signal: AbortSignal): Promise<VisualDriveAsset> {
  const fileName = path.basename(filename);
  if (!artifactName.test(fileName) || bytes.length > MAX_OVERVIEW_BYTES) {
    throw new WorkspaceError("Invalid Visual QA artifact filename or size.");
  }
  visualWebpDimensions(bytes);
  signal.throwIfAborted();
  const staging = await ownedStagingDirectory(path.dirname(filename));
  const temporary = path.join(staging.path, `.artifact-${randomUUID()}.tmp`);
  const handle = await fs.open(temporary, "wx", 0o600);
  try {
    try {
      await handle.writeFile(bytes, { signal });
    } finally {
      await handle.close();
    }
    await assertStagingDirectory(staging);
    signal.throwIfAborted();
    await fs.link(temporary, path.join(staging.path, fileName));
  } finally {
    await fs.rm(temporary, { force: true });
  }
  return { fileName, bytes: bytes.length, sha256: createHash("sha256").update(bytes).digest("hex") };
}

async function readCaptureMetadata(staging: StagingDirectory, actualShots: Set<string>, signal: AbortSignal) {
  const { bytes } = await safeStagedRead(staging, MANIFEST_NAME, MAX_MANIFEST_BYTES, signal);
  let parsed: z.infer<typeof captureManifestSchema>;
  try {
    parsed = captureManifestSchema.parse(JSON.parse(bytes.toString("utf8")));
  } catch {
    throw new WorkspaceError("Invalid visual capture-manifest.json schema.");
  }
  const byShot = new Map<string, VisualShotMetadata>();
  for (const { id, fileName, ...metadata } of parsed.assets) {
    if (!actualShots.has(id) || byShot.has(id) || (fileName !== undefined && fileName !== `${id}.webp`)) {
      throw new WorkspaceError("Capture manifest contains an unknown shot, duplicate ID, or mismatched filename.");
    }
    byShot.set(id, metadata);
  }
  return byShot;
}

async function replaceNormalizedFile(staging: StagingDirectory, fileName: string, original: Stats, bytes: Buffer) {
  await assertStagingDirectory(staging);
  const target = path.join(staging.path, fileName);
  const temporary = path.join(staging.path, `.normalize-${randomUUID()}.tmp`);
  let created = false;
  try {
    const handle = await fs.open(temporary, "wx", 0o600);
    created = true;
    try {
      await handle.writeFile(bytes);
    } finally {
      await handle.close();
    }
    const current = await fs.lstat(target);
    await assertStagingDirectory(staging);
    if (!current.isFile() || current.nlink !== 1 || !sameIdentity(current, original) ||
        current.mtimeMs !== original.mtimeMs || current.ctimeMs !== original.ctimeMs) {
      throw new WorkspaceError(`Visual output ${fileName} changed before normalization finished.`);
    }
    await fs.rename(temporary, target);
    created = false;
  } finally {
    if (created) await fs.rm(temporary, { force: true });
  }
}

async function listStagedCaptures(staging: StagingDirectory, signal: AbortSignal): Promise<string[]> {
  const entries = await fs.opendir(staging.path);
  const names: string[] = [];
  for await (const entry of entries) {
    signal.throwIfAborted();
    names.push(entry.name);
    if (names.length > MAX_STAGING_ENTRIES) throw new WorkspaceError("Visual staging contains too many entries.");
  }
  await assertStagingDirectory(staging);
  return names;
}

export async function normalizeVisualAssets({ directory, expectedShots, adapter, metadata, signal }: {
  directory: string;
  expectedShots?: readonly string[];
  adapter: VisualPreset["adapter"];
  metadata?: Readonly<Record<string, VisualShotMetadata>>;
  signal: AbortSignal;
}): Promise<VisualAsset[]> {
  const staging = await ownedStagingDirectory(directory);
  const files = await listStagedCaptures(staging, signal);
  const shotIds = files.filter((file) => /\.webp$/i.test(file)).map((file) => file.slice(0, -5)).sort();
  const actualShots = new Set(shotIds);
  if (!shotIds.length || shotIds.length > MAX_VISUAL_SHOTS || actualShots.size !== shotIds.length ||
      shotIds.some((id) => !visualIdSchema.safeParse(id).success || !files.includes(`${id}.webp`))) {
    throw new WorkspaceError("Visual capture must produce valid, distinct .webp files.");
  }
  if (expectedShots && (shotIds.length !== expectedShots.length || new Set(expectedShots).size !== shotIds.length ||
      expectedShots.some((id) => !actualShots.has(id)))) {
    throw new WorkspaceError("Visual capture outputs do not match the selected shots.");
  }
  const manifest = files.includes(MANIFEST_NAME) ? await readCaptureMetadata(staging, actualShots, signal) : undefined;
  const sharp = await loadOptionalSharp();
  const assets: VisualAsset[] = [];
  for (const id of shotIds) {
    const fileName = `${id}.webp`;
    const source = await safeStagedRead(staging, fileName, MAX_CAPTURE_BYTES, signal);
    const { width, height } = visualWebpDimensions(source.bytes);
    const details = metadata?.[id] ?? manifest?.get(id);
    const declared = details?.viewport;
    if (declared && (declared.width !== width || declared.deviceScaleFactor !== 1 ||
        (details.fullPage ? height < declared.height : height !== declared.height))) {
      throw new WorkspaceError(`Visual shot ${id} does not match its declared DPR 1 viewport.`);
    }
    const viewport = { name: declared?.name ?? id, width, height, deviceScaleFactor: 1 as const };
    let image: Buffer = source.bytes;
    let quality = VISUAL_QUALITY;
    if (sharp && (adapter === "command" || image.length > MAX_VISUAL_BYTES)) {
      const { data } = await decodePixels(sharp, source.bytes, { width, height });
      const encoder = sharp(data, { raw: { width, height, channels: 4 } });
      for (const level of QUALITY_LEVELS) {
        signal.throwIfAborted();
        image = await encoder.webp({ quality: level }).toBuffer();
        quality = level;
        if (image.length <= MAX_VISUAL_BYTES) break;
      }
      if (image.length > MAX_VISUAL_BYTES) throw new WorkspaceError(`Visual shot ${id} exceeds 1 MiB at WebP quality ${quality}.`);
      signal.throwIfAborted();
      visualWebpDimensions(image);
      await replaceNormalizedFile(staging, fileName, source.identity, image);
    } else if (image.length > MAX_VISUAL_BYTES) {
      throw new WorkspaceError(`Visual shot ${id} exceeds 1 MiB. Install optional 'sharp' to re-encode it or reduce the capture size.`);
    }
    signal.throwIfAborted();
    assets.push({
      id, fileName, viewport, bytes: image.length, quality,
      sha256: createHash("sha256").update(image).digest("hex"), changed: true,
      ...(details?.fullPage !== undefined && { fullPage: details.fullPage }),
      ...(details?.audit && { audit: details.audit }), ...(details?.routeId && { routeId: details.routeId })
    });
  }
  await assertStagingDirectory(staging);
  return assets;
}
