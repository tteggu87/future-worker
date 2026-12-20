import fs from "node:fs";
import path from "node:path";
import { z } from "zod";
import type { WorkspaceConfig } from "../config.js";
import { sha256, withFileWriteLocks } from "../fsOps.js";
import { WorkspaceError, PathGuard, type Workspace } from "../guard.js";
import type { CodexTaskChange } from "./codexTaskCandidate.js";
import type { GitPublishSettings } from "./geminiCodexTasks.js";
import { cleanGeminiJobOutput, geminiPrivatePath, readGeminiPrivateFile, validGeminiSnapshotTarget } from "./geminiJobQueue.js";
import { publishAppliedGitJob, type GitCommitIntent } from "./gitPublishEngine.js";
import { taskStateDirectory, writePrivateStateFile } from "./tasksStore.js";

const digest = z.string().regex(/^[0-9a-f]{64}$/);
const oid = z.string().regex(/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/);
const states = ["prepared", "committed", "push_pending", "pushed"] as const;
export const gitCommitMessage = z.string().trim().min(1).max(240).regex(/^[^\p{Cc}\p{Zl}\p{Zp}]+$/u,
  "Use a single-line Git commit message.");
const receiptSchema = z.strictObject({
  version: z.literal(1), workspace_id: z.string().regex(/^ws_[a-f0-9]{24}$/),
  job_id: z.string().regex(/^codex_[A-Za-z0-9_-]{43}$/), target_sha256: digest, proposal_sha256: digest,
  message: gitCommitMessage, timestamp: z.int().positive(), remote: z.string().min(1).max(64),
  branch: z.string().min(1).max(255), base_oid: oid, commit_oid: oid, status: z.enum(states),
  changes: z.array(z.strictObject({
    path: z.string().min(1).max(1024).refine(name => name !== "." && validGeminiSnapshotTarget(name)),
    expected_sha256: digest.nullable(), sha256: digest
  })).min(1).max(32)
});
type Receipt = z.infer<typeof receiptSchema>;
type AppliedJob = {
  proposal_sha256: string;
  changes: CodexTaskChange[];
};
const unavailable = () => new WorkspaceError("The private Git publication receipt is unavailable.", "git_receipt_unavailable");

function publicReceipt(receipt: Receipt) {
  const { status, remote, branch, base_oid, commit_oid } = receipt;
  return { status, remote, branch, base_oid, commit_oid, pushed: status === "pushed" };
}

export class GitPublications {
  private readonly directory: string;
  private readonly active = new Set<Promise<unknown>>();
  private readonly shutdown = new AbortController();

  constructor(private readonly config: WorkspaceConfig, queueDirectory: string) {
    this.directory = path.join(queueDirectory, "git-publications");
  }

  get running() { return this.active.size; }

  async close() {
    this.shutdown.abort();
    await Promise.allSettled(this.active);
  }

  private filename(workspace: Workspace, id: string) {
    if (!/^ws_[a-f0-9]{24}$/.test(workspace.id) || !/^codex_[A-Za-z0-9_-]{43}$/.test(id)) throw unavailable();
    return path.join(this.directory, workspace.id + "-" + id + ".json");
  }

  private read(workspace: Workspace, id: string): Receipt | undefined {
    const filename = this.filename(workspace, id);
    try {
      if (fs.realpathSync.native(this.directory) !== this.directory) throw unavailable();
      const dir = fs.lstatSync(this.directory);
      const posix = typeof process.getuid === "function";
      if (!dir.isDirectory() || (posix && (dir.uid !== process.getuid!() || (dir.mode & 0o777) !== 0o700)) ||
          geminiPrivatePath(filename, this.config.allowedRoots, unavailable) !== filename) throw unavailable();
      const receipt = receiptSchema.parse(JSON.parse(readGeminiPrivateFile(filename, 192 * 1024, unavailable, 0o600)));
      if (receipt.workspace_id !== workspace.id || receipt.job_id !== id) throw unavailable();
      return receipt;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
      throw unavailable();
    }
  }

  get(workspace: Workspace, id: string) {
    const receipt = this.read(workspace, id);
    return receipt && publicReceipt(receipt);
  }

