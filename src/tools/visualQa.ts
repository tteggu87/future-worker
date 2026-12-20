import { z } from "zod";
import { GEMINI_OPERATION_ID } from "../extensions/geminiJobQueue.js";
import { geminiJobStatusSchema, type GeminiJobResult } from "../extensions/geminiJobState.js";
import { WorkspaceError, type Workspace, type WorkspaceManager } from "../guard.js";
import { VISUAL_JOB_ID, type VisualQa } from "../visualQa/runner.js";
import { MAX_VISUAL_SHOTS, visualIdSchema, type VisualAsset, type VisualResult } from "../visualQa/types.js";
import { HANDOFF_WRITE_ANNOTATIONS, READ_ONLY_ANNOTATIONS, WORKSPACE_ID_DESCRIPTION, textResult, type RegisterTool } from "./contracts.js";
import { clampedJobWait, isPending, jobIssueText, jobProgressText, jobSubmissionText, waitSignal } from "./jobWait.js";

const percent = new Intl.NumberFormat("en", { style: "percent", maximumFractionDigits: 1 });

function shotText(asset: VisualAsset): string {
  const { id, viewport, audit, changed, diffRatio, diffReason, driveUrl, driveFileId, diffDriveUrl } = asset;
  const status = !changed ? "unchanged" : typeof diffRatio === "number" ? `changed ${percent.format(diffRatio)}`
    : diffReason === "no_baseline" ? "new" : "changed";
  const url = driveUrl ?? (driveFileId && `https://drive.google.com/file/d/${driveFileId}/view`);
  const issues = [
    audit?.consoleErrors && "console errors",
    audit?.pageErrors && "page errors",
    audit?.overflowX && "horizontal overflow"
  ].filter(Boolean).join(", ");
  return `- ${id} (${viewport.width}×${viewport.height}) · ${status}` +
    (issues ? ` · ${issues}` : "") + (url ? ` → ${url}` : "") +
    (diffDriveUrl ? ` (Diff: ${diffDriveUrl})` : "");
}

function visualText(result: VisualResult): string {
  const { project, suite, runFolder, drive, runtimeAudit } = result;
  const changed = result.assets.filter(asset => asset.changed);
  const unchanged = result.assets.filter(asset => !asset.changed);
  return [
    `Visual QA ${project}/${suite} · ${runFolder}`,
    ...(drive.status === "published" ? [
      `Drive folder: ${drive.folderUrl}`,
      ...(drive.drivePath ? [`Drive path: ${drive.drivePath}`] : []),
      ...(drive.overviewUrl ? [`Overview (1-image summary): ${drive.overviewUrl}`] : []),
      ...(drive.retention.status === "pending" ? ["Drive retention cleanup pending."] : [])
    ] : ["Drive publication skipped."]),
    runtimeAudit.status === "unavailable" ? "Runtime audit unavailable." :
      `Runtime audit: ${runtimeAudit.consoleErrors} console errors, ${runtimeAudit.pageErrors} page errors, horizontal overflow: ${runtimeAudit.overflowXRoutes.join(", ") || "none"}.`,
    "", `Changed shots (${changed.length}):`, ...changed.map(shotText),
    "", `Unchanged shots (${unchanged.length}):`, ...unchanged.map(shotText)
  ].join("\n");
}

export function visualJobResult(job: ReturnType<VisualQa["get"]> & { duplicate?: true }) {
  return textResult([`Visual QA job ${job.job_id}: ${job.status}.`, job.stage && `Stage: ${job.stage}.`,
    job.preset && `Preset: ${job.preset} (${job.adapter}).`,
    job.duplicate && "Reused the existing job for this operation ID.", jobIssueText(job, job.message), jobProgressText(job),
    job.visualResult && visualText(job.visualResult), isPending(job) && "Use get_workspace_job with this workspace ID and job ID."]
    .filter(Boolean).join("\n"), { ...job });
}

type RecentJob = Pick<GeminiJobResult, "job_id" | "status"> & { created_at: string; jobType?: "visual_qa" };

