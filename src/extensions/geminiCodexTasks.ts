import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import fsp from "node:fs/promises";
import net from "node:net";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { z } from "zod";
import { RESERVED_JOB_BRANCH_PREFIXES } from "../compat.js";
import type { WorkspaceConfig } from "../config.js";
import { WorkspaceError, isSubpath, type Workspace } from "../guard.js";
import {
  GEMINI_OPERATION_ID, GeminiJobQueue, cleanGeminiJobOutput, geminiPrivatePath, readGeminiPrivateFile,
  validateGeminiSnapshotPaths, type GeminiJobErrorReporter, type GeminiJobResult
} from "./geminiJobQueue.js";
import {
  applyCodexParentChanges, codexTaskChangeSchema, collectCodexTaskChanges, snapshotCandidateBaseline
} from "./codexTaskCandidate.js";
import type { GeminiJobs } from "./geminiJobs.js";
import { GitPublications } from "./gitPublication.js";
import { codexTaskProgress, enableCodexTaskProgress, measureCodexTaskPhase } from "./codexTaskProgress.js";

const modelName = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/);
const effort = z.enum(["low", "medium", "high", "xhigh", "max", "ultra"]);
const presetName = z.string().min(1).max(128);
const DEFAULT_MODEL = "gpt-6.2-sol";
const DEFAULT_EFFORT = "max";
const EXECUTION_LIMIT_MS = 30 * 60_000;
const MAX_REPLY_BYTES = 64 * 1024;
const digest = z.string().regex(/^[a-f0-9]{64}$/);
const sha = (text: string) => createHash("sha256").update(text, "utf8").digest("hex");
export const CODEX_TASK_JOB_ID = /^codex_[A-Za-z0-9_-]{43}$/;

function safeGitBranch(value: string): boolean {
  return /^[A-Za-z0-9][A-Za-z0-9._/-]*$/.test(value) &&
    !value.startsWith("refs/") && !RESERVED_JOB_BRANCH_PREFIXES.some((prefix) => value.startsWith(prefix)) && !value.includes("..") &&
    value.split("/").every(part => part.length > 0 && !part.startsWith(".") && !part.endsWith(".lock") && !part.endsWith("."));
}

const gitPublishSchema = z.strictObject({
  remote: z.string().max(64).regex(/^[A-Za-z0-9][A-Za-z0-9_-]*(?:\.[A-Za-z0-9_-]+)*$/),
  baseBranch: z.string().max(240).refine(safeGitBranch, "Expected a literal Git base branch."),
  url: z.string().min(1).max(2048),
  allowPush: z.boolean().default(false)
});
export type GitPublishSettings = z.infer<typeof gitPublishSchema>;

export const codexTaskSettingsSchema = z.strictObject({
  version: z.literal(1),
  workspaces: z.array(z.strictObject({
    root: z.string().min(1).max(4096),
    socket: z.string().min(1).max(4096),
    validationPreset: presetName.optional(),
    gitPublish: gitPublishSchema.optional()
  })).min(1).max(64),
  defaultModel: modelName.optional(),
  defaultReasoningEffort: effort.optional()
});

export const codexTaskInputSchema = z.strictObject({
  workspace_id: z.string().min(1),
  operation_id: z.string().regex(GEMINI_OPERATION_ID).describe("Unique submission ID. Retry identical submissions with the same ID."),
  plan: z.string().trim().min(1).max(32_768).describe("The detailed implementation plan finalized by Gemini. Preserve it on rework."),
  model: modelName.optional().describe("Override the local worker model for this task."),
  reasoning_effort: effort.optional().describe("Override the local worker reasoning effort independently of the model."),
  parent_job_id: z.string().regex(CODEX_TASK_JOB_ID).optional().describe("Previous successful implementation to revise."),
  feedback: z.string().trim().min(1).max(12_000).optional().describe("Gemini review feedback for a revision of a parent job."),
  validation_preset: presetName.optional().describe("Approved workspace VM preset. The server runs it on the sealed proposal after worker review. Pass the preset ID here; use the plan for implementation and project tests."),
  snapshot_paths: z.array(z.string().min(1).max(512)).min(1).max(16).optional()
    .describe("Limit the implementation to exact files or subtrees. Defaults to the whole filtered workspace.")
});

