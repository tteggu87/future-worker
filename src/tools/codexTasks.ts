import { randomBytes } from "node:crypto";
import { z } from "zod";
import { invalidateWorkspaceAnalysis } from "../analysis/index.js";
import { CODEX_TASK_JOB_ID, codexTaskInputSchema, type GeminiCodexTasks } from "../extensions/geminiCodexTasks.js";
import { GEMINI_DEFAULT_WAIT_MS } from "../extensions/geminiJobQueue.js";
import { geminiJobStatusSchema } from "../extensions/geminiJobState.js";
import { applyGeminiCandidateChanges } from "../extensions/geminiPatch.js";
import { gitCommitMessage } from "../extensions/gitPublication.js";
import { sha256 } from "../fsOps.js";
import { WorkspaceError } from "../guard.js";
import type { CheckpointJournal } from "./checkpoint.js";
import {
  HANDOFF_WRITE_ANNOTATIONS, LOCAL_WRITE_ANNOTATIONS, READ_ONLY_ANNOTATIONS, WORKSPACE_ID_DESCRIPTION, textResult,
  type RegisterTool, type WorkspaceToolContext
} from "./contracts.js";
import { assertWriteToolAllowed } from "./files.js";
import { isPending, jobIssueText, jobSubmissionText, waitMilliseconds, waitSignal } from "./jobWait.js";

type Task = ReturnType<GeminiCodexTasks["get"]> & { duplicate?: true };
type PreviewReceipt = { token: string; expires: number };
// Requests are stateless HTTP connections. Scope confirmations to the live backend and candidate.
const previews = new WeakMap<GeminiCodexTasks, Map<string, PreviewReceipt>>();
const pendingPublication = "Publication started without a final receipt. Check this job again. If it remains pending after restart, inspect the files and checkpoint journal locally before starting another task.";

function duration(milliseconds: number): string {
  if (milliseconds < 1000) return milliseconds + " ms";
  const seconds = Math.floor(milliseconds / 1000);
  return seconds < 60 ? seconds + "s" : Math.floor(seconds / 60) + "m " + seconds % 60 + "s";
}

export function codexTaskResult(job: Task, waitLimit: number) {
  const waitMs = Math.min(waitLimit, GEMINI_DEFAULT_WAIT_MS);
  const nextPoll = isPending(job) ? {
    tool: "get_workspace_job",
    arguments: { workspace_id: job.workspace_id, job_id: job.job_id, wait_ms: waitMs },
    ...(waitMs === 0 && { delay_ms: GEMINI_DEFAULT_WAIT_MS })
  } : undefined;
  const { changes, publication, ...status } = job;
  const git = job.git_publication;
  const { confirmation_sha256: _confirmation, ...publicReceipt } = publication ?? {};
  const files = changes?.map(({ path, expected_sha256 }) => ({ path, action: expected_sha256 === null ? "create" : "update" }));
  const validation = job.candidate_validation;
  const report = [
    `Codex task: ${job.status}. Job ID: ${job.job_id}`,
    job.progress && `Total elapsed: ${duration(job.progress.elapsed_ms)}.`,
    ...(job.progress?.stages.map(stage => {
      const label = stage.phase.replaceAll("_", " ");
      if (stage.ended_at_ms !== undefined) return `Finished ${label} in ${duration(stage.elapsed_ms!)}.`;
      return job.progress?.phase === stage.phase && stage.elapsed_ms !== undefined
        ? `In progress: ${label} for ${duration(stage.elapsed_ms)}.`
        : `End time unavailable for ${label}.`;
    }) ?? []),
    job.model && `Model: ${job.model}; reasoning effort: ${job.reasoning_effort}`,
    job.plan_sha256 && `Gemini plan SHA-256: ${job.plan_sha256}`,
    job.proposal_sha256 && `Candidate SHA-256: ${job.proposal_sha256}`,
    job.duplicate && "Reused the existing task for this operation ID.",
    job.failure_kind && `Failure: ${job.failure_kind}`,
    jobIssueText(job, job.message),
    job.summary,
    job.sip && `sip review: ${job.sip}`,
    job.validation && `Worker validation report: ${job.validation}`,
    validation && `Independent candidate validation: ${validation.status}${validation.preset ? " (" + validation.preset + ")" : ""}`,
    validation?.output,
    files && `Candidate changes: ${files.length ? files.map(file => file.action + " " + file.path).join(", ") : "none"}.`,
    nextPoll && `Continue with ${nextPoll.tool} using workspace_id=${job.workspace_id} and job_id=${job.job_id}, including after reconnecting. ` +
      (waitMs ? `Pass wait_ms=${waitMs} to wait up to ${waitMs} ms for completion.` : `Wait ${nextPoll.delay_ms} ms before requesting status again.`),
    publication?.status === "applied" && `Publication: applied ${publication.applied_files} file(s).`,
    publication?.status === "applied" && publication.checkpoint_id && `Checkpoint ID: ${publication.checkpoint_id}`,
    publication?.status === "pending" && pendingPublication,
    git && `Git publication: ${git.status}, commit ${git.commit_oid}, branch ${git.branch}, remote ${git.remote}.`,
    !publication && job.status === "succeeded" && files?.length && "The worker edited a copy. Preview apply_job_changes for Gemini's final review or revise with run_codex_task, parent_job_id and feedback."
  ];
  return textResult(report.filter(Boolean).join("\n"), { ...status, ...(nextPoll && { next_poll: nextPoll }), ...(files && { files }), ...(publication && { publication: publicReceipt }) });
}

