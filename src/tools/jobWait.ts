import { z } from "zod";
import type { GeminiJobProgress } from "../extensions/geminiJobQueue.js";

export function waitMilliseconds(limit: number, recommended?: number, defaultMs = 0) {
  const immediate = "Omit or use 0 to return immediately.";
  let description = `Waiting is disabled by the operator. ${immediate}`;
  if (limit > 0) {
    const effectiveDefault = Math.min(limit, defaultMs);
    if (effectiveDefault > 0) {
      description = `Wait up to ${limit} ms for a final result (defaults to ${effectiveDefault} ms). Use 0 to return immediately.`;
    } else {
      description = recommended === undefined
        ? `${immediate} To wait during submission, set a timeout up to ${limit} ms.`
        : `Wait for a final result. Try ${Math.min(limit, recommended)} ms. ${immediate}`;
    }
  }
  return z.number().int().min(0).max(limit).optional().describe(description);
}

export function clampedJobWait(limit: number, defaultMs = 0) {
  const description = defaultMs > 0 ? `Defaults to waiting up to ${defaultMs} ms. Use 0 to return immediately.`
    : "Omit or use 0 to return immediately.";
  return z.number().int().min(0).optional().describe(`${description} Visual QA waits are capped at ${limit} ms.`);
}

export function waitSignal(request: AbortSignal | undefined, call: AbortSignal | undefined): AbortSignal | undefined {
  return request && call ? AbortSignal.any([request, call]) : request ?? call;
}

export function isPending(job: { status: string }): boolean {
  return job.status === "queued" || job.status === "running";
}

export function jobSubmissionText(job: { job_id?: string; status?: string; duplicate?: true }, label: string, pollTool: string): string {
  if (!job.job_id) return "This operation was registered by an older release. Its original job cannot be recovered. Use a new operation ID only if you intend to run it again.";
  return job.duplicate
    ? `${label} ${job.job_id} was already submitted. Status: ${job.status}. Use ${pollTool} with this ID.`
    : `${label} submitted: ${job.job_id}. Use ${pollTool} with this ID.`;
}

export function jobProgressText(job: GeminiJobProgress): string {
  return [
    job.queue_position !== undefined && `Queue position (this backend): ${job.queue_position}`,
    job.queue_elapsed_ms !== undefined && `Queue elapsed: ${job.queue_elapsed_ms} ms`,
    job.running_elapsed_ms !== undefined && `Running elapsed (including preparation): ${job.running_elapsed_ms} ms`,
    job.runner_timeout_ms !== undefined && `Runner timeout: ${job.runner_timeout_ms} ms`,
    job.cancellation_requested !== undefined && `Cancellation requested: ${job.cancellation_requested ? "yes" : "no"}`
  ].filter(Boolean).join("\n");
}

export function jobIssueText(job: { reason?: string; cleanup_failed?: boolean }, message?: string): string {
  const reason = message || (job.reason === "interrupted" ? "The server restarted before a final result was saved. This job was not automatically rerun."
    : job.reason === "state_write_failed" ? "The server could not save the final job result." : "");
  return [reason, job.cleanup_failed ? "The runner could not finish cleaning up." : ""].filter(Boolean).join(" ");
}
