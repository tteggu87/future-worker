import { createHash } from "node:crypto";
import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";
import { StringDecoder } from "node:string_decoder";
import { z } from "zod";
import { VM_PROTOCOL_MARKERS } from "../compat.js";
import type { WorkspaceConfig } from "../config.js";
import { WorkspaceError, isSubpath } from "../guard.js";
import {
  geminiPrivatePath, MAX_SERIALIZED_OUTPUT_TEXT, validGeminiSnapshotTarget
} from "./geminiJobQueue.js";

export const MAX_SETTINGS_BYTES = 64 * 1024;
export const MAX_RUN_OUTPUT_BYTES = 96 * 1024;
export const MAX_CONTROL_BYTES = 24 * 1024;
export const MAX_REVIEW_FILE_BYTES = 128 * 1024;
const TRUNCATED = "\n[output truncated]\n";
export const GEMINI_VM_TIMEOUTS = {
  preset: { defaultMs: 60_000, maxMs: 180_000 },
  command: { defaultMs: 110_000, maxMs: 300_000 }
} as const;
export const RUNTIME_DEADLINE_MARKER = VM_PROTOCOL_MARKERS.DEADLINE;
const PRESET_ID = /^[a-z][a-z0-9_-]{0,63}$/;
const MANIFEST_KIND = z.enum(["unittest", "pytest", "ruff", "npm-test", "npm-build", "npm-typecheck", "source-check"]);
const supportedOverlayVersion = z.union([z.literal(1), z.literal(2)]);
const overlaySchema = z.strictObject({
  version: supportedOverlayVersion.optional(),
  archiveSha256: z.string().regex(/^[a-f0-9]{64}$/),
  lockSha256: z.string().regex(/^[a-f0-9]{64}$/)
});
const nodeOverlaySchema = overlaySchema.extend({
  version: z.literal(1),
  nodeAbi: z.number().int().min(1).max(10_000)
});
const resourceSchema = z.strictObject({
  cpuCount: z.number().int().min(2).max(4),
  memoryMiB: z.number().int().min(1024).max(2048),
  archiveFormat: z.enum(["gzip", "newc"]).optional()
});
export const settingsSchema = z.strictObject({
  version: z.literal(1),
  runner: z.string().min(1).max(4096),
  presets: z.array(z.strictObject({
    id: z.string().regex(PRESET_ID),
    workspaceRoot: z.string().min(1).max(4096),
    kind: MANIFEST_KIND,
    paths: z.array(z.string().min(1).max(512)).max(16),
    pytestOverlay: overlaySchema.optional()
  })).max(128),
  projects: z.array(z.strictObject({
    workspaceRoot: z.string().min(1).max(4096),
    nodeOverlay: nodeOverlaySchema.optional(),
    resources: resourceSchema.optional()
  })).max(128).optional()
});
export const runnerReadySchema = z.object({
  status: z.literal("ready"), backend: z.literal("vm"), version: z.literal(1),
  pytestOverlayVersion: supportedOverlayVersion.optional(),
  boundedOutputVersion: z.literal(1).optional(),
  nodeOverlayVersion: z.literal(1).optional(),
  resourceVersion: z.literal(1).optional(),
  reviewDiffVersion: z.literal(1).optional()
});
const reviewSchema = z.strictObject({
  version: z.literal(1),
  status: z.enum(["complete", "truncated", "unavailable"]),
  changes: z.array(z.strictObject({
    path: z.string().min(1).max(1024),
    before_sha256: z.string().regex(/^[a-f0-9]{64}$/),
    unified_diff: z.string().min(1).max(20 * 1024)
  })).max(128),
  omitted: z.strictObject({
    new: z.int().nonnegative(), deleted: z.int().nonnegative(), binary: z.int().nonnegative(),
    limited: z.int().nonnegative(), unsafe: z.int().nonnegative()
  })
});
const timingSchema = z.strictObject({
  prepare_ms: z.int().nonnegative(), archive_ms: z.int().nonnegative(), initrd_ms: z.int().nonnegative(),
  launch_ms: z.int().nonnegative(), guest_ready_ms: z.int().nonnegative().optional()
});
export const controlSchema = z.strictObject({
  version: z.literal(1), output_truncated: z.literal(true).optional(),
  timings: timingSchema, review_diff: reviewSchema.optional()
});
export const guestOutputSchema = z.strictObject({
  stdout: z.string().optional(), review_diff: reviewSchema.optional(), vm_timings: timingSchema.optional()
});

