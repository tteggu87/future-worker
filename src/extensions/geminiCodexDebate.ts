import fs from "node:fs";
import path from "node:path";
import { z } from "zod";
import type { WorkspaceConfig } from "../config.js";
import { WorkspaceError, type Workspace } from "../guard.js";
import { MAX_DEBATE_IMAGES, validateDebateImagePaths } from "./geminiDebateImages.js";
import { canonicalDebateOperatorPath, createDebateRunner, debateInputCoverageSchema, debateReasoningEffort, type DebateLineRange } from "./geminiDebateRunner.js";
import {
  GEMINI_JOB_ID, GEMINI_OPERATION_ID, GeminiJobQueue, geminiPrivatePath,
  readGeminiPrivateFile, validateGeminiSnapshotPaths, type GeminiJobErrorReporter
} from "./geminiJobQueue.js";

export const CODEX_DEBATE_TOOLS = ["codex_debate", "get_codex_debate", "cancel_codex_debate"] as const;
const MAX_SETTINGS_BYTES = 64 * 1024;
const DEFAULT_TIMEOUT_MS = 120_000;
const MAX_TIMEOUT_MS = 240_000;
const MIN_TIMEOUT_MS = 10_000;
const DEFAULT_OUTPUT_BYTES = 64 * 1024;
const MAX_OUTPUT_BYTES = 96 * 1024;
const modelName = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/);
const timeout = z.number().int().min(MIN_TIMEOUT_MS).max(MAX_TIMEOUT_MS);

const settingsSchema = z.strictObject({
  version: z.literal(1),
  binary: z.string().min(1).max(4096),
  codexHome: z.string().min(1).max(4096).optional(),
  modelCatalogFile: z.string().min(1).max(4096).optional(),
  allowedWorkspaces: z.array(z.string().min(1).max(4096)).min(1).max(64),
  defaultModel: modelName.optional(),
  allowedModels: z.array(modelName).min(1).max(16).optional(),
  defaultReasoningEffort: debateReasoningEffort.nullable().optional(),
  allowedReasoningEfforts: z.array(debateReasoningEffort).min(1).max(debateReasoningEffort.options.length).optional(),
  timeouts: z.strictObject({ defaultMs: timeout, maxMs: timeout }).optional(),
  maxOutputBytes: z.number().int().min(4096).max(MAX_OUTPUT_BYTES).optional()
});

export const codexDebateInputSchema = z.strictObject({
  workspace_id: z.string().min(1).describe("Explicit workspace ID from list_workspaces."),
  operation_id: z.string().regex(GEMINI_OPERATION_ID).describe("Unique request ID. Reuse it only when retrying the same submission."),
  round: z.union([z.literal(1), z.literal(2)]).default(1).describe("1 for initial critique or 2 for a reply to the critique."),
  topic: z.string().trim().min(1).max(512).describe("Review topic or decision."),
  gemini_position: z.string().trim().min(1).max(12_000).describe("Proposal to critique or review criteria, such as expected layout and visible UI defects to check."),
  questions: z.array(z.string().trim().min(1).max(500)).min(1).max(6).optional().describe("Specific questions to check."),
  prior_codex_summary: z.string().trim().min(1).max(8000).optional().describe("Summary of Codex's initial critique. Required for round 2."),
  snapshot_paths: z.array(z.string().min(1).max(512)).max(16).optional()
    .describe("Workspace-relative text paths or file:start-end ranges. Required unless image_paths supplies images. Use ['.'] only for small workspaces."),
  image_paths: z.array(z.string().min(1).max(512)).min(1).max(MAX_DEBATE_IMAGES).optional()
    .describe("Saved screenshots for visual QA, in review order. Use paths relative to the registered workspace root. Requires Gemini image access. Up to 6 PNG, JPEG or WebP files, 2 MiB total, 16 megapixels each."),
  include_git_diff: z.boolean().optional()
    .describe("Prioritize a bounded staged and unstaged Git diff for approved snapshot files. Default: false."),
  model: modelName.optional().describe("Optional model from the operator allowlist."),
  reasoning_effort: debateReasoningEffort.optional().describe("Optional reasoning effort from the operator allowlist."),
  timeout_ms: timeout.optional().describe("Execution budget in milliseconds.")
});
export const codexDebateJobIdSchema = z.string().regex(GEMINI_JOB_ID).describe("Private work ID returned by codex_debate.");

type Settings = z.infer<typeof settingsSchema>;
type DebateInput = z.input<typeof codexDebateInputSchema>;
type DebateRunner = ReturnType<typeof createDebateRunner>;
type DebateRequest = Omit<Parameters<DebateRunner["run"]>[0],
  "jobDir" | "workspaceDir" | "signal" | "workspace" | "verifySnapshotSource">;

