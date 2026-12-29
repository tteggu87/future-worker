import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { z } from "zod";
import { COMPAT_ENV, resolveCompatEnv } from "./compat.js";
import type { BashMode, WorkspaceConfig, WriteMode } from "./config.js";
import { writePrivateStateFile } from "./extensions/tasksStore.js";
import { WorkspaceError } from "./guard.js";
import { visualIdSchema, visualPresetRegistrySchema, type VisualPreset } from "./visualQa/types.js";

export interface WorkspaceProfile {
  version?: number;
  root?: string;
  updatedAt?: string;
  profilePath?: string;
  bash?: BashMode | string;
  write?: WriteMode | string;
  allowedRoots?: string[];
  visualAlias?: string;
  visualPresets?: Record<string, VisualPreset>;
}

function expandHome(input: string): string {
  if (input === "~") return os.homedir();
  if (input.startsWith("~/") || input.startsWith("~\\")) {
    return path.join(os.homedir(), input.slice(2));
  }
  return input;
}

export function futureWorkerHome(): string {
  const customHome = resolveCompatEnv(COMPAT_ENV.HOME.primary, COMPAT_ENV.HOME.legacy);
  return customHome ? path.resolve(expandHome(customHome)) : path.join(os.homedir(), ".future-worker");
}

export function profileDir(): string {
  return path.join(futureWorkerHome(), "profiles");
}

function canonicalRootForIdentity(root: string): string {
  const resolved = path.resolve(root);
  try {
    return fs.realpathSync.native(resolved);
  } catch {
    return resolved;
  }
}

export function profileIdForRoot(root: string): string {
  return createHash("sha256").update(canonicalRootForIdentity(root)).digest("hex").slice(0, 24);
}

export function profilePathForRoot(root: string): string {
  return path.join(profileDir(), `${profileIdForRoot(root)}.json`);
}

const MAX_PROFILE_FILE_BYTES = 64 * 1024;
const visualProfileSchema = z.object({
  root: z.string(),
  visualAlias: visualIdSchema,
  visualPresets: visualPresetRegistrySchema
});

function isInsideRoots(target: string, allowedRoots: readonly string[]): boolean {
  return allowedRoots.some((root) => {
    const relative = path.relative(root, target);
    return relative !== ".." && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative);
  });
}

function readPrivateProfileFile(config: Pick<WorkspaceConfig, "allowedRoots">, filename: string): Buffer {
  const invalidFile = () => new WorkspaceError("Visual QA profile must be a private, owned regular file outside all allowed workspace roots.");
  if (!path.isAbsolute(filename)) throw invalidFile();
  let fd: number | undefined;
  try {
    const canonical = path.join(fs.realpathSync.native(path.dirname(filename)), path.basename(filename));
    if (isInsideRoots(canonical, config.allowedRoots)) throw invalidFile();
    const flags = fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0) | (fs.constants.O_NONBLOCK ?? 0);
    fd = fs.openSync(canonical, flags);
    const stat = fs.fstatSync(fd);
    const posix = typeof process.getuid === "function";
    if (!stat.isFile() ||
        (posix && (stat.uid !== process.getuid!() || (stat.mode & 0o077) !== 0)) ||
        stat.nlink !== 1 || stat.size > MAX_PROFILE_FILE_BYTES) {
      throw invalidFile();
    }
    const bytes = Buffer.alloc(MAX_PROFILE_FILE_BYTES + 1);
    let total = 0;
    while (total < bytes.length) {
      const count = fs.readSync(fd, bytes, total, bytes.length - total, null);
      if (count === 0) break;
      total += count;
    }
    if (total > MAX_PROFILE_FILE_BYTES) throw invalidFile();
    return bytes.subarray(0, total);
  } catch {
    throw invalidFile();
  } finally {
    if (fd !== undefined) fs.closeSync(fd);
  }
}

export function loadVisualProfile(config: Pick<WorkspaceConfig, "allowedRoots">, root: string) {
  const filename = profilePathForRoot(root);
  try {
    const directory = path.dirname(filename);
    const stat = fs.lstatSync(directory);
    const canonical = fs.realpathSync.native(directory);
    const posix = typeof process.getuid === "function";
    if (!stat.isDirectory() || (posix && (stat.uid !== process.getuid!() || (stat.mode & 0o077))) ||
        isInsideRoots(canonical, config.allowedRoots)) {
      throw new Error("Profile directory is not private.");
    }
    const stored = JSON.parse(readPrivateProfileFile(config, filename).toString("utf8"));
    const profile = visualProfileSchema.parse(stored);
    if (profile.root !== root) throw new Error("Profile root mismatch.");
    return profile;
  } catch {
    throw new WorkspaceError("Visual QA requires an owner-only profile with an approved alias and valid presets.");
  }
}

export function saveWorkspaceProfile(root: string, profile: WorkspaceProfile): string {
  const canonicalRoot = canonicalRootForIdentity(root);
  const dir = profileDir();
  const filePath = profilePathForRoot(canonicalRoot);
  const { profilePath: _profilePath, ...rest } = profile;
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const payload: WorkspaceProfile = {
    version: 1,
    updatedAt: new Date().toISOString(),
    ...rest,
    root: canonicalRoot
  };
  writePrivateStateFile(filePath, Buffer.from(`${JSON.stringify(payload, null, 2)}\n`));
  return filePath;
}