export type Settings = z.infer<typeof settingsSchema>;
export type Preset = Settings["presets"][number];
export type ProjectSettings = NonNullable<Settings["projects"]>[number];
export type NodeOverlaySelection = { workspaceId?: string; nodeOverlay?: z.infer<typeof nodeOverlaySchema> };
export type GuestAction = ({
  type: "preset"; preset: string; kind: Preset["kind"]; paths: string[];
  pytestOverlay?: z.infer<typeof overlaySchema>;
} | { type: "command"; command: string }) & NodeOverlaySelection;
export type GuestRequest = {
  version: 1; timeoutMs: number; action: GuestAction; reviewDiff?: true; resources?: ProjectSettings["resources"];
};
export type ActionInput = { preset: string; snapshotPaths?: string[] } | { command: string; snapshotPaths?: string[]; reviewDiff?: boolean };
export type JobInput = ActionInput & {
  operationId: string; timeoutMs?: number;
};
export type GuestOutput = z.infer<typeof guestOutputSchema>;
export type Review = z.infer<typeof reviewSchema>;
export type RunnerCapabilities = Omit<z.infer<typeof runnerReadySchema>, "status" | "backend" | "version">;
export type JobError = "state_write_failed" | "cleanup_failed" | "interrupted";
export type ProbeFailure = "runner_changed" | "timeout" | "probe_failed" | "output_limit" | "invalid_response" | "shutdown";
export type ReadinessReason = ProbeFailure | "state_unavailable" | "check_pending";
export type Readiness = { status: "starting" | "ready" | "unavailable"; checkedAt?: string; reason?: ReadinessReason };
export type ReadinessEvent = "starting" | "ready" | ProbeFailure;
export type ProbeResult = ({ ready: true } & RunnerCapabilities) | { ready: false; reason: ProbeFailure };
export type PresetInfo = Pick<Preset, "id" | "kind">;

export const vmRunnerUnavailable = () => new WorkspaceError("The Gemini VM runner is unavailable.");

export function runnerStamp(filename: string): string {
  const stat = fs.lstatSync(filename);
  const posix = typeof process.getuid === "function";
  if (!stat.isFile() || stat.nlink !== 1 ||
      (posix && (stat.uid !== process.getuid!() || (stat.mode & 0o077) || !(stat.mode & 0o100))) ||
      fs.realpathSync.native(filename) !== filename) throw vmRunnerUnavailable();
  return [stat.dev, stat.ino, stat.size, stat.mtimeMs, stat.ctimeMs].join(":");
}

export function missingRunnerPath(filename: string, roots: readonly string[]): string {
  const normalized = path.resolve(filename);
  let ancestor = path.dirname(normalized);
  for (;;) {
    let canonical: string;
    try {
      canonical = fs.realpathSync.native(ancestor);
    } catch (error) {
      const parent = path.dirname(ancestor);
      if ((error as NodeJS.ErrnoException).code !== "ENOENT" || parent === ancestor) throw vmRunnerUnavailable();
      ancestor = parent;
      continue;
    }
    const inferred = path.join(canonical, path.relative(ancestor, normalized));
    if (!fs.statSync(canonical).isDirectory() ||
        roots.some((root) => isSubpath(inferred, root) || isSubpath(root, inferred))) throw vmRunnerUnavailable();
    return inferred;
  }
}

function validatePresets(config: Pick<WorkspaceConfig, "allowedRoots">, presets: Preset[]): void {
  const keys = new Set<string>();
  for (const preset of presets) {
    const key = preset.workspaceRoot + "\0" + preset.id;
    const npm = preset.kind.startsWith("npm-");
    if (!config.allowedRoots.includes(preset.workspaceRoot) || keys.has(key) ||
        !preset.paths.every(validGeminiSnapshotTarget) || (npm ? preset.paths.length !== 0 : !preset.paths.length) ||
        (preset.kind === "unittest" && preset.paths.length !== 1) ||
        (preset.kind === "source-check" && (preset.paths.length !== 1 || preset.paths[0] !== ".")) ||
        (preset.pytestOverlay && preset.kind !== "pytest")) {
      throw new WorkspaceError("The Gemini VM preset configuration has an invalid project, ID, or target.");
    }
    keys.add(key);
  }
}

export function parseGeminiExecutionSettings(config: Pick<WorkspaceConfig, "allowedRoots">, value: unknown): Settings {
  const settings = settingsSchema.parse(value);
  validatePresets(config, settings.presets);
  const projects = new Set<string>();
  for (const { workspaceRoot } of settings.projects ?? []) {
    if (!config.allowedRoots.includes(workspaceRoot) || projects.has(workspaceRoot)) {
      throw new WorkspaceError("The Gemini VM project configuration has an invalid or duplicate workspace.");
    }
    projects.add(workspaceRoot);
  }
  return settings;
}

