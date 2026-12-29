import { z } from "zod";
import { invalidateWorkspaceAnalysis } from "../analysis/index.js";
import { BASH_JOB_ID, type BashJobManager } from "../bashJobs.js";
import { GEMINI_VM_TIMEOUTS, type GeminiJobs } from "../extensions/geminiJobs.js";
import { geminiJobStatusSchema } from "../extensions/geminiJobState.js";
import { CODEX_TASK_JOB_ID, type GeminiCodexTasks } from "../extensions/geminiCodexTasks.js";
import { VISUAL_JOB_ID, type VisualQa } from "../visualQa/runner.js";
import { bashJobResult } from "./bash.js";
import { visualJobResult } from "./visualQa.js";
import { codexTaskResult } from "./codexTasks.js";
import { applyGeminiReviewPatch, MAX_GEMINI_PATCH_PATHS } from "../extensions/geminiPatch.js";
import { sha256 } from "../fsOps.js";
import { WorkspaceError, type Workspace, type WorkspaceManager } from "../guard.js";
import type { CheckpointJournal } from "./checkpoint.js";
import {
  HANDOFF_WRITE_ANNOTATIONS, LOCAL_WRITE_ANNOTATIONS, WORKSPACE_ID_DESCRIPTION, textResult,
  type RegisterTool, type WorkspaceToolContext
} from "./contracts.js";
import { assertWriteToolAllowed } from "./files.js";
import { clampedJobWait, isPending, jobIssueText, jobProgressText, jobSubmissionText, waitMilliseconds, waitSignal } from "./jobWait.js";

type WorkspaceJob = ReturnType<GeminiJobs["get"]>;
const MAX_JOB_REVIEW_PREVIEW_BYTES = 4 * 1024;
const MAX_APPLY_REVIEW_PREVIEW_BYTES = 32 * 1024;

function reviewDiffText(review: NonNullable<WorkspaceJob["review_diff"]>, maxBytes: number): {
  text: string;
  complete: boolean;
} {
  const omitted = Object.values(review.omitted).reduce((total, count) => total + count, 0);
  const summary = `VM review diff: ${review.changes.length} file(s), ${review.status}.` +
    (omitted ? ` ${omitted} file(s) omitted from the review.` : "");
  if (!review.changes.length) return { text: summary, complete: true };

  const clipped = `\n\nReview-only preview truncated (${maxBytes / 1024} KiB limit).`;
  let preview = summary + "\nReview-only preview of changes in the isolated workspace.";
  let remaining = maxBytes - Buffer.byteLength(preview + clipped);
  for (const change of review.changes) {
    const header = `\n\nFile: ${change.path}\nBase SHA-256: ${change.before_sha256}\n\n`;
    const headerBytes = Buffer.byteLength(header);
    if (headerBytes > remaining) return { text: preview + clipped, complete: false };
    preview += header;
    remaining -= headerBytes;

    // Indentation keeps arbitrary guest lines inside the Markdown code block.
    const diff = Buffer.from(change.unified_diff.replace(/\n$/, "").replace(/^/gm, "    "));
    if (diff.length > remaining) {
      const lastLineEnd = diff.subarray(0, remaining).lastIndexOf(0x0a);
      if (lastLineEnd >= 0) preview += diff.subarray(0, lastLineEnd).toString("utf8");
      return { text: preview + clipped, complete: false };
    }
    preview += diff.toString("utf8");
    remaining -= diff.length;
  }
  return { text: preview, complete: true };
}

function jobResult(job: WorkspaceJob & { duplicate?: true }) {
  const snapshot = job.snapshot_files !== undefined && job.snapshot_excluded !== undefined
    ? `VM snapshot: ${job.snapshot_files} file(s) copied, ${job.snapshot_excluded} entries excluded (selection and snapshot policy).`
    : "";
  return textResult([`Job status: ${job.status}`, `Job ID: ${job.job_id}`,
    typeof job.exit_code === "number" && `Exit code: ${job.exit_code}`,
    job.duplicate && "Reused the existing job for this operation ID.", jobIssueText(job, job.message), jobProgressText(job), snapshot,
    job.review_diff && reviewDiffText(job.review_diff, MAX_JOB_REVIEW_PREVIEW_BYTES).text, job.stdout, job.stderr]
    .filter(Boolean).join("\n"), { ...job });
}

