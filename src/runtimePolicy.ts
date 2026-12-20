import { randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { z } from "zod";
import type { BashMode } from "./config.js";
import { isSubpath } from "./guard.js";

const MAX_POLICY_BYTES = 4096;
const READ_FLAGS = fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0) | (fs.constants.O_NONBLOCK ?? 0);
const UTF8_STRICT = new TextDecoder("utf-8", { fatal: true });

export const runtimeBashPolicySchema = z.strictObject({
  version: z.literal(1),
  bashMode: z.enum(["off", "safe", "full"])
});

export type RuntimeBashPolicy = z.infer<typeof runtimeBashPolicySchema>;

interface PolicyCacheEntry {
  dev: bigint;
  ino: bigint;
  size: bigint;
  mtimeNs: bigint;
  ctimeNs: bigint;
  bashMode: BashMode;
}

function isPrivateRegularFile(stat: fs.Stats | fs.BigIntStats): boolean {
  if (!stat.isFile() || Number(stat.nlink) !== 1 || Number(stat.size) > MAX_POLICY_BYTES) {
    return false;
  }
  if (process.platform !== "win32" && typeof process.getuid === "function") {
    const uid = Number(stat.uid);
    const mode = Number(stat.mode);
    if (uid !== process.getuid() || (mode & 0o077) !== 0) {
      return false;
    }
  }
  return true;
}

function realPathForCheck(target: string): string {
  try {
    return fs.realpathSync.native(target);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    const parent = path.dirname(target);
    if (parent === target) throw error;
    return path.join(realPathForCheck(parent), path.basename(target));
  }
}

export function assertSeparatePolicyPath(policyPath: string, allowedRoots: readonly string[]): string {
  if (!path.isAbsolute(policyPath)) {
    throw new Error("The bash policy path must be an absolute path.");
  }
  const resolved = path.resolve(policyPath);
  const existing = fs.lstatSync(resolved, { throwIfNoEntry: false });
  if (existing?.isSymbolicLink()) {
    throw new Error("The bash policy path must not be a symbolic link.");
  }
  const realTarget = realPathForCheck(resolved);
  const realParent = realPathForCheck(path.dirname(resolved));
  for (const root of allowedRoots) {
    const realRoot = realPathForCheck(path.resolve(root));
    if (
      isSubpath(realTarget, realRoot) ||
      isSubpath(realRoot, realTarget) ||
      isSubpath(realParent, realRoot)
    ) {
      throw new Error("The bash policy path must be outside all allowed workspace roots.");
    }
  }
  return resolved;
}

export function createRuntimeBashPolicyReader(options: {
  policyPath?: string;
  fallbackBashMode: BashMode;
  writeEnabled: boolean;
  allowedRoots: readonly string[];
  onError?: (reason: string) => void;
}): () => BashMode {
  if (!options.writeEnabled) {
    return () => "off";
  }
  if (!options.policyPath) {
    return () => options.fallbackBashMode;
  }

  const target = assertSeparatePolicyPath(options.policyPath, options.allowedRoots);
  let cached: PolicyCacheEntry | undefined;

  const failClosed = (): BashMode => {
    cached = undefined;
    options.onError?.("invalid_bash_policy");
    return "off";
  };

  return () => {
    let stat: fs.BigIntStats;
    try {
      const entry = fs.lstatSync(target, { bigint: true, throwIfNoEntry: false });
      if (!entry) {
        cached = undefined;
        return options.fallbackBashMode;
      }
      stat = entry;
    } catch {
      return failClosed();
    }

    if (stat.isSymbolicLink() || !isPrivateRegularFile(stat)) {
      return failClosed();
    }

    if (
      cached &&
      cached.dev === stat.dev &&
      cached.ino === stat.ino &&
      cached.size === stat.size &&
      cached.mtimeNs === stat.mtimeNs &&
      cached.ctimeNs === stat.ctimeNs
    ) {
      return cached.bashMode;
    }

    let fd: number | undefined;
    try {
      fd = fs.openSync(target, READ_FLAGS);
      const opened = fs.fstatSync(fd, { bigint: true });
      if (
        opened.dev !== stat.dev ||
        opened.ino !== stat.ino ||
        !isPrivateRegularFile(opened)
      ) {
        return failClosed();
      }
      const size = Number(opened.size);
      const buffer = Buffer.alloc(MAX_POLICY_BYTES + 1);
      let length = 0;
      while (length < buffer.length) {
        const bytesRead = fs.readSync(fd, buffer, length, buffer.length - length, null);
        if (bytesRead === 0) break;
        length += bytesRead;
      }
      if (length !== size || length > MAX_POLICY_BYTES) {
        return failClosed();
      }
      const text = UTF8_STRICT.decode(buffer.subarray(0, length));
      const parsed = runtimeBashPolicySchema.parse(JSON.parse(text));
      cached = {
        dev: opened.dev,
        ino: opened.ino,
        size: opened.size,
        mtimeNs: opened.mtimeNs,
        ctimeNs: opened.ctimeNs,
        bashMode: parsed.bashMode
      };
      return parsed.bashMode;
    } catch {
      return failClosed();
    } finally {
      if (fd !== undefined) {
        try {
          fs.closeSync(fd);
        } catch {
          // Ignore close failures after reading policy.
        }
      }
    }
  };
}

export function writeRuntimeBashPolicy(policyPath: string, bashMode: BashMode): void {
  const validated = runtimeBashPolicySchema.parse({ version: 1, bashMode });
  const target = path.resolve(policyPath);
  const directory = path.dirname(target);
  fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
  const tempPath = path.join(directory, `.${path.basename(target)}.${randomUUID()}`);
  let fd: number | undefined;
  try {
    fd = fs.openSync(tempPath, "wx", 0o600);
    fs.writeFileSync(fd, `${JSON.stringify(validated)}\n`, "utf8");
    fs.fsyncSync(fd);
    fs.closeSync(fd);
    fd = undefined;
    fs.renameSync(tempPath, target);
  } catch (error) {
    if (fd !== undefined) {
      try {
        fs.closeSync(fd);
      } catch {
        // Ignore close error during rollback.
      }
    }
    fs.rmSync(tempPath, { force: true });
    throw error;
  }
}
