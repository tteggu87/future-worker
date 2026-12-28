import { z } from "zod";
import { GEMINI_OPERATION_ID } from "../extensions/geminiJobQueue.js";
import { WorkspaceError, type Workspace, type WorkspaceManager } from "../guard.js";
import { type VisualQa } from "../visualQa/runner.js";
import { MAX_VISUAL_SHOTS, visualIdSchema, type VisualAsset, type VisualResult } from "../visualQa/types.js";
import { HANDOFF_WRITE_ANNOTATIONS, WORKSPACE_ID_DESCRIPTION, textResult, type RegisterTool } from "./contracts.js";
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
    job.visualResult && visualText(job.visualResult), isPending(job) && "Use status with kind='job', this workspace ID, and this job ID."]
    .filter(Boolean).join("\n"), { ...job });
}

export function latestVisualQaResult(backend: VisualQa, workspace: Workspace, suite?: string) {
  const result = backend.latest(workspace, suite);
  if (!result || result.drive.status !== "published") {
    return textResult("No published Visual QA run for this selection.", { workspace_id: workspace.id, status: "not_found" });
  }
  return textResult(visualText(result), {
    workspace_id: workspace.id, status: "published", driveFolderId: result.drive.folderId,
    latestFileId: result.drive.latestFileId, assets: result.assets, visualResult: result
  });
}

export function listVisualQaPresetsResult(backend: VisualQa, workspace: Workspace) {
  const presets = backend.listPresets(workspace);
  return textResult(presets.map(({ id, adapter, suite }) => `${id} (${adapter}, ${suite})`).join("\n") || "No approved Visual QA presets.",
    { workspace_id: workspace.id, presets });
}

export function registerVisualQaTools(
  register: RegisterTool,
  workspaces: WorkspaceManager,
  backend: VisualQa,
  requestSignal: AbortSignal | undefined
) {
  const workspace_id = z.string().min(1).describe(WORKSPACE_ID_DESCRIPTION);
  const selection = z.array(visualIdSchema).min(1).max(MAX_VISUAL_SHOTS).optional();

  register("visual_qa", {
    title: "Visual QA",
    description: "Run a Visual QA capture preset and publish screenshots to Google Drive (action='run' with preset; reuse operation_id to recover a submission; poll pending runs with status kind='job'). For read-only lookup, prefer status(kind='visual_qa_presets') or status(kind='visual_qa_latest'); legacy action='latest' and preset-less action='run' remain supported.",
    annotations: { ...HANDOFF_WRITE_ANNOTATIONS, destructiveHint: true, openWorldHint: true },
    inputSchema: {
      workspace_id,
      action: z.enum(["run", "latest"]).describe("Choose 'run' with preset to capture screenshots, or legacy 'latest' (prefer status kind='visual_qa_latest')."),
      preset: visualIdSchema.optional().describe("Approved preset ID for action='run' (discover with status kind='visual_qa_presets'). Omit only for legacy preset listing."),
      shots: selection.describe("Optional shot IDs (up to 32) to capture within the selected preset."),
      routes: selection.describe("Optional route IDs (up to 32) to capture within the selected preset."),
      force_build: z.boolean().optional().describe("Set true to force a fresh project build before capturing. Defaults to preset policy."),
      publish: z.boolean().optional().describe("Defaults to true. Set false for a local capture check."),
      operation_id: z.string().regex(GEMINI_OPERATION_ID).optional().describe("Optional idempotency ID (8-128 chars: letters, digits, _, ., -) to reuse or recover the same run."),
      wait_ms: clampedJobWait(backend.waitLimit, backend.waitLimit),
      suite: visualIdSchema.optional().describe("With legacy action='latest', filter by suite name.")
    }
  }, async (args, signal) => {
    if (args.action === "latest") {
      if (["preset", "shots", "routes", "force_build", "publish", "operation_id", "wait_ms"].some(key => args[key] !== undefined)) {
        throw new WorkspaceError("Run options are only valid with action='run'.");
      }
      return latestVisualQaResult(backend, workspaces.getWorkspace(args.workspace_id), args.suite);
    }
    const workspace = workspaces.getWorkspace(args.workspace_id);
    if (args.suite !== undefined) {
      throw new WorkspaceError("suite is only valid with action='latest'.");
    }
    if (!args.preset) {
      if (["shots", "routes", "force_build", "publish", "operation_id", "wait_ms"].some(key => args[key] !== undefined)) {
        throw new WorkspaceError("Select a Visual QA preset before passing run options.");
      }
      return listVisualQaPresetsResult(backend, workspace);
    }
    const { preset, shots, routes, force_build, publish, operation_id } = args;
    const submitted = backend.submit(workspace, { preset, shots, routes, force_build, publish, operation_id });
    if (!("job_id" in submitted)) return textResult(jobSubmissionText(submitted, "Visual QA", "status (kind='job')"), { ...submitted });
    const waitMs = args.wait_ms ?? backend.waitLimit;
    const job = waitMs && isPending(submitted)
      ? { ...await backend.wait(workspace, submitted.job_id, waitMs, waitSignal(requestSignal, signal)),
        ...(submitted.duplicate && { duplicate: true as const }) }
      : submitted;
    return visualJobResult(job);
  });
}