export function registerGeminiJobTools(
  register: RegisterTool, workspaces: WorkspaceManager, jobs: GeminiJobs, allowGuestCommand: boolean, requestSignal?: AbortSignal
): void {
  const wait_ms = waitMilliseconds(jobs.waitLimit, 15_000);
  const workspace_id = z.string().min(1).describe(WORKSPACE_ID_DESCRIPTION);
  const operation_id = z.string().min(8).max(128).describe("A unique request ID. Reuse the same ID only when retrying this submission.");
  const timeout_ms = ({ defaultMs, maxMs }: { defaultMs: number; maxMs: number }) => z.number().int().min(1000).max(maxMs).optional()
    .describe(`VM launch and execution budget in milliseconds. Defaults to ${defaultMs}.`);

  async function submission(vm: GeminiJobs,
    workspace: Workspace, submitted: ReturnType<GeminiJobs["submit"]>, waitMs?: number, signal?: AbortSignal
  ) {
    if (!("job_id" in submitted)) return textResult(jobSubmissionText(submitted, "Job", "status (kind='job')"), { ...submitted });
    const job = waitMs && isPending(submitted)
      ? { ...await vm.wait(workspace, submitted.job_id, waitMs, waitSignal(requestSignal, signal)), ...(submitted.duplicate && { duplicate: true as const }) }
      : submitted;
    if (!isPending(job)) return jobResult(job);
    return textResult([jobSubmissionText(job, "Job", "status (kind='job')"), jobIssueText(job, job.message), jobProgressText(job)]
      .filter(Boolean).join("\n"), { ...job });
  }

  register("run_validation_preset", {
    title: "Run Workspace Validation Preset",
    description: "Run a registered check in an offline copy of the workspace. Omit preset to list approved jobs. A source-check preset checks parsable source formats, UTF-8 and conflict markers; it accepts snapshot_paths to limit the files copied and checked.",
    annotations: HANDOFF_WRITE_ANNOTATIONS,
    inputSchema: {
      workspace_id,
      preset: z.string().min(1).max(64).optional(),
      operation_id: operation_id.optional(),
      timeout_ms: timeout_ms(GEMINI_VM_TIMEOUTS.preset),
      snapshot_paths: z.array(z.string().min(1).max(512)).min(1).max(16).optional()
        .describe("Only for a source-check preset: exact files or directories to check. Defaults to the whole filtered workspace."),
      wait_ms
    }
  }, (args, signal) => {
    const workspace = workspaces.getWorkspace(args.workspace_id);
    if (!args.preset) {
      const presets = jobs.listPresets(workspace);
      return textResult(presets.map(({ id, kind }) => `${id} (${kind})`).join("\n") ||
        "No approved presets for this workspace. Ask the operator to register a preset in VM execution settings. The base guest includes python3 and ruff.",
        { presets });
    }
    if (!args.operation_id) throw new WorkspaceError("Provide an operation_id to start a job.");
    const submitted = jobs.submit(workspace, { preset: args.preset, operationId: args.operation_id, timeoutMs: args.timeout_ms, snapshotPaths: args.snapshot_paths },
      { allowGuestCommand: false });
    return submission(jobs, workspace, submitted, args.wait_ms, signal);
  });

  if (allowGuestCommand) register("run_workspace_command", {
    title: "Run Isolated Workspace Command",
    description: "Run a command in an offline VM copy of the selected workspace. For a large workspace, limit the copy with snapshot_paths. Use status (kind='job') for results.",
    annotations: HANDOFF_WRITE_ANNOTATIONS,
    inputSchema: {
      workspace_id,
      command: z.string().min(1).max(8192),
      operation_id,
      timeout_ms: timeout_ms(GEMINI_VM_TIMEOUTS.command),
      snapshot_paths: z.array(z.string().min(1).max(512)).min(1).max(16).optional()
        .describe("Literal workspace-relative files or directories to stage, useful for large repositories."),
      wait_ms,
      review_diff: z.boolean().optional().describe("Include a bounded review-only diff of existing files in the offline copy.")
    }
  }, (args, signal) => {
    const workspace = workspaces.getWorkspace(args.workspace_id);
    const submitted = jobs.submit(workspace, {
      command: args.command, operationId: args.operation_id, timeoutMs: args.timeout_ms, snapshotPaths: args.snapshot_paths,
      ...(args.review_diff === true && { reviewDiff: true })
    }, { allowGuestCommand });
    return submission(jobs, workspace, submitted, args.wait_ms, signal);
  });
}

