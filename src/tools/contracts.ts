import type { z } from "zod";
import type { WorkspaceConfig } from "../config.js";
import type { PathGuard, WorkspaceManager } from "../guard.js";
import { redactSensitiveText, redactStructured } from "../redact.js";

export const READ_ONLY_ANNOTATIONS = { readOnlyHint: true, openWorldHint: false, destructiveHint: false };
export const LOCAL_WRITE_ANNOTATIONS = { readOnlyHint: false, openWorldHint: false, destructiveHint: true, idempotentHint: false };
export const BASH_ANNOTATIONS = { readOnlyHint: false, openWorldHint: true, destructiveHint: true, idempotentHint: false };
export const HANDOFF_WRITE_ANNOTATIONS = { readOnlyHint: false, openWorldHint: false, destructiveHint: false, idempotentHint: false };
export const WORKSPACE_ID_DESCRIPTION = "Explicit workspace ID from list_workspaces.";

export type ToolHandler = (args: any, signal?: AbortSignal) => Promise<any> | any;
export type RegisterTool = (name: string, options: Record<string, unknown>, handler: ToolHandler) => void;

export function textResult(text: string, structuredContent: Record<string, unknown> = {}, meta: Record<string, unknown> = {}): any {
  return {
    content: [{ type: "text", text: redactSensitiveText(text) }],
    structuredContent: redactStructured(structuredContent),
    _meta: meta
  };
}

export interface WorkspaceToolContext {
  config: WorkspaceConfig;
  guard: PathGuard;
  workspaces: WorkspaceManager;
}

export type WorkspaceIdSchema = z.ZodString | z.ZodOptional<z.ZodString>;

export function errorText(error: unknown): string {
  if (error instanceof Error) return redactSensitiveText(`${error.name}: ${error.message}`);
  return redactSensitiveText(String(error));
}

export function limitInt(value: unknown, fallback: number, min: number, max: number): number {
  const n = Number(value ?? fallback);
  if (!Number.isFinite(n)) return fallback;
  return Math.max(min, Math.min(max, Math.floor(n)));
}

export function parseBool(value: unknown, fallback = false): boolean {
  if (typeof value === "boolean") return value;
  if (value === undefined || value === null) return fallback;
  return ["1", "true", "yes", "y"].includes(String(value).toLowerCase());
}

export function diffBlock(diff: string): string {
  return `\n\n\`\`\`diff\n${diff}\n\`\`\``;
}

type MutationDiff = { diff: string; additions: number; deletions: number; statsIncomplete?: true; previewTruncated?: true };

export function mutationDiffStats(diff: MutationDiff): string {
  const counts = diff.statsIncomplete ? "Diff stats incomplete (comparison limit reached)." : `Diff stats: +${diff.additions} -${diff.deletions}`;
  return diff.previewTruncated ? `${counts}\nDiff preview truncated.` : counts;
}

export function mutationDiffFields(diff: MutationDiff) {
  return {
    additions: diff.additions, deletions: diff.deletions, diff: diff.diff,
    ...(diff.statsIncomplete ? { diff_stats_incomplete: true } : {}),
    ...(diff.previewTruncated ? { diff_truncated: true } : {})
  };
}

export function diffStats(diff: string): { additions: number; deletions: number; changed: boolean } {
  let additions = 0;
  let deletions = 0;
  for (const line of diff.split("\n")) {
    if (line.startsWith("+") && !line.startsWith("+++")) additions += 1;
    if (line.startsWith("-") && !line.startsWith("---")) deletions += 1;
  }
  return { additions, deletions, changed: Boolean(diff.trim()) };
}
