import { WorkspaceError } from "../guard.js";
import type { VisualAsset } from "./types.js";
import { decodeVisualWebp, readNormalizedWebp } from "./webp.js";

export async function diffVisualAsset(
  asset: VisualAsset,
  currentFile: string,
  previous?: { asset: VisualAsset; filename: string },
  signal: AbortSignal = new AbortController().signal
): Promise<VisualAsset> {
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
  for (let offset = 0; offset < current.data.length; offset += 4) {
    if (current.data[offset] !== before.data[offset] || current.data[offset + 1] !== before.data[offset + 1] ||
        current.data[offset + 2] !== before.data[offset + 2] || current.data[offset + 3] !== before.data[offset + 3]) {
      changedPixels += 1;
    }
  }
  return { ...asset, changed: changedPixels > 0, diffRatio: changedPixels / (current.width * current.height) };
}