export interface WorkspaceJobBackends {
  jobs?: GeminiJobs;
  tasks?: GeminiCodexTasks;
  visualQa?: VisualQa;
  bashJobs?: BashJobManager;
  checkpointStore?: CheckpointJournal;
  requestSignal?: AbortSignal;
}

export function workspaceJobWaitLimit({ visualQa, jobs, tasks, bashJobs }: WorkspaceJobBackends): number {
  return Math.max(visualQa?.waitLimit ?? 0, jobs?.waitLimit ?? 0, tasks?.waitLimit ?? 0, bashJobs?.waitLimit ?? 0);
}

export function createWorkspaceJobReaders(
  config: WorkspaceToolContext["config"], options: WorkspaceJobBackends
) {
  const { jobs, tasks, visualQa, bashJobs, checkpointStore, requestSignal } = options;

  function list(workspace: Workspace, limit?: number, status?: z.infer<typeof geminiJobStatusSchema>) {
    const tasksAllowed = () => {
      try {
        assertWriteToolAllowed(config, "", workspace, checkpointStore);
        return true;
      } catch {
        return false;
      }
    };
    const visualQaAllowed = Boolean(visualQa && visualQa.allows(workspace));
    const codexTasksAllowed = Boolean(tasks && tasksAllowed());
    const bashJobsAllowed = Boolean(bashJobs && tasksAllowed());
    if (tasks && !visualQa && !bashJobs && !codexTasksAllowed) {
      assertWriteToolAllowed(config, "", workspace, checkpointStore);
    }
    const listedJobTypes = [
      ...(visualQaAllowed ? ["visual_qa"] : []),
      ...(codexTasksAllowed ? ["codex_task"] : []),
      ...(bashJobsAllowed ? ["bash"] : [])
    ];
    const unlistedJobTypes = jobs ? ["vm"] : [];
    if (!listedJobTypes.length) {
      const message = jobs
        ? "VM jobs are not listed; use status with kind='job' and your job_id."
        : "No listable workspace jobs for this workspace.";
      return textResult(message, {
        workspace_id: workspace.id,
        jobs: [],
        listing_supported: false,
        listed_job_types: listedJobTypes,
        unlisted_job_types: unlistedJobTypes
      });
    }
    const count = limit ?? 10;
    const recent = [
      ...(visualQaAllowed ? visualQa!.recent(workspace, count, status) : []),
      ...(codexTasksAllowed ? tasks!.recent(workspace, count, status) : []),
      ...(bashJobsAllowed ? bashJobs!.recent(config, workspace, count, status) : [])
    ]
      .sort((a, b) => b.created_at.localeCompare(a.created_at) || a.job_id.localeCompare(b.job_id))
      .slice(0, count);
    const lines = recent.map(job => `${job.created_at}  ${job.status}  ${job.job_id}`);
    const summary = lines.join("\n") || "No matching workspace jobs.";
    const vmNotice = unlistedJobTypes.length
      ? "\nNote: VM jobs are not listed; use status with kind='job' and your job_id."
      : "";
    return textResult(`${summary}${vmNotice}`, {
      workspace_id: workspace.id,
      jobs: recent,
      listing_supported: true,
      listed_job_types: listedJobTypes,
      unlisted_job_types: unlistedJobTypes
    });
  }

  async function get(workspace: Workspace, jobId: string, wait?: number, signal?: AbortSignal) {
    if (bashJobs && BASH_JOB_ID.test(jobId)) {
      const waitMs = wait ? Math.min(wait, bashJobs.waitLimit) : 0;
      return bashJobResult(waitMs
        ? await bashJobs.wait(config, workspace, jobId, waitMs, waitSignal(requestSignal, signal))
        : bashJobs.get(config, workspace, jobId), bashJobs.waitLimit);
    }
    if (visualQa && VISUAL_JOB_ID.test(jobId)) {
      if (!visualQa.allows(workspace)) throw new WorkspaceError("Visual QA is not enabled for this workspace.");
      const waitMs = wait ? Math.min(wait, visualQa.waitLimit) : 0;
      return visualJobResult(waitMs ? await visualQa.wait(workspace, jobId, waitMs, waitSignal(requestSignal, signal)) : visualQa.get(workspace, jobId));
    }
    if (tasks && CODEX_TASK_JOB_ID.test(jobId)) {
      assertWriteToolAllowed(config, "", workspace, checkpointStore);
      const waitMs = wait ? Math.min(wait, tasks.waitLimit) : 0;
      return codexTaskResult(waitMs
        ? await tasks.wait(workspace, jobId, waitMs, waitSignal(requestSignal, signal))
        : tasks.get(workspace, jobId), tasks.waitLimit);
    }
    if (!jobs) throw new WorkspaceError("The workspace job was not found or has expired.");
    const waitMs = wait ? Math.min(wait, jobs.waitLimit) : 0;
    const job = waitMs
      ? await jobs.wait(workspace, jobId, waitMs, waitSignal(requestSignal, signal))
      : jobs.get(workspace, jobId);
    return jobResult(job);
  }

  return { list, get };
}