export function registerVisualQaTools(
  register: RegisterTool,
  workspaces: WorkspaceManager,
  backend: VisualQa,
  requestSignal: AbortSignal | undefined,
  otherJobs: (workspace: Workspace, limit: number, status?: GeminiJobResult["status"]) => RecentJob[],
  options: { registerStandaloneJobPolling?: boolean } = {}
) {
  const workspace_id = z.string().min(1).describe(WORKSPACE_ID_DESCRIPTION);
  register("list_workspace_jobs", {
    title: "Find Recent Workspace Jobs",
    description: "List recent visual and Codex implementation jobs. Use get_workspace_job with an ID to retrieve the result.",
    annotations: READ_ONLY_ANNOTATIONS,
    inputSchema: { workspace_id, status: geminiJobStatusSchema.optional(), limit: z.int().min(1).max(20).optional() }
  }, args => {
    const workspace = workspaces.getWorkspace(args.workspace_id);
    const limit = args.limit ?? 10;
    const jobs = [...(backend.allows(workspace) ? backend.recent(workspace, limit, args.status) : []),
      ...otherJobs(workspace, limit, args.status)]
      .sort((a, b) => b.created_at.localeCompare(a.created_at) || a.job_id.localeCompare(b.job_id)).slice(0, limit);
    return textResult(jobs.map(job => `${job.created_at}  ${job.status}  ${job.job_id}`).join("\n") || "No matching workspace jobs.",
      { workspace_id: workspace.id, jobs });
  });
  const selection = z.array(visualIdSchema).min(1).max(MAX_VISUAL_SHOTS).optional();
  register("run_visual_qa", {
    title: "Run Visual QA",
    description: "Omit preset to list operator-approved captures. Run a named preset to publish screenshots to Google Drive and get links to the folder, overview, shot images, and available visual diffs. Reuse operation_id to recover the same submission. Use get_workspace_job if the run is still pending.",
    annotations: { ...HANDOFF_WRITE_ANNOTATIONS, destructiveHint: true, openWorldHint: true },
    inputSchema: { workspace_id, preset: visualIdSchema.optional(), shots: selection, routes: selection,
      force_build: z.boolean().optional(), publish: z.boolean().optional().describe("Defaults to true. Set false for a local capture check."),
      operation_id: z.string().regex(GEMINI_OPERATION_ID).optional(), wait_ms: clampedJobWait(backend.waitLimit, backend.waitLimit) }
  }, async (args, signal) => {
    const workspace = workspaces.getWorkspace(args.workspace_id);
    if (!args.preset) {
      if (["shots", "routes", "force_build", "publish", "operation_id", "wait_ms"].some(key => args[key] !== undefined)) {
        throw new WorkspaceError("Select a Visual QA preset before passing run options.");
      }
      const presets = backend.listPresets(workspace);
      return textResult(presets.map(({ id, adapter, suite }) => `${id} (${adapter}, ${suite})`).join("\n") || "No approved Visual QA presets.",
        { workspace_id: workspace.id, presets });
    }
    const submitted = backend.submit(workspace, args);
    if (!("job_id" in submitted)) return textResult(jobSubmissionText(submitted, "Visual QA", "get_workspace_job"), { ...submitted });
    const waitMs = args.wait_ms ?? backend.waitLimit;
    const job = waitMs && isPending(submitted)
      ? { ...await backend.wait(workspace, submitted.job_id, waitMs, waitSignal(requestSignal, signal)),
        ...(submitted.duplicate && { duplicate: true as const }) }
      : submitted;
    return visualJobResult(job);
  });
  register("get_latest_visual_qa", {
    title: "Get Latest Published Visual QA",
    description: "Read the last published Visual QA result and its Drive links from local state without recapturing. Omit suite for the most recently published suite in the workspace.",
    annotations: READ_ONLY_ANNOTATIONS,
    inputSchema: { workspace_id, suite: visualIdSchema.optional() }
  }, args => {
    const workspace = workspaces.getWorkspace(args.workspace_id);
    const result = backend.latest(workspace, args.suite);
    if (!result || result.drive.status !== "published") {
      return textResult("No published Visual QA run for this selection.", { workspace_id: workspace.id, status: "not_found" });
    }
    return textResult(visualText(result), {
      workspace_id: workspace.id, status: "published", driveFolderId: result.drive.folderId,
      latestFileId: result.drive.latestFileId, assets: result.assets, visualResult: result
    });
  });

  if (options.registerStandaloneJobPolling) {
    const job_id = z.string().min(16).max(256).describe("Private job ID returned by submission.");
    register("get_workspace_job", {
      title: "Get Workspace Job",
      description: "Read the status and available output of a submitted workspace job.",
      annotations: READ_ONLY_ANNOTATIONS,
      inputSchema: { workspace_id, job_id, wait_ms: clampedJobWait(backend.waitLimit) }
    }, async (args, signal) => {
      const workspace = workspaces.getWorkspace(args.workspace_id);
      if (!VISUAL_JOB_ID.test(args.job_id)) throw new WorkspaceError("The workspace job was not found or has expired.");
      const job = args.wait_ms
        ? await backend.wait(workspace, args.job_id, args.wait_ms, waitSignal(requestSignal, signal))
        : backend.get(workspace, args.job_id);
      return visualJobResult(job);
    });
    register("cancel_workspace_job", {
      title: "Cancel Workspace Job",
      description: "Cancel a pending or running workspace job.",
      annotations: HANDOFF_WRITE_ANNOTATIONS,
      inputSchema: { workspace_id, job_id }
    }, args => {
      const workspace = workspaces.getWorkspace(args.workspace_id);
      if (!VISUAL_JOB_ID.test(args.job_id)) throw new WorkspaceError("The workspace job was not found or has expired.");
      return visualJobResult(backend.cancel(workspace, args.job_id));
    });
  }
}
