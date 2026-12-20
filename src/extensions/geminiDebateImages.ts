import type { Stats } from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";
import type { WorkspaceConfig } from "../config.js";
import { fileDigest, readFileImage, sameFileVersion } from "../fileImages.js";
import { WorkspaceError, isSubpath, PathGuard, type Workspace } from "../guard.js";
import { identifyImage } from "../imageOps.js";
import { validGeminiSnapshotTarget } from "./geminiJobQueue.js";
import { isExcludedGeminiSnapshotName } from "./geminiSnapshot.js";

export const MAX_DEBATE_IMAGES = 6;
export const MAX_DEBATE_IMAGE_BYTES = 2 * 1024 * 1024;
const MAX_IMAGE_PIXELS = 16_000_000;

type ImageType = "image/png" | "image/jpeg" | "image/webp";
const imageTypes = new Map<string, ImageType>([
  [".png", "image/png"], [".jpg", "image/jpeg"], [".jpeg", "image/jpeg"], [".webp", "image/webp"]
]);

export function validateDebateImagePaths(paths: readonly string[]): void {
  if (!Array.isArray(paths) || paths.length < 1 || paths.length > MAX_DEBATE_IMAGES ||
      new Set(paths).size !== paths.length || paths.some(relative => {
        if (typeof relative !== "string" || relative.length > 512 || relative.startsWith("~") ||
            !validGeminiSnapshotTarget(relative) || /[*?[\]{}]/.test(relative)) return true;
        const parts = relative.split("/");
        return parts.length > 33 || parts.some(part => isExcludedGeminiSnapshotName(part)) ||
          !imageTypes.has(path.posix.extname(relative).toLowerCase());
      })) {
    throw new WorkspaceError("image_paths must contain 1–6 distinct literal workspace-relative PNG, JPEG or WebP paths.");
  }
}

interface StagedImage {
  stagedPath: string;
  coverage: { path: string; mime_type: ImageType; bytes: number; sha256: string };
}

export async function stageDebateImages(
  config: WorkspaceConfig, workspace: Workspace, jobDir: string, paths: readonly string[], checkBudget: () => void
): Promise<StagedImage[]> {
  if (!paths.length) return [];
  validateDebateImagePaths(paths);
  if (!config.imageViewer) throw new WorkspaceError("Workspace images are disabled by the Gemini policy.");
  const unavailable = () => new WorkspaceError("A selected debate image is missing, changed or excluded by workspace policy.");
  if (!config.allowedRoots.includes(workspace.root)) throw unavailable();
  const nestedRoots = config.allowedRoots.filter(other => other !== workspace.root && isSubpath(other, workspace.root));
  const guard = new PathGuard(config);
  const directories = new Map<string, Stats>();
  const files = new Map<string, Stats>();
  const staged: StagedImage[] = [];
  let remaining = MAX_DEBATE_IMAGE_BYTES;

  for (const relative of paths) {
    checkBudget();
    const { absPath, relPath } = guard.resolve(workspace, relative);
    if (relPath !== relative || nestedRoots.some(root => isSubpath(absPath, root))) throw unavailable();
    let directory = workspace.root;
    let prefix = "";
    for (const part of relative.split("/")) {
      if (!directories.has(directory)) {
        const stat = await fsp.lstat(directory);
        if (!stat.isDirectory() || await fsp.realpath(directory) !== directory) throw unavailable();
        directories.set(directory, stat);
      }
      directory = path.join(directory, part);
      prefix = path.posix.join(prefix, part);
      if (guard.isBlockedRelativePath(prefix) || guard.isBlockedRelativePath(prefix.toLowerCase())) throw unavailable();
    }
    if (await fsp.realpath(absPath) !== absPath) throw unavailable();
    const image = await readFileImage(absPath, remaining, relative);
    if (!image || [...files.values()].some(other => other.dev === image.stat.dev && other.ino === image.stat.ino)) throw unavailable();
    files.set(absPath, image.stat);
    const extension = path.extname(relative).toLowerCase();
    const { mimeType, width, height } = identifyImage(image.data);
    if (!width || !height || mimeType === "image/gif" || mimeType !== imageTypes.get(extension)) {
      throw new WorkspaceError("A debate image has invalid dimensions or does not match its file extension.");
    }
    if (width > MAX_IMAGE_PIXELS / height) throw new WorkspaceError("A debate image exceeds 16 megapixels.");
    const stagedPath = path.join(jobDir, "image-" + (staged.length + 1) + extension);
    await fsp.writeFile(stagedPath, image.data, { flag: "wx", mode: 0o600 });
    staged.push({ stagedPath, coverage: { path: relative, mime_type: mimeType, bytes: image.data.length, sha256: fileDigest(image.data) } });
    remaining -= image.data.length;
  }

  for (const [directory, before] of directories) {
    checkBudget();
    const after = await fsp.lstat(directory);
    if (!after.isDirectory() || before.dev !== after.dev || before.ino !== after.ino ||
        before.ctimeMs !== after.ctimeMs || before.mtimeMs !== after.mtimeMs ||
        await fsp.realpath(directory) !== directory) throw unavailable();
  }
  for (const [filename, before] of files) {
    if (!sameFileVersion(before, await fsp.lstat(filename))) throw unavailable();
  }
  return staged;
}