export function registerWorkspaceJobTool(
  register: RegisterTool,
  { config, workspaces }: Pick<WorkspaceToolContext, "config" | "workspaces">,
  options: WorkspaceJobBackends
): void {
  const { jobs, tasks, visualQa, bashJobs, checkpointStore } = options;
  const readers = createWorkspaceJobReaders(config, options);
  const workspace_id = z.string().min(1).describe(WORKSPACE_ID_DESCRIPTION);
  const job_id = z.string().min(16).max(256).optional().describe("Private job ID returned by submission. Required for action='get' and action='cancel'.");
  const sharedWaitLimit = workspaceJobWaitLimit(options);

  register("workspace_job", {
    title: "Manage Workspace Jobs",
    description: "Cancel a pending or running background job (action='cancel'). For read-only job listing or status lookup, prefer status(kind='jobs') or status(kind='job'); legacy action='list' and action='get' remain supported.",
    annotations: HANDOFF_WRITE_ANNOTATIONS,
    inputSchema: {
      workspace_id,
      action: z.enum(["cancel", "list", "get"]).describe("Choose 'cancel' to stop a pending/running job, or legacy 'list'/'get' (prefer status kind='jobs'/'job')."),
      job_id,
      status: geminiJobStatusSchema.optional().describe("With action='list', return only jobs in this state."),
      limit: z.int().min(1).max(20).optional().describe("With action='list', number of recent jobs to return (1-20, default 10)."),
      wait_ms: visualQa && !jobs && !tasks && !bashJobs
        ? clampedJobWait(sharedWaitLimit)
        : waitMilliseconds(sharedWaitLimit, Math.min(sharedWaitLimit, 25_000))
    }
  }, async (args, signal) => {
    const workspace = workspaces.getWorkspace(args.workspace_id);
    if (args.action === "list") {
      if (args.job_id !== undefined || args.wait_ms !== undefined) {
        throw new WorkspaceError("job_id and wait_ms are not valid with action='list'.");
      }
      return readers.list(workspace, args.limit, args.status);
    }

    if (args.status !== undefined || args.limit !== undefined) {
      throw new WorkspaceError("status and limit are only valid with action='list'.");
    }
    if (args.action === "cancel" && args.wait_ms !== undefined) {
      throw new WorkspaceError("wait_ms is not valid with action='cancel'.");
    }
    if (!args.job_id) {
      throw new WorkspaceError(`job_id is required when action='${args.action}'.`);
    }

    if (args.action === "get") {
      return readers.get(workspace, args.job_id, args.wait_ms, signal);
    }

    if (bashJobs && BASH_JOB_ID.test(args.job_id)) {
      return bashJobResult(await bashJobs.cancel(config, workspace, args.job_id), bashJobs.waitLimit);
    }
    if (visualQa && VISUAL_JOB_ID.test(args.job_id)) {
      if (!visualQa.allows(workspace)) throw new WorkspaceError("Visual QA is not enabled for this workspace.");
      return visualJobResult(visualQa.cancel(workspace, args.job_id));
    }
    if (tasks && CODEX_TASK_JOB_ID.test(args.job_id)) {
      assertWriteToolAllowed(config, "", workspace, checkpointStore);
      return codexTaskResult(tasks.cancel(workspace, args.job_id), tasks.waitLimit);
    }
    if (!jobs) throw new WorkspaceError("The workspace job was not found or has expired.");
    const job = jobs.cancel(workspace, args.job_id);
    return textResult([`Job status: ${job.status}`, jobIssueText(job, job.message), jobProgressText(job)].filter(Boolean).join("\n"), { ...job });
  });
}

