import { z } from "zod";
import { codexDebateInputSchema, codexDebateJobIdSchema, type GeminiCodexDebate } from "../extensions/geminiCodexDebate.js";
import type { WorkspaceManager } from "../guard.js";
import { HANDOFF_WRITE_ANNOTATIONS, READ_ONLY_ANNOTATIONS, WORKSPACE_ID_DESCRIPTION, textResult, type RegisterTool } from "./contracts.js";
import { isPending, jobIssueText, jobProgressText, jobSubmissionText, waitMilliseconds, waitSignal } from "./jobWait.js";

function coverageText(coverage?: ReturnType<GeminiCodexDebate["get"]>["input_coverage"]): string {
  if (!coverage) return "";
  const stage = coverage.delivery === "submitted" ? "Codex input" : "Prepared input";
  const lines: string[] = [];
  if (coverage.truncated_files || coverage.omitted_files) {
    lines.push(`${stage}: ${coverage.included_files} files, ${coverage.truncated_files} truncated and ${coverage.omitted_files} omitted. Narrow snapshot_paths or split the review to include more of the affected files.`);
  }
  if (coverage.images?.length) {
    const count = coverage.images.length;
    const delivery = coverage.delivery === "submitted" ? "supplied to Codex CLI" : "staged";
    lines.push(`${count} ${count === 1 ? "image" : "images"} ${delivery} in attachment order.`);
    for (const image of coverage.images) lines.push(`${image.path} (${image.bytes} bytes, SHA-256 ${image.sha256})`);
  }
  return lines.join("\n");
}

function debateResult(job: ReturnType<GeminiCodexDebate["get"]> & { duplicate?: true }) {
  const text = [`Debate status: ${job.status}`, `Job ID: ${job.job_id}`, jobIssueText(job, job.message), jobProgressText(job),
    coverageText(job.input_coverage), job.response, job.stderr]
    .filter(Boolean).join("\n\n");
  return textResult(text, { ...job });
}

export function registerGeminiDebateTools(
  register: RegisterTool, workspaces: WorkspaceManager, debate: GeminiCodexDebate, requestSignal?: AbortSignal
): void {
  const defaultWaitMs = debate.waitLimit;
  const wait_ms = waitMilliseconds(debate.waitLimit, defaultWaitMs, defaultWaitMs);
  const handle = {
    workspace_id: z.string().min(1).describe(WORKSPACE_ID_DESCRIPTION),
    job_id: codexDebateJobIdSchema.describe("Private job ID returned by codex_debate.")
  };
  register("codex_debate", {
    title: "Ask Codex for a Second Opinion",
    description: [
      "Request an independent, read-only Codex critique of code or a proposed plan.",
      "Pass saved screenshots in image_paths to review layout, clipping, overlap, or desktop and mobile differences. For image-only review, omit snapshot_paths.",
      defaultWaitMs > 0
        ? `Waits up to ${defaultWaitMs} ms by default (set wait_ms=0 to return immediately); if still pending, poll get_codex_debate. Use at most two rounds.`
        : "Poll get_codex_debate for the review. Use at most two rounds."
    ].join(" "),
    annotations: { ...HANDOFF_WRITE_ANNOTATIONS, openWorldHint: true },
    inputSchema: { ...codexDebateInputSchema.shape, wait_ms }
  }, async (args, signal) => {
    const { wait_ms, ...input } = args;
    const workspace = workspaces.getWorkspace(input.workspace_id);
    const submitted = debate.submit(workspace, input);
    if (!("job_id" in submitted)) return textResult(jobSubmissionText(submitted, "Codex debate job", "get_codex_debate"), { ...submitted });

    const waitMs = wait_ms ?? defaultWaitMs;
    const job = waitMs && isPending(submitted)
      ? { ...await debate.wait(workspace, submitted.job_id, waitMs, waitSignal(requestSignal, signal)), ...(submitted.duplicate && { duplicate: true as const }) }
      : submitted;
    if (!isPending(job)) return debateResult(job);
    return textResult([jobSubmissionText(job, "Codex debate job", "get_codex_debate"), jobIssueText(job, job.message),
      jobProgressText(job), coverageText(job.input_coverage)]
      .filter(Boolean).join("\n"), { ...job });
  });

  register("get_codex_debate", {
    title: "Get Codex Debate Result",
    description: defaultWaitMs > 0
      ? `Read the status and final response of a submitted Codex debate job. Waits up to ${defaultWaitMs} ms by default; set wait_ms=0 to inspect immediately.`
      : "Read the status and final response of a submitted Codex debate job.",
    annotations: READ_ONLY_ANNOTATIONS,
    inputSchema: { ...handle, wait_ms }
  }, async (args, signal) => {
    const workspace = workspaces.getWorkspace(args.workspace_id);
    const waitMs = args.wait_ms ?? defaultWaitMs;
    const job = waitMs
      ? await debate.wait(workspace, args.job_id, waitMs, waitSignal(requestSignal, signal))
      : debate.get(workspace, args.job_id);
    return debateResult(job);
  });

  register("cancel_codex_debate", {
    title: "Cancel Codex Debate",
    description: "Cancel a queued or running Codex critique.",
    annotations: HANDOFF_WRITE_ANNOTATIONS,
    inputSchema: handle
  }, (args) => {
    const job = debate.cancel(workspaces.getWorkspace(args.workspace_id), args.job_id);
    return textResult([`Debate status: ${job.status}`, jobIssueText(job, job.message), jobProgressText(job), coverageText(job.input_coverage)]
      .filter(Boolean).join("\n"), { ...job });
  });
}