  publish(workspace: Workspace, id: string, target: GitPublishSettings, message: string | undefined,
          push: boolean, appliedJob: () => AppliedJob, callerSignal?: AbortSignal) {
    if (push && !target.allowPush) throw new WorkspaceError("Push is disabled for this project's Git target.", "git_push_disabled");
    if (this.shutdown.signal.aborted) throw unavailable();
    const signal = callerSignal ? AbortSignal.any([callerSignal, this.shutdown.signal]) : this.shutdown.signal;
    const filename = this.filename(workspace, id);
    const operation = withFileWriteLocks([filename], async () => {
      signal.throwIfAborted();
      const targetHash = sha256(JSON.stringify([workspace.id, target.remote, target.url, target.baseBranch]));
      let receipt = this.read(workspace, id);
      if (receipt && receipt.target_sha256 !== targetHash) {
        throw new WorkspaceError("The registered Git target differs from this job's publication target.", "git_target_changed");
      }
      if (message && receipt && message !== receipt.message) {
        throw new WorkspaceError("This job already has a Git publication with a different commit message.", "git_message_conflict");
      }
      if (receipt && !push && receipt.status !== "prepared") {
        return { ...publicReceipt(receipt), duplicate: true };
      }
      const previouslyPushed = receipt?.status === "pushed";
      const job = receipt ?? appliedJob();
      const subject = message ?? receipt?.message ?? "Apply Codex task " + id;
      if (cleanGeminiJobOutput(this.config, subject, [[this.directory, "[git-state]"]]) !== subject) {
        throw new WorkspaceError("Choose a Git commit message without private paths or secret values.", "invalid_git_message");
      }
      const timestamp = receipt?.timestamp ?? Math.floor(Date.now() / 1000);
      const files = job.changes.map(({ path, sha256, expected_sha256 }) => ({ path, sha256, expected_sha256 }));
      const guard = new PathGuard(this.config);
      for (const file of files) guard.resolve(workspace, file.path, { forWrite: true });
      const mark = (intent: GitCommitIntent, status: Receipt["status"]) => {
        if (receipt && (intent.commit_oid !== receipt.commit_oid || intent.base_oid !== receipt.base_oid || intent.branch !== receipt.branch)) {
          throw new WorkspaceError("Git returned a different commit or branch than the saved publication.", "git_publication_conflict");
        }
        if (receipt && states.indexOf(status) <= states.indexOf(receipt.status)) return;
        const next = receiptSchema.parse({
          version: 1, workspace_id: workspace.id, job_id: id, target_sha256: targetHash,
          proposal_sha256: job.proposal_sha256, message: subject, timestamp, remote: target.remote,
          changes: files, base_oid: intent.base_oid, commit_oid: intent.commit_oid, branch: intent.branch, status
        });
        const bytes = Buffer.from(JSON.stringify(next));
        if (bytes.length > 192 * 1024) throw unavailable();
        try { writePrivateStateFile(filename, bytes); } catch { throw unavailable(); }
        receipt = next;
      };
      signal.throwIfAborted();
      const privateDir = taskStateDirectory(this.directory, this.config.allowedRoots);
      if (privateDir !== this.directory) throw unavailable();
      const result = await publishAppliedGitJob({
        workspace, changes: job.changes, jobId: id, target, message: subject, timestamp, push,
        privateDir, allowedRoots: this.config.allowedRoots, signal,
        previous: receipt && { base_oid: receipt.base_oid, commit_oid: receipt.commit_oid, branch: receipt.branch,
          committed: receipt.status !== "prepared", pushed: receipt.status === "pushed" },
        onPrepared: intent => mark(intent, "prepared"),
        onCommitted: intent => {
          mark(intent, "committed");
          if (push) mark(intent, "push_pending");
        }
      });
      if (result.pushed) mark({ base_oid: result.base_oid, commit_oid: result.commit_oid, branch: result.branch }, "pushed");
      if (!receipt) throw unavailable();
      return { ...publicReceipt(receipt), duplicate: previouslyPushed };
    }).catch((error: unknown) => {
      if (error instanceof WorkspaceError) throw error;
      if (signal.aborted) throw new WorkspaceError("Git publication was interrupted. Retry the same job to check its receipt.", "git_publish_interrupted");
      throw new WorkspaceError("Git publication could not verify local repository state. Check the project and retry the same job.", "git_repository_error");
    });
    this.active.add(operation);
    void operation.then(() => this.active.delete(operation), () => this.active.delete(operation));
    return operation;
  }
}