export function registerGeminiReviewApplyTool(
  register: RegisterTool, { config, guard, workspaces }: WorkspaceToolContext, jobs: GeminiJobs, checkpointStore?: CheckpointJournal
): void {
  register("apply_vm_review_diff", {
    title: "Apply VM Review Diff",
    description: "Preview a successful job's verified VM changes against the host. If the selection exceeds the full preview limit, select fewer paths. To apply, call again with dry_run=false, the same paths, and the preview_sha256 shown after the full diff. Omitted guest files are excluded.",
    annotations: LOCAL_WRITE_ANNOTATIONS,
    inputSchema: {
      workspace_id: z.string().min(1).describe(WORKSPACE_ID_DESCRIPTION),
      job_id: z.string().min(16).max(256).describe("Private job ID of a successful VM job with a complete review diff."),
      paths: z.array(z.string().min(1).max(1024)).min(1).max(MAX_GEMINI_PATCH_PATHS).optional()
        .describe("Select exact workspace-relative paths from the review. Omit to select all changes within the file limit."),
      dry_run: z.boolean().optional().describe("Defaults to true. Set false to apply the exact selection confirmed by preview_sha256."),
      preview_sha256: z.string().regex(/^[a-f0-9]{64}$/).optional()
        .describe("The SHA-256 returned by a successful dry run for this job and path selection.")
    }
  }, async (args) => {
    const workspace = workspaces.getWorkspace(args.workspace_id);
    assertWriteToolAllowed(config, "", workspace, checkpointStore);
    const job = jobs.get(workspace, args.job_id);
    const review = job.review_diff;
    if (job.status !== "succeeded" || review?.status !== "complete") {
      throw new WorkspaceError("Use a successful workspace job with a complete VM review diff.");
    }
    const available = new Map(review.changes.map(change => [change.path, change]));
    if (available.size !== review.changes.length) throw new WorkspaceError("The VM review contains duplicate paths.");
    const paths: string[] = [...(args.paths ?? available.keys())];
    if (!paths.length || paths.length > MAX_GEMINI_PATCH_PATHS || new Set(paths).size !== paths.length) {
      throw new WorkspaceError(`Select 1 to ${MAX_GEMINI_PATCH_PATHS} unique VM review paths.`);
    }
    const changes = paths.sort().map(relative => {
      const change = available.get(relative);
      if (!change) throw new WorkspaceError("Select exact paths from this VM review diff.");
      return change;
    });
    const preview = reviewDiffText({ ...review, changes }, MAX_APPLY_REVIEW_PREVIEW_BYTES);
    if (!preview.complete) {
      throw new WorkspaceError("The selected VM review diff exceeds the 32 KiB full preview limit. Select fewer paths or request a smaller guest change.");
    }
    const dryRun = args.dry_run !== false;
    const previewSha = sha256(JSON.stringify(["vm-review-apply-v1", workspace.id, job.job_id,
      changes.map(({ path, before_sha256, unified_diff }) => [path, before_sha256, unified_diff])]));
    if (!dryRun && args.preview_sha256 !== previewSha) {
      throw new WorkspaceError("Preview this VM review selection before applying and provide its current preview_sha256.");
    }
    const result = await applyGeminiReviewPatch(config, guard, workspace, { changes, dryRun }, checkpointStore);
    const applied = dryRun ? 0 : result.changedFiles;
    if (applied) invalidateWorkspaceAnalysis(workspace.id);
    const omitted = Object.entries(review.omitted).filter(([, count]) => count > 0)
      .map(([reason, count]) => `${reason} ${count}`).join(", ");
    const text = [dryRun ? "VM review apply preview" : "VM review apply complete",
      `Selected ${paths.length} file(s), applied ${applied} file(s).`,
      `Paths: ${paths.join(", ")}`,
      `Diff stats: +${result.additions} -${result.deletions}`,
      `VM review omissions: ${omitted || "none"}.`,
      result.checkpointId && `Checkpoint ID: ${result.checkpointId}`,
      dryRun && preview.text, dryRun && `Preview SHA-256: ${previewSha}`].filter(Boolean).join("\n\n");
    return textResult(text, {
      workspace_id: workspace.id, job_id: job.job_id, dry_run: dryRun, paths,
      selected_files: paths.length, applied_files: applied, additions: result.additions, deletions: result.deletions,
      omitted: review.omitted,
      ...(dryRun && { preview_sha256: previewSha }),
      ...(result.checkpointId && { checkpoint_id: result.checkpointId })
    });
  });
}