const workerFailure = z.enum(["worker_busy", "worker_verification_failed", "execution_aborted", "artifact_missing", "worker_failed"]);
const workerReport = z.strictObject({
  failure_kind: workerFailure.optional(),
  ok: z.boolean(), summary: z.string(), sip: z.string(), validation: z.string()
});
const candidateValidation = z.strictObject({
  status: z.enum(["passed", "failed", "not_configured"]), preset: z.string().optional(),
  exit_code: z.int().nullable().optional(), output: z.string().optional()
});
const storedChange = codexTaskChangeSchema.extend({
  content: z.union([z.string(), z.array(z.string())])
});
const publicationSchema = z.strictObject({
  status: z.enum(["pending", "applied"]), confirmation_sha256: digest,
  applied_files: z.int().nonnegative().optional(), additions: z.int().nonnegative().optional(),
  deletions: z.int().nonnegative().optional(), checkpoint_id: z.string().optional()
});
const outputSchema = z.strictObject({
  model: modelName, reasoning_effort: effort, plan_sha256: digest,
  parent_job_id: z.string().regex(CODEX_TASK_JOB_ID).optional(),
  summary: z.string().optional(), sip: z.string().optional(), validation: z.string().optional(),
  candidate_validation: candidateValidation.optional(), changes: z.array(storedChange).max(32).optional(),
  failure_kind: z.string().optional(), proposal_sha256: digest.optional(), publication: publicationSchema.optional(),
  snapshot_paths: z.array(z.string()).optional(), validation_preset: presetName.optional()
});
type Output = z.infer<typeof outputSchema> & { progress?: ReturnType<typeof codexTaskProgress> };
type Input = z.infer<typeof codexTaskInputSchema>;
type Settings = z.infer<typeof codexTaskSettingsSchema>;
type Request = Pick<Input, "plan" | "feedback" | "parent_job_id" | "validation_preset"> & {
  workspace: Workspace; model: string; reasoning_effort: z.infer<typeof effort>; paths: string[];
  workerListeningAtSubmission: boolean;
  submitted: Pick<Input, "plan" | "parent_job_id" | "feedback" | "model" | "reasoning_effort" | "validation_preset">;
};
const unavailable = () => new WorkspaceError("The local Codex task worker is unavailable. Check its project registration and start the worker locally.", "worker_offline");

export function codexTaskStateDirectory(filename: string): string {
  return path.join(path.dirname(filename), "gemini-codex-tasks");
}

function secureSocketPath(filename: string, roots: string[]): string {
  const canonical = geminiPrivatePath(filename, roots, unavailable);
  const parent = fs.lstatSync(path.dirname(canonical));
  if (filename !== canonical || !parent.isDirectory() || (typeof process.getuid === "function" && (parent.mode & 0o077) !== 0)) throw unavailable();
  return canonical;
}

