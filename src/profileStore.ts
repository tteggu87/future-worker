import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { COMPAT_ENV, resolveCompatEnv } from "./compat.js";
import type { BashMode, WriteMode } from "./config.js";
import { writePrivateStateFile } from "./extensions/tasksStore.js";
import type { VisualPreset } from "./visualQa/types.js";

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

export const codexProHome = futureWorkerHome;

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

function readJsonFile(filePath: string): unknown {
  try {
    return JSON.parse(fs.readFileSync(filePath, "utf8"));
  } catch (error) {
    if (error && typeof error === "object" && "code" in error && error.code === "ENOENT") return {};
    throw error;
  }
}

export function readWorkspaceProfile(root: string): WorkspaceProfile {
  const profilePath = profilePathForRoot(root);
  if (!fs.existsSync(profilePath)) return {};
  const profile = readJsonFile(profilePath);
  if (!profile || typeof profile !== "object" || Array.isArray(profile)) return {};
  const typed = profile as WorkspaceProfile;
  if (typed.root && canonicalRootForIdentity(typed.root) !== canonicalRootForIdentity(root)) return {};
  return { ...typed, profilePath };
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