export function registerCodexTaskTools(
  register: RegisterTool, { config, guard, workspaces }: WorkspaceToolContext, tasks: GeminiCodexTasks,
  checkpointStore?: CheckpointJournal, requestSignal?: AbortSignal, listJobs = true
): void {
  const wait_ms = waitMilliseconds(tasks.waitLimit);
  if (tasks.hasGitPublish) register("git_publish", {
    title: "Commit or Push a Reviewed Codex Job",
    description: "Commit this independently validated and applied job on its dedicated branch. Push only when requested. A later push reuses the same commit; omit message to reuse the original. The project operator sets the destination.",
    annotations: { ...LOCAL_WRITE_ANNOTATIONS, openWorldHint: true, idempotentHint: true },
    inputSchema: {
      workspace_id: z.string().min(1).describe(WORKSPACE_ID_DESCRIPTION),
      job_id: z.string().regex(CODEX_TASK_JOB_ID),
      message: gitCommitMessage.optional().describe("Optional single-line commit message. A published job retains its original message."),
      push: z.boolean().optional().describe("Defaults to false. Set true when the user asks to push this job's commit.")
    }
  }, async (args, signal) => {
    const workspace = workspaces.getWorkspace(args.workspace_id);
    assertWriteToolAllowed(config, "", workspace, checkpointStore);
    const receipt = await tasks.publishGit(workspace, args.job_id, args.message, args.push === true, waitSignal(requestSignal, signal));
    const text = [`Git publication: ${receipt.status}`, `Job ID: ${args.job_id}`, `Commit: ${receipt.commit_oid}`,
      `Base: ${receipt.base_oid}`, `Branch: ${receipt.branch}`, `Remote: ${receipt.remote}`,
      receipt.duplicate && "Returned the saved Git receipt for this operation.",
      receipt.status === "push_pending" && "The previous push result is unconfirmed. Retry with push=true to verify the remote."
    ].filter(Boolean).join("\n");
    return textResult(text, { workspace_id: workspace.id, job_id: args.job_id, ...receipt });
  });
  if (listJobs) register("list_workspace_jobs", {
    title: "Find Recent Codex Jobs",
    description: "Recover a coding job ID in a new conversation. List retained implementation jobs for this workspace, newest submission first, then open the selected ID with get_workspace_job.",
    annotations: READ_ONLY_ANNOTATIONS,
    inputSchema: {
      workspace_id: z.string().min(1).describe(WORKSPACE_ID_DESCRIPTION),
      status: geminiJobStatusSchema.optional().describe("Return only jobs in this state."),
      limit: z.int().min(1).max(20).optional().describe("Number of recent jobs to return, up to 20. Defaults to 10.")
    }
  }, async (args) => {
    const workspace = workspaces.getWorkspace(args.workspace_id);
    assertWriteToolAllowed(config, "", workspace, checkpointStore);
    const jobs = tasks.recent(workspace, args.limit ?? 10, args.status);
    const text = jobs.length ? [
      `Recent Codex jobs in workspace ${workspace.id}, newest first:`,
      ...jobs.map(job => `${job.created_at}  ${job.status}  ${job.job_id}`),
      "Use get_workspace_job with this workspace_id and the matching job_id to continue."
    ].join("\n") : `No matching retained Codex jobs in workspace ${workspace.id}.`;
    return textResult(text, { workspace_id: workspace.id, jobs });
  });
  register("run_codex_task", {
    title: "Delegate Implementation to Codex",
    description: "Submit Gemini's final implementation plan to a local Codex worker. Omit wait_ms to receive the job ID immediately, then use get_workspace_job for progress, changes, sip findings and validation. If the submission response is lost, retry the identical task with the same operation_id. Override model and reasoning_effort independently. For revisions send the original plan, parent_job_id and Gemini's feedback.",
    annotations: { ...HANDOFF_WRITE_ANNOTATIONS, openWorldHint: true },
    inputSchema: { ...codexTaskInputSchema.shape, wait_ms }
  }, async (args, signal) => {
    const { wait_ms: waitMs, ...input } = args;
    const workspace = workspaces.getWorkspace(input.workspace_id);
    assertWriteToolAllowed(config, "", workspace, checkpointStore);
    const submitted = await tasks.submit(workspace, input);
    if (!("job_id" in submitted)) {
      return textResult(jobSubmissionText(submitted, "Codex task", "get_workspace_job"), { ...submitted });
    }
    const job = waitMs && isPending(submitted)
      ? { ...await tasks.wait(workspace, submitted.job_id, waitMs, waitSignal(requestSignal, signal)), ...(submitted.duplicate && { duplicate: true as const }) }
      : submitted;
    return codexTaskResult(job, tasks.waitLimit);
  });

  register("apply_job_changes", {
    title: "Review and Apply Codex Task Changes",
    description: "Show the complete candidate diff for Gemini's final review. After reviewing it, call with dry_run=false and the preview_sha256. Conflicts with current files prevent publication.",
    annotations: LOCAL_WRITE_ANNOTATIONS,
    inputSchema: {
      workspace_id: z.string().min(1).describe(WORKSPACE_ID_DESCRIPTION),
      job_id: z.string().regex(CODEX_TASK_JOB_ID).describe("ID of the completed implementation job."),
      dry_run: z.boolean().optional().describe("Defaults to true. Set false to publish exactly this reviewed version."),
      preview_sha256: z.string().regex(/^[a-f0-9]{64}$/).optional().describe("Single-use confirmation from a successful full preview.")
    }
  }, async (args) => {
    const workspace = workspaces.getWorkspace(args.workspace_id);
    assertWriteToolAllowed(config, "", workspace, checkpointStore);
    const job = tasks.get(workspace, args.job_id);
    if (job.status !== "succeeded" || !job.proposal_sha256 || !job.candidate_validation || !job.changes?.length) {
      throw new WorkspaceError("Review a completed Codex task with a nonempty change set.", "artifact_missing");
    }
    const dryRun = args.dry_run !== false;
    if (job.publication?.status === "pending") throw new WorkspaceError(pendingPublication, "publication_pending");
    if (job.publication?.status === "applied") {
      if (dryRun) return codexTaskResult(job, tasks.waitLimit);
      if (!args.preview_sha256 || sha256(args.preview_sha256) !== job.publication.confirmation_sha256) {
        throw new WorkspaceError("This proposal has already been applied. Use get_workspace_job to read its receipt.", "invalid_confirmation");
      }
      const { confirmation_sha256: _confirmation, ...receipt } = job.publication;
      return textResult([`Codex task already applied: ${receipt.applied_files} file(s). Job ID: ${job.job_id}`,
        receipt.checkpoint_id && `Checkpoint ID: ${receipt.checkpoint_id}`].filter(Boolean).join("\n"), {
        workspace_id: workspace.id, job_id: job.job_id, dry_run: false, duplicate: true,
        paths: job.changes.map(file => file.path), ...receipt
      });
    }
    const blocked = job.candidate_validation.status === "failed";
    if (!dryRun && blocked) throw new WorkspaceError("Independent candidate validation failed. Request a revision before applying.", "verification_failed");
    const fingerprint = sha256(JSON.stringify([workspace.id, job.job_id, job.proposal_sha256]));
    let issued = previews.get(tasks);
    if (!issued) previews.set(tasks, issued = new Map());
    if (!dryRun) {
      const receipt = issued.get(fingerprint);
      if (!receipt || receipt.expires <= Date.now() || args.preview_sha256 !== receipt.token) {
        throw new WorkspaceError("Preview the full candidate and provide its current preview_sha256.", "invalid_confirmation");
      }
      issued.delete(fingerprint);
    }
    const confirmation = dryRun ? undefined : sha256(args.preview_sha256);
    let started = false;
    let result: Awaited<ReturnType<typeof applyGeminiCandidateChanges>>;
    try {
      result = await applyGeminiCandidateChanges(config, guard, workspace, job.changes, dryRun, checkpointStore, () => {
        if (!confirmation) throw new WorkspaceError("Missing publication confirmation.", "invalid_confirmation");
        tasks.markPublication(workspace, job.job_id, { status: "pending", confirmation_sha256: confirmation });
        started = true;
      });
      if (confirmation) {
        invalidateWorkspaceAnalysis(workspace.id);
        tasks.markPublication(workspace, job.job_id, {
          status: "applied", confirmation_sha256: confirmation, applied_files: result.changedFiles,
          additions: result.additions, deletions: result.deletions, checkpoint_id: result.checkpointId
        });
      }
    } catch (error) {
      if (started) throw new WorkspaceError(pendingPublication, "publication_pending");
      throw error;
    }
    let token: string | undefined;
    if (dryRun && !blocked) {
      for (const [key, receipt] of issued) if (receipt.expires <= Date.now()) issued.delete(key);
      if (issued.size >= 128) issued.delete(issued.keys().next().value!);
      token = sha256(fingerprint + randomBytes(32).toString("hex"));
      issued.set(fingerprint, { token, expires: Date.now() + 10 * 60_000 });
    }
    const applied = dryRun ? 0 : result.changedFiles;
    const text = [dryRun ? "Codex task change preview" : "Codex task changes applied",
      `Job ID: ${job.job_id}`, `Applied files: ${applied}. Paths: ${result.paths.join(", ")}`,
      `Candidate validation: ${job.candidate_validation?.status ?? "not_configured"}`,
      dryRun && result.diff, blocked && "Validation failed. Submit a revision with parent_job_id and feedback.",
      token && `Preview SHA-256: ${token}`, result.checkpointId && `Checkpoint ID: ${result.checkpointId}`].filter(Boolean).join("\n\n");
    return textResult(text, { workspace_id: workspace.id, job_id: job.job_id, dry_run: dryRun, paths: result.paths,
      applied_files: applied, additions: result.additions, deletions: result.deletions,
      ...(dryRun && { diff: result.diff }), ...(token && { preview_sha256: token }),
      ...(result.checkpointId && { checkpoint_id: result.checkpointId }) });
  });
}
