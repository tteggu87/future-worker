import path from "node:path";
import type { OverlayOptions } from "sharp";
import type { VisualDriveAsset } from "./driveRclone.js";
import { MAX_OVERVIEW_BYTES, MAX_VISUAL_PIXELS, visualIdSchema, type VisualAsset, type VisualResult } from "./types.js";
import { loadOptionalSharp, readNormalizedWebp, writeVisualArtifact } from "./webp.js";

const TILE_WIDTH = 760;
const TILE_HEIGHT = 540;
const TILE_HEADER = 44;
const TITLE_HEIGHT = 56;
const BACKGROUND = "#0f172a";

function svgBar(width: number, height: number, content: string) {
  return Buffer.from(`<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}">
    <rect width="100%" height="100%" fill="#1e293b"/>
    <g fill="#f8fafc" font-family="sans-serif">${content}</g>
  </svg>`);
}

function shotHeader(asset: VisualAsset) {
  const { width, height } = asset.viewport;
  const label = `${asset.id} · ${width}×${height}`;
  const status = !asset.changed ? "OK" : asset.diffReason === "no_baseline" ? "NEW"
    : asset.diffRatio == null ? "CHANGED" : `CHANGED ${(asset.diffRatio * 100).toFixed(1)}%`;
  const badge = !asset.changed ? "#166534" : status === "NEW" ? "#1d4ed8" : "#9f1239";
  const issues = [asset.audit?.overflowX && "overflowX", asset.audit?.consoleErrors && "console err",
    asset.audit?.pageErrors && "page err"].filter(Boolean).join(" · ");
  return svgBar(TILE_WIDTH, TILE_HEADER, `
    <text x="14" y="28" font-size="${Math.min(16, Math.floor(580 / label.length))}">${label}</text>
    <rect x="405" y="8" width="128" height="28" rx="6" fill="${badge}"/>
    <text x="469" y="27" text-anchor="middle" font-size="13" font-weight="bold">${status}</text>
    <text x="546" y="27" font-size="12" fill="#fda4af">${issues}</text>
  `);
}

export async function generateOverviewContactSheet({ project, suite, directory, assets, runtimeAudit, signal }: {
  project: string;
  suite: string;
  directory: string;
  assets: readonly VisualAsset[];
  runtimeAudit: VisualResult["runtimeAudit"];
  signal: AbortSignal;
}): Promise<VisualDriveAsset | undefined> {
  signal.throwIfAborted();
  const sharp = await loadOptionalSharp();
  if (!sharp || !assets.length) return undefined;
  visualIdSchema.parse(project);
  visualIdSchema.parse(suite);
  const fileName = `00-overview-${project}.webp`;
  if (assets.some((asset) => asset.fileName === fileName)) return undefined;
  const columns = assets.length > 1 ? 2 : 1;
  const width = TILE_WIDTH * columns;
  const rows = Math.ceil(assets.length / columns);
  const height = TITLE_HEIGHT + rows * (TILE_HEIGHT + TILE_HEADER);
  const changed = assets.filter((asset) => asset.changed).length;
  const title = `Visual QA · ${project}/${suite} · shots: ${assets.length} · changed: ${changed} · console: ${runtimeAudit.consoleErrors} · page: ${runtimeAudit.pageErrors} · overflowX: ${runtimeAudit.overflowXRoutes.length}`;
  const titleSize = Math.min(23, Math.floor((width - 40) / (title.length * 0.66)));
  const layers: OverlayOptions[] = [{
    input: svgBar(width, TITLE_HEIGHT, `<text x="20" y="36" font-size="${titleSize}" font-weight="bold">${title}</text>`),
    top: 0, left: 0
  }];
  try {
    for (const [index, asset] of assets.entries()) {
      const source = await readNormalizedWebp(path.join(directory, asset.fileName), asset, signal);
      const thumbnail = await sharp(source, { limitInputPixels: MAX_VISUAL_PIXELS })
        .resize(TILE_WIDTH, TILE_HEIGHT, { fit: "contain", background: BACKGROUND })
        .flatten({ background: BACKGROUND }).png().toBuffer();
      const left = (index % columns) * TILE_WIDTH;
      const top = TITLE_HEIGHT + Math.floor(index / columns) * (TILE_HEIGHT + TILE_HEADER);
      layers.push({ input: shotHeader(asset), top, left }, { input: thumbnail, top: top + TILE_HEADER, left });
    }
    const sheet = sharp({ create: { width, height, channels: 3, background: BACKGROUND } }).composite(layers);
    signal.throwIfAborted();
    let bytes = await sheet.webp({ quality: 82 }).toBuffer();
    for (const quality of [70, 58]) {
      if (bytes.length <= MAX_OVERVIEW_BYTES) break;
      signal.throwIfAborted();
      bytes = await sheet.webp({ quality }).toBuffer();
    }
    if (bytes.length > MAX_OVERVIEW_BYTES) {
      signal.throwIfAborted();
      const scale = 0.85 * Math.sqrt(MAX_OVERVIEW_BYTES / bytes.length);
      bytes = await sharp(bytes, { limitInputPixels: MAX_VISUAL_PIXELS })
        .resize({ width: Math.max(1, Math.floor(width * scale)) }).webp({ quality: 58 }).toBuffer();
    }
    if (bytes.length <= MAX_OVERVIEW_BYTES) return await writeVisualArtifact(path.join(directory, fileName), bytes, signal);
  } catch {
    signal.throwIfAborted();
  }
}
