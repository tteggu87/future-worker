import os from "node:os";
import path from "node:path";
import type { WorkspaceConfig } from "./config.js";
import { workspaceIdForRoot } from "./workspaceCatalog.js";

export type PathRedactions = Array<[string, string]>;

export function pathRedactions(config: Pick<WorkspaceConfig, "allowedRoots" | "skillsDir">, discovered: unknown = undefined): PathRedactions {
  const replacements = new Map<string, string>();
  const add = (value: unknown, label: string): void => {
    if (typeof value !== "string" || !value || !path.isAbsolute(value)) return;
    if (!replacements.has(value)) replacements.set(value, label);
  };

  const collectWorkspaceRoots = (value: unknown): void => {
    if (Array.isArray(value)) {
      value.forEach(collectWorkspaceRoots);
      return;
    }
    if (!value || typeof value !== "object") return;
    const record = value as Record<string, unknown>;
    if (typeof record.root === "string") {
      const id = record.id ?? record.workspace_id ?? record.project_id;
      add(record.root, `[workspace:${typeof id === "string" && id ? id : workspaceIdForRoot(record.root)}]`);
    }
    Object.values(record).forEach(collectWorkspaceRoots);
  };
  if (discovered !== undefined) collectWorkspaceRoots(discovered);

  for (const allowedRoot of config.allowedRoots) add(allowedRoot, `[workspace:${workspaceIdForRoot(allowedRoot)}]`);
  if (config.skillsDir) add(config.skillsDir, "[skills]");
  add(os.homedir(), "[home]");
  return [...replacements.entries()].sort((a, b) => b[0].length - a[0].length);
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

const boundaryPatterns = new Map<string, RegExp>();

function boundaryPattern(absolutePath: string, ignoreCase: boolean): RegExp {
  const flags = ignoreCase ? "gi" : "g";
  const key = `${flags}\0${absolutePath}`;
  const cached = boundaryPatterns.get(key);
  if (cached) return cached;
  const pattern = new RegExp(`${escapeRegExp(absolutePath)}(?![A-Za-z0-9_.-])`, flags);
  boundaryPatterns.set(key, pattern);
  return pattern;
}

export function redactPathsInText(value: string, ordered: PathRedactions, ignoreCase = false): string {
  let output = value;
  for (const [absolutePath, label] of ordered) {
    output = output.replace(boundaryPattern(absolutePath, ignoreCase), label);
  }
  return output;
}

export function redactPathsDeep<T>(value: T, ordered: PathRedactions, ignoreCase = false): T {
  if (!ordered.length) return value;
  const walk = (input: unknown): unknown => {
    if (typeof input === "string") return redactPathsInText(input, ordered, ignoreCase);
    if (Array.isArray(input)) return input.map(walk);
    if (input && typeof input === "object") {
      return Object.fromEntries(Object.entries(input as Record<string, unknown>).map(([key, child]) => [key, walk(child)]));
    }
    return input;
  };
  return walk(value) as T;
}

const WHOLE_STRING_ABSOLUTE_PATH = /^(?:\/[^\0\n]*|[A-Za-z]:[\\/][^\0\n]*)$/;

function mapStrings<T>(value: T, fn: (input: string) => string): T {
  const walk = (input: unknown): unknown => {
    if (typeof input === "string") return fn(input);
    if (Array.isArray(input)) return input.map(walk);
    if (input && typeof input === "object") {
      return Object.fromEntries(Object.entries(input as Record<string, unknown>).map(([key, child]) => [key, walk(child)]));
    }
    return input;
  };
  return walk(value) as T;
}

export function redactConfigPaths<T>(
  config: WorkspaceConfig,
  value: T,
  options: { labelUnknownPaths?: boolean } = {}
): T {
  if (config.exposeAbsolutePaths) return value;
  const redacted = redactPathsDeep(value, pathRedactions(config, value));
  if (!options.labelUnknownPaths) return redacted;
  return mapStrings(redacted, (input) => (WHOLE_STRING_ABSOLUTE_PATH.test(input) ? "[path]" : input));
}