export function validateGeminiExecutionRunner(config: Pick<WorkspaceConfig, "allowedRoots">, filename: string): void {
  runnerStamp(geminiPrivatePath(filename, config.allowedRoots, vmRunnerUnavailable));
}

export class BoundedLog {
  private readonly head: Buffer;
  private readonly tail: Buffer;
  private bytes = 0;
  private position = 0;

  constructor(private readonly limit: number) {
    this.head = Buffer.alloc(Math.floor((limit - TRUNCATED.length) / 4));
    this.tail = Buffer.alloc(limit - this.head.length);
  }

  get truncated(): boolean {
    return this.bytes > this.limit;
  }

  append(chunk: Buffer): void {
    const count = Math.min(Math.max(0, this.head.length - this.bytes), chunk.length);
    if (count) chunk.copy(this.head, this.bytes, 0, count);
    this.bytes += chunk.length;
    const rest = chunk.subarray(count);
    if (rest.length >= this.tail.length) {
      rest.copy(this.tail, 0, rest.length - this.tail.length);
      this.position = 0;
    } else {
      const first = Math.min(rest.length, this.tail.length - this.position);
      rest.copy(this.tail, this.position, 0, first);
      rest.copy(this.tail, 0, first);
      this.position = (this.position + rest.length) % this.tail.length;
    }
  }

  text(): string {
    const head = this.head.subarray(0, Math.min(this.bytes, this.head.length));
    if (!this.truncated) {
      return Buffer.concat([head, this.tail.subarray(0, this.bytes - head.length)]).toString("utf8");
    }
    const tail = Buffer.concat([this.tail.subarray(this.position), this.tail.subarray(0, this.position)]).subarray(TRUNCATED.length);
    let first = 0;
    while (first < tail.length && (tail[first]! & 0xc0) === 0x80) first++;
    return new StringDecoder("utf8").write(head) + TRUNCATED + tail.subarray(first).toString("utf8");
  }
}

export function fitRunLog(text: string, limit: number): { text: string; truncated: boolean } {
  const bytes = Buffer.from(text);
  const budget = Buffer.byteLength(JSON.stringify(text)) > MAX_SERIALIZED_OUTPUT_TEXT
    ? Math.min(limit, Math.floor((MAX_SERIALIZED_OUTPUT_TEXT - 2) / 2))
    : limit;
  if (bytes.length <= budget) return { text, truncated: false };
  const bounded = new BoundedLog(budget);
  bounded.append(bytes);
  return { text: bounded.text(), truncated: true };
}

function unavailableReview(): Review {
  return {
    version: 1, status: "unavailable", changes: [],
    omitted: { new: 0, deleted: 0, binary: 0, limited: 0, unsafe: 0 }
  };
}

export async function verifiedReview(review: Review | undefined, jobDir: string, clean: (value: string) => string): Promise<Review> {
  if (!review || review.status === "unavailable") return unavailableReview();
  const root = path.join(jobDir, "workspace");
  const paths = new Set<string>();
  const changes: Review["changes"] = [];
  let unsafe = 0;
  for (const change of review.changes) {
    if (!validGeminiSnapshotTarget(change.path) || change.path === "." || paths.has(change.path) ||
        !change.unified_diff.startsWith(`--- a/${change.path}\n+++ b/${change.path}\n@@ `) ||
        clean(change.unified_diff) !== change.unified_diff) {
      unsafe++;
      continue;
    }
    paths.add(change.path);
    try {
      const file = path.join(root, change.path);
      const flags = fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0) | (fs.constants.O_NONBLOCK ?? 0);
      const handle = await fsp.open(file, flags);
      try {
        const stat = await handle.stat();
        if (!stat.isFile() || stat.nlink !== 1 || stat.size > MAX_REVIEW_FILE_BYTES ||
            await fsp.realpath(file) !== file ||
            createHash("sha256").update(await handle.readFile()).digest("hex") !== change.before_sha256) {
          unsafe++;
          continue;
        }
        changes.push(change);
      } finally {
        await handle.close();
      }
    } catch {
      unsafe++;
    }
  }
  return unsafe ? {
    ...review, status: changes.length ? "truncated" : "unavailable", changes,
    omitted: { ...review.omitted, unsafe: review.omitted.unsafe + unsafe }
  } : review;
}
