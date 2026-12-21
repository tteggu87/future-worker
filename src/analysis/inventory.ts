import { createHash } from "node:crypto";
import fsp from "node:fs/promises";
import type { WorkspaceConfig } from "../config.js";
import { listFiles, textScanByteLimit } from "../fsOps.js";
import type { PathGuard, Workspace } from "../guard.js";
import { getCachedTextEligibility, setCachedTextEligibility } from "./cache.js";
import { classifyFileRole, classifyLanguage, isEntrypoint, isGeneratedFile } from "./classify.js";
import { DEFAULT_ANALYSIS_LIMITS, type InventoryFile, type InventoryResult } from "./types.js";

const INVENTORY_CONCURRENCY = 12;
const TRANSIENT_FS_ERRORS = new Set(["EMFILE", "ENFILE", "EBUSY", "EAGAIN", "ETIMEDOUT", "EINTR", "EACCES", "EPERM"]);

export async function inventoryWorkspace(
  config: WorkspaceConfig, guard: PathGuard, workspace: Workspace, root = ".", includeIgnored = false
): Promise<InventoryResult> {
  const maxFiles = (config.analysisLimits ?? DEFAULT_ANALYSIS_LIMITS).maxInventoryFiles;
  const candidates = await listFiles(guard, workspace, {
    root, includeHidden: true, excludeExplorationNoise: !includeIgnored, prioritizeExploration: true, maxFiles: maxFiles + 1
  });
  const truncated = candidates.length > maxFiles;
  const bounded = candidates.slice(0, maxFiles);
  const scanLimit = textScanByteLimit(config);
  const policyKey = String(scanLimit);
  const results = new Array<InventoryFile | undefined>(bounded.length);
  let cursor = 0;

  async function worker(): Promise<void> {
    while (cursor < bounded.length) {
      const index = cursor++;
      const candidate = bounded[index]!;
      try {
        const resolved = guard.resolve(workspace, candidate);
        const stat = await fsp.stat(resolved.absPath);
        if (!stat.isFile()) continue;
        const identity = `${stat.dev}:${stat.ino}`;
        const cacheKey = `${workspace.root}\0${resolved.relPath}`;
        const cached = getCachedTextEligibility(cacheKey);
        let isText: boolean;
        if (
          cached &&
          cached.bytes === stat.size &&
          cached.modifiedMs === stat.mtimeMs &&
          cached.changedMs === stat.ctimeMs &&
          cached.identity === identity &&
          cached.policyKey === policyKey
        ) {
          isText = cached.isText;
        } else {
          let cacheable = true;
          try {
            await guard.assertTextFile(resolved.absPath, scanLimit);
            isText = true;
          } catch (err) {
            isText = false;
            const code = (err as NodeJS.ErrnoException | undefined)?.code;
            if (code && TRANSIENT_FS_ERRORS.has(code)) cacheable = false;
          }
          if (cacheable) {
            setCachedTextEligibility(cacheKey, {
              bytes: stat.size,
              modifiedMs: stat.mtimeMs,
              changedMs: stat.ctimeMs,
              identity,
              policyKey,
              isText
            });
          }
        }
        if (!isText) continue;
        const language = classifyLanguage(resolved.relPath);
        results[index] = {
          path: resolved.relPath,
          bytes: stat.size,
          modifiedMs: stat.mtimeMs,
          changedMs: stat.ctimeMs,
          identity,
          language,
          role: classifyFileRole(resolved.relPath, language),
          generated: isGeneratedFile(resolved.relPath),
          entrypoint: isEntrypoint(resolved.relPath)
        };
      } catch {
        // Blocked, escaping, unreadable, binary, and oversized files are absent by design.
      }
    }
  }

  const workerCount = Math.min(INVENTORY_CONCURRENCY, bounded.length);
  if (workerCount > 0) {
    await Promise.all(Array.from({ length: workerCount }, () => worker()));
  }
  const files = results.filter((item): item is InventoryFile => item !== undefined);

  const fingerprint = createHash("sha256")
    .update([...files].sort((a, b) => a.path.localeCompare(b.path))
      .map((file) => `${file.path}:${file.bytes}:${file.modifiedMs}:${file.changedMs ?? 0}:${file.identity ?? ""}`).join("\n"))
    .digest("hex");
  const warnings = truncated ? [`Inventory truncated at ${maxFiles} files.`] : [];
  return {
    files,
    fingerprint,
    coverage: {
      inventoryFiles: files.length,
      analyzedFiles: 0,
      scannedBytes: 0,
      symbolCount: 0,
      relationshipCount: 0,
      truncated,
      warnings
    }
  };
}