export function validateGitPublishTarget(target: GitPublishSettings, roots: readonly string[]): void {
  const invalid = () => new WorkspaceError("Invalid private Git publication destination. Use a credential-free HTTPS repository URL or an operator-owned bare repository outside registered workspaces.");
  const address = target.url;
  if (address.startsWith("https://")) {
    if (/[\x00-\x20\x7f\\?#]/.test(address)) throw invalid();
    let url: URL;
    try { url = new URL(address); } catch { throw invalid(); }
    if (url.protocol !== "https:" || !url.hostname || url.username || url.password ||
        url.href !== address || !/^\/(?:[A-Za-z0-9._~-]+\/)*[A-Za-z0-9._~-]+\/?$/.test(url.pathname)) throw invalid();
    return;
  }
  if (!path.isAbsolute(address) || /[\x00-\x1f\x7f]/.test(address) ||
      roots.some(root => isSubpath(address, root) || isSubpath(root, address))) throw invalid();
  try {
    for (let parent = path.dirname(address); ; parent = path.dirname(parent)) {
      const st = fs.statSync(parent);
      if (typeof process.getuid === "function" && ((st.uid !== 0 && st.uid !== process.getuid()) ||
          ((st.mode & 0o022) && !(st.uid === 0 && (st.mode & 0o1000))))) throw invalid();
      if (parent === path.dirname(parent)) break;
    }
    for (const name of ["", "objects", "refs", "HEAD", "config"]) {
      const file = name ? path.join(address, name) : address;
      const st = fs.lstatSync(file);
      const directory = name === "" || name === "objects" || name === "refs";
      if (fs.realpathSync.native(file) !== file || (directory ? !st.isDirectory() : !st.isFile() || st.nlink !== 1) ||
          (typeof process.getuid === "function" && (st.uid !== process.getuid() || (st.mode & 0o022)))) throw invalid();
    }
    const bare = spawnSync("/usr/bin/git", ["config", "--file", path.join(address, "config"), "--no-includes",
      "--type=bool", "--get-all", "core.bare"], { cwd: "/", encoding: "utf8", timeout: 3000, maxBuffer: 4096,
      env: { PATH: "/usr/bin:/bin", LC_ALL: "C", GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null" } });
    if (bare.status !== 0 || bare.stdout.trim() !== "true") throw invalid();
  } catch { throw invalid(); }
}

export function parseCodexTaskSettings(config: Pick<WorkspaceConfig, "allowedRoots">, value: unknown): Settings {
  const settings = codexTaskSettingsSchema.parse(value);
  const roots = new Set<string>();
  const sockets = new Set<string>();
  for (const endpoint of settings.workspaces) {
    if (roots.has(endpoint.root) || sockets.has(endpoint.socket) || !config.allowedRoots.includes(endpoint.root) ||
        config.allowedRoots.some(other => other !== endpoint.root && isSubpath(other, endpoint.root)) ||
        fs.realpathSync.native(endpoint.root) !== endpoint.root || !fs.lstatSync(endpoint.root).isDirectory()) {
      throw new WorkspaceError("Codex task endpoints must use unique sockets and exact, non-nesting registered workspaces.");
    }
    secureSocketPath(endpoint.socket, config.allowedRoots);
    if (endpoint.gitPublish) validateGitPublishTarget(endpoint.gitPublish, config.allowedRoots);
    roots.add(endpoint.root);
    sockets.add(endpoint.socket);
  }
  return settings;
}

function isPrivateSocket(filename: string, roots: string[]): boolean {
  try {
    const st = fs.lstatSync(secureSocketPath(filename, roots));
    return st.isSocket() && (typeof process.getuid !== "function" || (st.uid === process.getuid() && (st.mode & 0o777) === 0o600));
  } catch { return false; }
}

async function dispatch(socketPath: string, frame: object, signal: AbortSignal): Promise<z.infer<typeof workerReport>> {
  signal.throwIfAborted();
  return new Promise((resolve, reject) => {
    const socket = net.createConnection(socketPath);
    let connected = false;
    const chunks: Buffer[] = [];
    let size = 0;
    const stop = (error: Error) => socket.destroy(error);
    const abort = () => stop(new WorkspaceError("Codex task cancellation requested.", "execution_aborted"));
    const timer = setTimeout(() => stop(new WorkspaceError("The local Codex task exceeded its execution time limit.", "execution_timed_out")), EXECUTION_LIMIT_MS);
    signal.addEventListener("abort", abort, { once: true });
    socket.once("connect", () => {
      connected = true;
      socket.write(JSON.stringify(frame) + "\n");
    });
    socket.on("data", (chunk: Buffer) => {
      size += chunk.length;
      if (size > MAX_REPLY_BYTES) { stop(new WorkspaceError("The local Codex worker report exceeded its size limit.", "artifact_missing")); return; }
      chunks.push(chunk);
      if (!chunk.includes(10)) return;
      try {
        const report = workerReport.parse(JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(Buffer.concat(chunks))));
        if (report.ok && (report.failure_kind || [report.summary, report.sip, report.validation].some(s => !s.trim()))) throw new Error();
        resolve(report);
        socket.destroy();
      } catch { stop(new WorkspaceError("The local Codex task worker returned an incomplete report.", "artifact_missing")); }
    });
    socket.on("error", err => reject(err instanceof WorkspaceError ? err : connected ? new WorkspaceError("The worker connection was interrupted.", "execution_aborted") : unavailable()));
    socket.once("close", () => {
      clearTimeout(timer);
      signal.removeEventListener("abort", abort);
      reject(new WorkspaceError("The local Codex task worker disconnected before reporting completion.", "execution_aborted"));
    });
  });
}

function taskId(id: string): string {
  if (!CODEX_TASK_JOB_ID.test(id)) throw new WorkspaceError("Invalid Codex task job ID.");
  return id.slice("codex_".length);
}

function externalJob(job: GeminiJobResult & Partial<Output> & { duplicate?: true }) {
  const changes = job.changes?.map(change => {
    const content = Array.isArray(change.content) ? change.content.join("\r\n") : change.content;
    if (sha(content) !== change.sha256) throw new WorkspaceError("The stored Codex proposal failed its content integrity check.");
    return { ...change, content };
  });
  let failure_kind = job.failure_kind;
  if (job.status === "cancelled" || job.reason === "interrupted") failure_kind = "execution_aborted";
  if (job.status === "timed_out") failure_kind = "execution_timed_out";
  return { ...job, failure_kind, changes, job_id: "codex_" + job.job_id };
}

export class GeminiCodexTasks {
  private readonly gitPublications: GitPublications;
  private readonly settings: Settings;
  private readonly endpoints = new Map<string, Settings["workspaces"][number]>();
  private readonly probes = new Map<string, Promise<boolean>>();
  private readonly queue: GeminiJobQueue<Request, Output>;
  private readonly validation?: Pick<GeminiJobs, "validateCandidate" | "listPresets">;

  constructor(private readonly config: WorkspaceConfig, options: {
    settingsPath: string; recordError?: GeminiJobErrorReporter; validation?: Pick<GeminiJobs, "validateCandidate" | "listPresets">;
  }) {
    const filename = geminiPrivatePath(options.settingsPath, config.allowedRoots, unavailable);
    this.settings = parseCodexTaskSettings(config, JSON.parse(readGeminiPrivateFile(filename, 64 * 1024, unavailable, 0o600)));
    this.validation = options.validation;
    for (const endpoint of this.settings.workspaces) {
      if (config.writeMode === "workspace" && config.geminiWritableRoots?.includes(endpoint.root)) {
        this.endpoints.set(endpoint.root, endpoint);
      }
    }
    this.queue = new GeminiJobQueue<Request, Output>(config, {
      name: "Gemini Codex task", statePath: codexTaskStateDirectory(filename),
      allowedWorkspaces: [...this.endpoints.keys()], maxQueueWaitMs: EXECUTION_LIMIT_MS,
      outputSchema: outputSchema.partial(), recordError: options.recordError,
      statusDetails: (record, directory) => ({ progress: codexTaskProgress(directory, record) }),
      ready: () => !this.queue.isClosed(),
      validateNew: req => {
        if (!req.workerListeningAtSubmission) throw unavailable();
        const endpointPreset = this.endpoints.get(req.workspace.root)?.validationPreset;
        if (req.parent_job_id) {
          const parent = this.get(req.workspace, req.parent_job_id);
          if (parent.status !== "succeeded" || !parent.changes || parent.plan_sha256 !== sha(req.plan)) {
            throw new WorkspaceError("Rework requires a completed proposal and the same Gemini plan.");
          }
          const inheritedPaths = parent.snapshot_paths ?? ["."];
          if (!req.paths.length) req.paths = inheritedPaths;
          if (JSON.stringify(req.paths) !== JSON.stringify(inheritedPaths)) {
            throw new WorkspaceError("Rework must use the parent proposal's snapshot paths.");
          }
          const inheritedPreset = parent.validation_preset ?? parent.candidate_validation?.preset;
          if (inheritedPreset && req.validation_preset && req.validation_preset !== inheritedPreset) {
            throw new WorkspaceError("Rework must retain the parent proposal's independent validation preset.");
          }
          req.validation_preset ??= inheritedPreset;
        }
        if (!req.paths.length) req.paths = ["."];
        req.validation_preset ??= endpointPreset;
        if (req.validation_preset) {
          if (!this.validation) throw new WorkspaceError("Candidate validation is unavailable for this worker.", "verification_unavailable");
          const presets = this.validation.listPresets(req.workspace);
          if (!presets.some(preset => preset.id === req.validation_preset)) {
            throw new WorkspaceError("Select a registered, available validation preset for this workspace.", "verification_unavailable");
          }
          if (endpointPreset && endpointPreset !== req.validation_preset && !presets.some(preset =>
            preset.id === endpointPreset && preset.kind === "source-check")) {
            throw new WorkspaceError("Use this workspace's configured candidate validation preset.");
          }
        }
      },
      fingerprintInput: req => ({ ...req.submitted, paths: req.paths }),
      selection: req => ({ paths: req.paths }),
      run: async (req, jobDir, signal, workspace, snapshot) => {
        try { return await this.run(req, jobDir, signal, workspace, snapshot); }
        catch (error) {
          if (signal.aborted || !(error instanceof WorkspaceError) || !error.failureKind) throw error;
          return {
            status: error.failureKind === "execution_timed_out" ? "timed_out" as const : "failed" as const,
            message: error.message, failure_kind: error.failureKind
          };
        }
      }
    });
    this.gitPublications = new GitPublications(config, this.queue.directory);
  }

  private async endpointListening(root: string): Promise<boolean> {
    const endpoint = this.endpoints.get(root);
    if (!endpoint || !isPrivateSocket(endpoint.socket, this.config.allowedRoots)) return false;
    const pending = this.probes.get(root);
    if (pending) return pending;
    const probe = new Promise<boolean>(resolve => {
      const socket = net.createConnection(endpoint.socket);
      const finish = (listening: boolean) => {
        clearTimeout(timeout);
        socket.destroy();
        resolve(listening);
      };
      const timeout = setTimeout(() => finish(false), 750);
      socket.once("connect", () => finish(true));
      socket.once("error", () => finish(false));
    }).catch(() => false).finally(() => this.probes.delete(root));
    this.probes.set(root, probe);
    return probe;
  }
  async ready(): Promise<boolean> {
    if (this.queue.isClosed()) return false;
    const listening = await Promise.all([...this.endpoints.keys()].map(root => this.endpointListening(root)));
    return listening.includes(true);
  }
  get hasGitPublish(): boolean {
    return [...this.endpoints.values()].some(endpoint => endpoint.gitPublish !== undefined);
  }
  gitPublishSettings(workspace: Workspace): GitPublishSettings | undefined {
    return this.endpoints.get(workspace.root)?.gitPublish;
  }
  async capability(workspace: Workspace) {
    const enabled = this.endpoints.has(workspace.root);
    const target = this.gitPublishSettings(workspace);
    return {
      enabled, available: enabled && !this.queue.isClosed() && await this.endpointListening(workspace.root),
      ...(enabled && { default_model: this.settings.defaultModel ?? DEFAULT_MODEL,
        default_reasoning_effort: this.settings.defaultReasoningEffort ?? DEFAULT_EFFORT,
        default_validation_preset: this.endpoints.get(workspace.root)?.validationPreset,
        git_publish: target ? { enabled: true, push_allowed: target.allowPush, remote: target.remote, base_branch: target.baseBranch }
          : { enabled: false, push_allowed: false } })
    };
  }
  activity() {
    const { queued, running } = this.queue.activity();
    return { queued, running: running + this.gitPublications.running };
  }
  get waitLimit() { return this.queue.waitLimit; }

  async submit(workspace: Workspace, input: Input) {
    const args = codexTaskInputSchema.parse(input);
    if (args.workspace_id !== workspace.id) throw new WorkspaceError("The task workspace does not match the selected workspace.");
    if (Boolean(args.parent_job_id) !== Boolean(args.feedback)) throw new WorkspaceError("Submit parent_job_id and feedback together for a revision.");
    const model = args.model ?? this.settings.defaultModel ?? DEFAULT_MODEL;
    const reasoning_effort = args.reasoning_effort ?? this.settings.defaultReasoningEffort ?? DEFAULT_EFFORT;
    const paths = args.snapshot_paths ? validateGeminiSnapshotPaths(args.snapshot_paths) : [];
    const request: Request = {
      workspace, plan: args.plan, model, reasoning_effort, paths,
      workerListeningAtSubmission: await this.endpointListening(workspace.root),
      validation_preset: args.validation_preset,
      parent_job_id: args.parent_job_id, feedback: args.feedback,
      submitted: {
        plan: args.plan, parent_job_id: args.parent_job_id, feedback: args.feedback,
        model: args.model, reasoning_effort: args.reasoning_effort, validation_preset: args.validation_preset
      }
    };
    const job = this.queue.submit(workspace, args.operation_id, request, {
      model, reasoning_effort, plan_sha256: sha(args.plan), parent_job_id: args.parent_job_id
    });
    return "job_id" in job ? externalJob(job) : job;
  }

  private gitReceipt(workspace: Workspace, id: string) {
    const receipt = this.gitPublishSettings(workspace) && this.gitPublications.get(workspace, id);
    return receipt ? { git_publication: receipt } : {};
  }
  recent(workspace: Workspace, limit: number, status?: GeminiJobResult["status"]) {
    return this.queue.recent(workspace, limit, status).map(job => ({ ...job, job_id: "codex_" + job.job_id }));
  }
  get(workspace: Workspace, id: string) {
    return { ...externalJob(this.queue.get(workspace, taskId(id))), ...this.gitReceipt(workspace, id) };
  }
  async wait(workspace: Workspace, id: string, ms: number, signal?: AbortSignal) {
    return { ...externalJob(await this.queue.wait(workspace, taskId(id), ms, signal)), ...this.gitReceipt(workspace, id) };
  }
  publishGit(workspace: Workspace, id: string, message: string | undefined, push: boolean, signal?: AbortSignal) {
    const target = this.gitPublishSettings(workspace);
    if (!target) throw new WorkspaceError("Git publication is disabled for this workspace.", "git_publish_disabled");
    if (this.queue.isClosed()) throw unavailable();
    return this.gitPublications.publish(workspace, id, target, message, push, () => {
      const job = externalJob(this.queue.get(workspace, taskId(id)));
      if (job.status !== "succeeded" || job.publication?.status !== "applied" ||
          !job.proposal_sha256 || !job.changes?.length) {
        throw new WorkspaceError("Apply the reviewed job changes before publishing them to Git.", "git_job_not_applied");
      }
      if (job.candidate_validation?.status !== "passed") {
        throw new WorkspaceError("Git publication requires independent validation to pass on the applied candidate.", "verification_failed");
      }
      return { proposal_sha256: job.proposal_sha256, changes: job.changes };
    }, signal);
  }
  cancel(workspace: Workspace, id: string) { return externalJob(this.queue.cancel(workspace, taskId(id))); }
  markPublication(workspace: Workspace, id: string, publication: z.input<typeof publicationSchema>) {
    const next = publicationSchema.parse(publication);
    this.queue.updateCompletedOutput(workspace, taskId(id), job => {
      const previous = job.publication;
      if (!job.proposal_sha256 || job.candidate_validation?.status === "failed" ||
          (next.status === "pending" ? previous !== undefined :
            previous?.status !== "pending" || next.confirmation_sha256 !== previous.confirmation_sha256)) {
        throw new WorkspaceError("The publication receipt does not match this task's current review state.");
      }
      return { publication: next };
    });
  }
  async close() {
    await this.gitPublications.close();
    await this.queue.close();
  }

  private async run(req: Request, jobDir: string, signal: AbortSignal, workspace: Workspace,
                    snapshot: {sha256: string; verifySource(): Promise<void>}) {
    const endpoint = this.endpoints.get(workspace.root);
    if (!endpoint || !isPrivateSocket(endpoint.socket, this.config.allowedRoots)) throw unavailable();
    enableCodexTaskProgress(jobDir);
    const source = path.join(jobDir, "workspace");
    const candidate = path.join(jobDir, "candidate");
    await fsp.cp(source, candidate, { recursive: true, force: false, errorOnExist: true });
    const baseline = await snapshotCandidateBaseline(candidate, this.config, signal);
    if (req.parent_job_id) {
      const parent = this.get(workspace, req.parent_job_id);
      if (parent.status !== "succeeded" || !parent.changes || parent.plan_sha256 !== sha(req.plan)) {
        throw new WorkspaceError("Rework requires a completed proposal and the same Gemini plan.");
      }
      if (parent.snapshot_sha256 !== snapshot.sha256) throw new WorkspaceError("The workspace or selected paths changed since the parent proposal. Start a new implementation.", "apply_conflict");
      await applyCodexParentChanges(candidate, parent.changes, baseline, signal);
    }
    await snapshot.verifySource();
    const frame = {
      version: 1, workspace_id: workspace.id, root: workspace.root, candidate, plan: req.plan,
      model: req.model, reasoning_effort: req.reasoning_effort, ...(req.feedback && { feedback: req.feedback })
    };
    let report = await dispatch(endpoint.socket, frame, signal);
    for (const wait of [100, 250, 500, 1000, 2000]) {
      if (report.ok || report.failure_kind !== "worker_busy") break;
      await delay(wait, undefined, { signal });
      report = await dispatch(endpoint.socket, frame, signal);
    }
    signal.throwIfAborted();
    const { summary, sip, validation } = report;
    if (!report.ok) return { status: "failed" as const, summary, sip, validation,
      message: summary || "The local Codex task failed.", failure_kind: report.failure_kind ?? "worker_failed" };
    const changes = await collectCodexTaskChanges(candidate, this.config, workspace, baseline, req.paths, signal);
    if (!changes.length) throw new WorkspaceError("The worker reported completion without a reviewable change.", "artifact_missing");
    let verification: z.infer<typeof candidateValidation> = { status: "not_configured" };
    if (req.validation_preset) {
      if (!this.validation) throw new WorkspaceError("Candidate validation is unavailable.", "verification_unavailable");
      const required = endpoint.validationPreset;
      const checks = required && required !== req.validation_preset ? [required, req.validation_preset] : [req.validation_preset];
      const reports: string[] = [];
      for (const preset of checks) {
        const sealed = await fsp.mkdtemp(path.join(jobDir, "verify-"));
        const sealedWorkspace = path.join(sealed, "workspace");
        await fsp.cp(source, sealedWorkspace, { recursive: true, force: false, errorOnExist: true });
        await applyCodexParentChanges(sealedWorkspace, changes, baseline, signal);
        verification = await measureCodexTaskPhase(jobDir, "vm_validation", () =>
          this.validation!.validateCandidate(workspace, preset, sealed, signal, changes.map(change => change.path)));
        reports.push(`${preset}: ${verification.status}\n${verification.output ?? ""}`);
        if (verification.status !== "passed") break;
      }
      if (checks.length > 1) {
        if (reports.length === 1) reports.push(`${checks[1]}: not run because the required source check failed.`);
        verification = { ...verification, output: reports.join("\n\n") };
      }
    }
    signal.throwIfAborted();
    const clean = (value: string) => cleanGeminiJobOutput(this.config, value, [
      [jobDir, "[job]"], [this.queue.directory, "[job-state]"]
    ]);
    const receipt = {
      summary: clean(summary), sip: clean(sip), validation: clean(validation),
      candidate_validation: { ...verification, ...(verification.output !== undefined && { output: clean(verification.output) }) }
    };
    const proposal_sha256 = sha(JSON.stringify([
      "codex-task-proposal-v1", workspace.id, path.basename(jobDir), snapshot.sha256,
      sha(req.plan), req.model, req.reasoning_effort, req.parent_job_id, req.feedback && sha(req.feedback),
      changes.map(change => [change.path, change.expected_sha256, change.sha256]), receipt
    ]));
    const storedChanges = changes.map(change => ({
      ...change, content: change.content.includes("\r\n") ? change.content.split("\r\n") : change.content
    }));
    return { status: "succeeded" as const, ...receipt, proposal_sha256, changes: storedChanges,
      snapshot_paths: req.paths, validation_preset: req.validation_preset,
      ...(verification.status === "failed" && { failure_kind: "verification_failed" }) };
  }
}