const debateOutputSchema = z.strictObject({
  round: z.union([z.literal(1), z.literal(2)]),
  model: z.string().optional(),
  reasoning_effort: debateReasoningEffort.nullable(),
  response: z.string().optional(),
  elapsed_ms: z.int().nonnegative().optional(),
  input_coverage: debateInputCoverageSchema.optional()
});
type DebateOutput = z.infer<typeof debateOutputSchema>;

const unavailable = () => new WorkspaceError("The Gemini Codex debate runner is unavailable.");

function chooseValue<Value extends string>(explicit: Value | undefined, fallback: Value | undefined,
                                          allowed: readonly Value[] | undefined, label: string): Value | undefined {
  if (explicit === undefined) return fallback;
  if (allowed ? !allowed.includes(explicit) : explicit !== fallback) {
    throw new WorkspaceError(`This ${label} is not allowed for the Gemini Codex debate.`);
  }
  return explicit;
}

export function parseGeminiDebateSettings(config: Pick<WorkspaceConfig, "allowedRoots">, value: unknown): Settings {
  const settings = settingsSchema.parse(value);
  if (settings.modelCatalogFile) canonicalDebateOperatorPath(config, settings.modelCatalogFile);
  if (new Set(settings.allowedWorkspaces).size !== settings.allowedWorkspaces.length ||
      settings.allowedWorkspaces.some(root => !config.allowedRoots.includes(root) ||
        fs.realpathSync.native(root) !== root || !fs.lstatSync(root).isDirectory()) ||
      (settings.defaultModel && settings.allowedModels && !settings.allowedModels.includes(settings.defaultModel)) ||
      (settings.defaultReasoningEffort && settings.allowedReasoningEfforts &&
        !settings.allowedReasoningEfforts.includes(settings.defaultReasoningEffort)) ||
      (settings.timeouts && settings.timeouts.defaultMs > settings.timeouts.maxMs)) {
    throw new WorkspaceError("Invalid Gemini Codex debate settings.");
  }
  return settings;
}

function debateSnapshotSelection(selectors: string[]): { paths: string[]; lineRanges: DebateLineRange[] } {
  if (!selectors.some((selector) => selector.includes(":"))) {
    return { paths: validateGeminiSnapshotPaths(selectors), lineRanges: [] };
  }
  const plain = new Set<string>();
  const lineRanges: DebateLineRange[] = [];
  const invalid = () => new WorkspaceError("Use distinct snapshot paths or file:start-end with non-overlapping 1-based line ranges.");
  for (const selector of selectors) {
    const match = /^(.+):([1-9]\d{0,6})-([1-9]\d{0,6})$/.exec(selector);
    if (!match) {
      if (plain.has(selector)) throw invalid();
      plain.add(selector);
      continue;
    }
    const [, filePath, start, end] = match;
    const startLine = Number(start);
    const endLine = Number(end);
    if (filePath === "." || endLine < startLine) throw invalid();
    lineRanges.push({ path: filePath!, startLine, endLine });
  }
  lineRanges.sort((left, right) => left.path < right.path ? -1 : left.path > right.path ? 1 : left.startLine - right.startLine);
  for (let i = 0; i < lineRanges.length; i++) {
    const range = lineRanges[i]!;
    const previous = lineRanges[i - 1];
    if (plain.has(range.path) || (previous?.path === range.path && previous.endLine >= range.startLine)) throw invalid();
  }
  const paths = validateGeminiSnapshotPaths([...new Set([...plain, ...lineRanges.map(({ path }) => path)])]);
  return { paths, lineRanges };
}

export class GeminiCodexDebate {
  readonly maxTimeoutMs: number;
  private readonly settings: Settings;
  private readonly runner?: DebateRunner;
  private readonly queue: GeminiJobQueue<DebateRequest, DebateOutput>;

