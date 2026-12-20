import path from "node:path";
import { WorkspaceError } from "../guard.js";
import type { VisualDriveAsset } from "./driveRclone.js";
import { MAX_OVERVIEW_BYTES, type VisualAsset } from "./types.js";
import { decodeVisualWebp, loadOptionalSharp, readNormalizedWebp, writeVisualArtifact } from "./webp.js";

const CHANNEL_TOLERANCE = 8;
type Pixels = Awaited<ReturnType<typeof decodeVisualWebp>>;

async function renderDiff(filename: string, before: Pixels, current: Pixels,
  tile: { width: number; height: number; changed: Uint8Array }, signal: AbortSignal): Promise<VisualDriveAsset | undefined> {
  const sharp = await loadOptionalSharp();
  if (!sharp) return undefined;
  const { width, height, changed } = tile;
  const raw = { width, height, channels: 4 as const };
  const resize = (image: Pixels) => sharp(image.data, {
    raw: { width: image.width, height: image.height, channels: 4 }
  }).resize(width, height, { fit: "fill" });
  const beforeTile = await resize(before).png().toBuffer();
  const currentPixels = await resize(current).raw().toBuffer();
  const afterTile = await sharp(currentPixels, { raw }).png().toBuffer();
  for (let pixel = 0, offset = 0; pixel < changed.length; pixel++, offset += 4) {
    if (changed[pixel]) {
      currentPixels[offset] = 0xff;
      currentPixels[offset + 1] = 0x2d;
      currentPixels[offset + 2] = 0x55;
      currentPixels[offset + 3] = 0xff;
    } else {
      currentPixels[offset] *= 0.35;
      currentPixels[offset + 1] *= 0.35;
      currentPixels[offset + 2] *= 0.35;
    }
  }
  const highlightTile = await sharp(currentPixels, { raw }).png().toBuffer();
  const sheet = sharp({ create: { width: width * 3, height, channels: 4, background: "#0f172a" } })
    .composite([beforeTile, afterTile, highlightTile].map((input, index) => ({ input, top: 0, left: index * width })));
  for (const quality of [80, 65]) {
    signal.throwIfAborted();
    const bytes = await sheet.webp({ quality }).toBuffer();
    if (bytes.length <= MAX_OVERVIEW_BYTES) return writeVisualArtifact(filename, bytes, signal);
  }
}

export async function diffVisualAsset(
  asset: VisualAsset,
  currentFile: string,
  previous?: { asset: VisualAsset; filename: string },
  signal: AbortSignal = new AbortController().signal,
  diffOutputPath?: string
): Promise<VisualAsset & { diffArtifact?: VisualDriveAsset }> {
  signal.throwIfAborted();
  if (!previous || previous.asset.id !== asset.id) {
    return { ...asset, changed: true, diffRatio: null, diffReason: "no_baseline" };
  }

  const { viewport, sha256 } = asset;
  const baseline = previous.asset.viewport;
  if (baseline.name !== viewport.name || baseline.width !== viewport.width || baseline.height !== viewport.height ||
      baseline.deviceScaleFactor !== viewport.deviceScaleFactor) {
    return { ...asset, changed: true, diffRatio: null, diffReason: "viewport_changed" };
  }
  if (previous.asset.sha256 === sha256) return { ...asset, changed: false, diffRatio: 0 };

  let current;
  try {
    current = await decodeVisualWebp(await readNormalizedWebp(currentFile, asset, signal));
  } catch (error) {
    if (error instanceof WorkspaceError && error.failureKind === "sharp_unavailable") {
      return { ...asset, changed: true, diffRatio: null, diffReason: "sharp_unavailable" };
    }
    throw error;
  }
  let before;
  try {
    before = await decodeVisualWebp(await readNormalizedWebp(previous.filename, previous.asset, signal));
  } catch {
    signal.throwIfAborted();
    return { ...asset, changed: true, diffRatio: null, diffReason: "baseline_unavailable" };
  }
  signal.throwIfAborted();
  if (current.width !== before.width || current.height !== before.height) {
    return { ...asset, changed: true, diffRatio: null, diffReason: "viewport_changed" };
  }

  let changedPixels = 0;
  const scale = Math.min(1, 600 / current.width, 1800 / current.height);
  const width = Math.max(1, Math.round(current.width * scale));
  const height = Math.max(1, Math.round(current.height * scale));
  const mask = diffOutputPath ? new Uint8Array(width * height) : undefined;
  for (let y = 0, offset = 0; y < current.height; y++) {
    const row = Math.floor(y * height / current.height) * width;
    for (let x = 0; x < current.width; x++, offset += 4) {
      if (Math.abs(current.data[offset] - before.data[offset]) > CHANNEL_TOLERANCE ||
          Math.abs(current.data[offset + 1] - before.data[offset + 1]) > CHANNEL_TOLERANCE ||
          Math.abs(current.data[offset + 2] - before.data[offset + 2]) > CHANNEL_TOLERANCE ||
          Math.abs(current.data[offset + 3] - before.data[offset + 3]) > CHANNEL_TOLERANCE) {
        changedPixels++;
        if (mask) mask[row + Math.floor(x * width / current.width)] = 1;
      }
    }
  }
  const result = { ...asset, changed: changedPixels > 0, diffRatio: changedPixels / (current.width * current.height) };
  if (!changedPixels || !mask || !diffOutputPath || path.basename(diffOutputPath) !== `diff-${asset.id}.webp`) return result;
  try {
    const diffArtifact = await renderDiff(diffOutputPath, before, current, { width, height, changed: mask }, signal);
    return diffArtifact ? { ...result, diffFileName: diffArtifact.fileName, diffArtifact } : result;
  } catch {
    signal.throwIfAborted();
    return result;
  }
}