  constructor(config: WorkspaceConfig, options: {
    settingsPath: string;
    recordError?: GeminiJobErrorReporter;
  }) {
    const filename = geminiPrivatePath(options.settingsPath, config.allowedRoots, unavailable);
    this.settings = parseGeminiDebateSettings(config, JSON.parse(readGeminiPrivateFile(filename, MAX_SETTINGS_BYTES, unavailable, 0o600)));
    this.maxTimeoutMs = this.settings.timeouts?.maxMs ?? MAX_TIMEOUT_MS;
    try {
      this.runner = createDebateRunner(config, {
        binary: this.settings.binary,
        codexHome: this.settings.codexHome,
        modelCatalogFile: this.settings.modelCatalogFile,
        maxOutputBytes: Math.min(this.settings.maxOutputBytes ?? DEFAULT_OUTPUT_BYTES, config.maxOutputBytes)
      });
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
    try {
      this.queue = new GeminiJobQueue<DebateRequest, DebateOutput>(config, {
        name: "Gemini Codex debate",
        statePath: path.join(path.dirname(filename), "gemini-codex-debate"),
        allowedWorkspaces: this.settings.allowedWorkspaces,
        maxQueueWaitMs: 2 * this.maxTimeoutMs,
        runnerTimeoutMs: ({ timeoutMs }) => timeoutMs,
        outputSchema: debateOutputSchema.partial(),
        recordError: options.recordError,
        ready: () => this.ready(),
        validateNew: (request) => {
          if (request.imagePaths?.length && !config.imageViewer) throw new WorkspaceError("Image inputs require Gemini image access.");
        },
        selection: (_request, paths) => ({ paths: paths! }),
        run: (request, jobDir, signal, workspace, snapshot) => {
          if (!this.runner) throw unavailable();
          return this.runner.run({
            ...request, jobDir, workspaceDir: path.join(jobDir, "workspace"), signal, workspace,
            verifySnapshotSource: snapshot.verifySource
          });
        }
      });
    } catch (error) {
      this.runner?.close();
      throw error;
    }
  }

  ready(): boolean {
    return !this.queue.isClosed() && this.runner?.ready() === true;
  }

  activity(): { queued: number; running: number } {
    return this.queue.activity();
  }

  capability(workspace: Workspace): { enabled: boolean; available: boolean; reason?: "not_enabled_for_workspace" | "runner_unavailable" } {
    try {
      this.queue.assertWorkspace(workspace);
    } catch {
      return { enabled: false, available: false, reason: "not_enabled_for_workspace" };
    }
    return this.ready()
      ? { enabled: true, available: true }
      : { enabled: true, available: false, reason: "runner_unavailable" };
  }

  submit(workspace: Workspace, input: DebateInput) {
    const args = codexDebateInputSchema.parse(input);
    if (args.workspace_id !== workspace.id) throw new WorkspaceError("The debate workspace ID does not match the selected workspace.");
    if (args.round === 2 && !args.prior_codex_summary) {
      throw new WorkspaceError("prior_codex_summary is required for debate round 2.");
    }
    const { defaultModel, allowedModels, defaultReasoningEffort, allowedReasoningEfforts } = this.settings;
    const model = chooseValue(args.model, defaultModel ?? allowedModels?.[0], allowedModels, "model");
    const effort = chooseValue(args.reasoning_effort, defaultReasoningEffort ?? undefined, allowedReasoningEfforts, "reasoning effort");
    const timeoutMs = args.timeout_ms ?? this.settings.timeouts?.defaultMs ?? DEFAULT_TIMEOUT_MS;
    if (timeoutMs > this.maxTimeoutMs) throw new WorkspaceError(`Debate timeout must not exceed ${this.maxTimeoutMs} milliseconds.`);
    if (!args.snapshot_paths?.length && !args.image_paths) {
      throw new WorkspaceError("Provide snapshot_paths or image_paths for the Codex debate.");
    }
    if (args.include_git_diff && !args.snapshot_paths?.length) {
      throw new WorkspaceError("include_git_diff requires at least one snapshot path.");
    }
    if (args.image_paths) validateDebateImagePaths(args.image_paths);
    const { paths, lineRanges } = args.snapshot_paths?.length
      ? debateSnapshotSelection(args.snapshot_paths) : { paths: [], lineRanges: [] };
    const request: DebateRequest = {
      timeoutMs, model, reasoningEffort: effort, round: args.round, topic: args.topic, position: args.gemini_position,
      questions: args.questions, priorSummary: args.prior_codex_summary,
      ...(args.image_paths && { imagePaths: args.image_paths }),
      ...(lineRanges.length > 0 ? { lineRanges } : {}),
      ...(args.include_git_diff ? { includeGitDiff: true } : {})
    };
    return this.queue.submit(workspace, args.operation_id, request,
      { round: args.round, model, reasoning_effort: effort ?? null }, paths);
  }

  get(workspace: Workspace, jobId: string) {
    return this.queue.get(workspace, jobId);
  }

  wait(workspace: Workspace, jobId: string, waitMs: number, signal?: AbortSignal) {
    return this.queue.wait(workspace, jobId, waitMs, signal);
  }

  get waitLimit(): number {
    return this.queue.waitLimit;
  }

  cancel(workspace: Workspace, jobId: string) {
    return this.queue.cancel(workspace, jobId);
  }

  close(): Promise<void> {
    this.runner?.close();
    return this.queue.close();
  }
}
