import { StringDecoder } from "node:string_decoder";
import { z } from "zod";
import {
  BASH_JOB_DEFAULT_TIMEOUT_MS, BASH_JOB_DEFAULT_WAIT_MS, BASH_JOB_MAX_TIMEOUT_MS, BASH_JOB_WAIT_MAX_MS,
  type BashJobManager, type BashJobSnapshot
} from "../bashJobs.js";
import { GEMINI_SAFE_BASH_COMMAND_NAMES, isExpandedGeminiBash, runBash, validateBashBatch, type BashResult } from "../bashOps.js";
import { MAX_BASH_TIMEOUT_MS, type WorkspaceConfig } from "../config.js";
import { GEMINI_OPERATION_ID } from "../extensions/geminiJobQueue.js";
import { WorkspaceError, type PathGuard, type Workspace } from "../guard.js";
import { pathRedactions, redactPathsDeep, redactPathsInText, type PathRedactions } from "../pathLabels.js";
import { redactSensitiveText } from "../redact.js";
import { BASH_ANNOTATIONS, READ_ONLY_ANNOTATIONS, textResult,
  type RegisterTool, type WorkspaceToolContext } from "./contracts.js";
import { waitSignal } from "./jobWait.js";

const GEMINI_PREVIEW_BYTES = 2048;
const GEMINI_WORKSPACE_PREVIEW_BYTES = 8192;

export type BashTerminationObserver = (outcome: {
  reason: NonNullable<BashResult["terminationReason"]>;
  cleanup_unconfirmed: boolean;
  elapsed_ms: number;
}) => void;

function countTextLines(value: string | undefined): number {
  if (!value) return 0;
  return value.split(/\r?\n/).filter((line) => line.length > 0).length;
}

function diagnosticOutput(value: string, limit: number, paths: PathRedactions): string {
  const redacted = redactPathsInText(value, paths);
  const bytes = Buffer.from(redacted);
  const clipped = bytes.length > limit;
  const preview = clipped ? new StringDecoder("utf8").write(bytes.subarray(0, limit)) : redacted;
  const fenceLength = (preview.match(/`{3,}/g) ?? []).reduce((longest, run) => Math.max(longest, run.length + 1), 3);
  const fence = "`".repeat(fenceLength);
  return [
    fence + "text",
    preview.endsWith("\n") ? preview.slice(0, -1) : preview,
    fence,
    ...(clipped ? ["[Output preview truncated.]"] : [])
  ].join("\n");
}

function bashTextResult(config: WorkspaceConfig, result: Omit<Awaited<ReturnType<typeof runBash>>, "bashExecutable">): string {
  const expanded = isExpandedGeminiBash(config);
  const full = config.bashTranscript === "full";
  const stdoutLines = countTextLines(result.stdout);
  const stderrLines = countTextLines(result.stderr);
  const lines = [
    "# Bash",
    "",
    `\`${result.command}\``,
    "",
    `CWD: ${result.cwd.replace(/[\r\n]/g, " ")}`,
    `Exit: ${result.exitCode}${result.signal ? ` (${result.signal})` : ""}`,
    ...(expanded && result.terminationReason ? [`Termination: ${result.terminationReason}`] : []),
    ...(expanded && result.processCleanupUnconfirmed ? ["Process tree cleanup could not be confirmed."] : []),
    `Duration: ${result.durationMs} ms`,
    `Output: stdout ${stdoutLines} line${stdoutLines === 1 ? "" : "s"}, stderr ${stderrLines} line${stderrLines === 1 ? "" : "s"}.`
  ];
  if (!full && config.bashTranscriptExplicit) {
    lines.push("", "Compact transcript selected. A full transcript includes output lines.");
  } else {
    const paths = pathRedactions(config);
    const previewBytes = expanded ? GEMINI_WORKSPACE_PREVIEW_BYTES : GEMINI_PREVIEW_BYTES;
    const limit = full ? config.maxOutputBytes : Math.min(config.maxOutputBytes, previewBytes);
    if (result.stdout) lines.push("", "## stdout", "", diagnosticOutput(result.stdout, limit, paths));
    if (result.stderr) lines.push("", "## stderr", "", diagnosticOutput(result.stderr, limit, paths));
  }
  return lines.join("\n");
}

function expandedBashPaths(config: WorkspaceConfig, workspace?: { id: string; root: string }): PathRedactions {
  const paths = pathRedactions(config, workspace);
  if (process.platform !== "win32") return paths;
  const variants: PathRedactions = [];
  for (const [absolute, label] of paths) {
    const drivePath = /^([a-z]):[\\/](.*)$/i.exec(absolute);
    if (!drivePath) continue;
    const [, drive, tail] = drivePath;
    const slash = tail.replaceAll("\\", "/");
    variants.push([`${drive}:/${slash}`, label], [`/${drive}/${slash}`, label]);
  }
  return [...paths, ...variants].sort(([a], [b]) => b.length - a.length);
}

type BashBatchReason = NonNullable<BashResult["terminationReason"]> | "start_failed";
type BashBatchEntry = {
  index: number;
  command: string;
  status: "ok" | "failed" | "skipped";
  exit_code: number | null;
  reason?: BashBatchReason;
  elapsed_ms?: number;
  stdout?: string;
  stderr?: string;
  truncated?: boolean;
  cleanup_unconfirmed?: true;
};

async function bashBatchResult(
  config: WorkspaceConfig, guard: PathGuard, workspace: Workspace, commands: readonly string[],
  options: { cwd?: string; timeoutMs?: number; signal?: AbortSignal }, recordTermination?: BashTerminationObserver
) {
  const directory = validateBashBatch(config, guard, workspace, commands, options.cwd);
  const start = performance.now();
  const timeoutMs = options.timeoutMs ?? Math.min(30_000, config.maxBashTimeoutMs);
  const batch = { deadline: start + timeoutMs, remainingOutputBytes: config.maxOutputBytes, directory };
  const paths = expandedBashPaths(config, workspace);
  const maxPreviewBytes = config.bashTranscript === "full"
    ? config.maxOutputBytes
    : Math.min(config.maxOutputBytes, GEMINI_WORKSPACE_PREVIEW_BYTES);
  let previewBytes = maxPreviewBytes;
  const results: BashBatchEntry[] = [];
  let stopped = false;
  const preview = (value: string) => {
    const bytes = Buffer.from(redactPathsInText(value, paths));
    const clipped = new StringDecoder("utf8").write(bytes.subarray(0, previewBytes));
    const used = Buffer.byteLength(clipped);
    previewBytes -= used;
    return { value: clipped, truncated: used < bytes.length };
  };
  const pendingStopReason = (): BashBatchReason | undefined => {
    if (options.signal?.aborted) return "aborted";
    if (performance.now() >= batch.deadline) return "timeout";
    if (batch.remainingOutputBytes <= 0) return "output_limit";
    return undefined;
  };
  for (const [index, command] of commands.entries()) {
    const entry = { index, command: redactPathsInText(redactSensitiveText(command), paths) };
    const reason = stopped ? undefined : pendingStopReason();
    if (stopped || reason) {
      results.push({ ...entry, status: "skipped", exit_code: null, ...(reason && { reason }) });
      stopped = true;
      continue;
    }

    try {
      const result = await runBash(config, guard, workspace, command, { ...options, batch });
      const stdout = preview(result.stdout);
      const stderr = preview(result.stderr);
      const cleanupUnconfirmed = result.processCleanupUnconfirmed === true;
      if (result.terminationReason) recordTermination?.({ reason: result.terminationReason,
        cleanup_unconfirmed: cleanupUnconfirmed, elapsed_ms: result.durationMs });
      const succeeded = result.exitCode === 0 && !result.terminationReason;
      results.push({ ...entry, status: succeeded ? "ok" : "failed", exit_code: result.exitCode,
        ...(result.terminationReason && { reason: result.terminationReason }), elapsed_ms: result.durationMs,
        stdout: stdout.value, stderr: stderr.value, truncated: result.truncated || stdout.truncated || stderr.truncated,
        ...(cleanupUnconfirmed && { cleanup_unconfirmed: true }) });
      stopped = !succeeded;
    } catch {
      results.push({ ...entry, status: "failed", exit_code: null, reason: pendingStopReason() ?? "start_failed" });
      stopped = true;
    }
  }

  const status = stopped ? "failed" : "ok";
  const elapsedMs = Math.round(performance.now() - start);
  const lines = [`# Bash batch: ${status}`, `Duration: ${elapsedMs} ms (execution limit: ${timeoutMs} ms)`];
  const showOutput = config.bashTranscript === "full" || !config.bashTranscriptExplicit;
  for (const entry of results) {
    const exit = entry.exit_code === null ? "" : ` (exit ${entry.exit_code})`;
    lines.push("", `## ${entry.index + 1}. ${entry.status}${exit}`, entry.command);
    if (entry.reason) lines.push(`Reason: ${entry.reason}`);
    if (entry.cleanup_unconfirmed) lines.push("Process tree cleanup could not be confirmed.");
    if (showOutput) {
      if (entry.stdout) lines.push("### stdout", diagnosticOutput(entry.stdout, maxPreviewBytes, []));
      if (entry.stderr) lines.push("### stderr", diagnosticOutput(entry.stderr, maxPreviewBytes, []));
      if (entry.truncated) lines.push("[Output preview truncated.]");
    }
  }
  return textResult(lines.join("\n"), { workspace_id: workspace.id, status, elapsed_ms: elapsedMs, timeout_ms: timeoutMs, results });
}

export function bashJobResult(job: BashJobSnapshot, waitLimit = BASH_JOB_WAIT_MAX_MS) {
  const running = job.status === "running";
  const lastOutput = job.last_output_ms_ago === null ? "none yet" : `${job.last_output_ms_ago} ms ago`;
  const lines = [
    `# Bash job: ${job.status} (${job.job_id})`,
    "",
    `\`${job.command}\``,
    "",
    `CWD: ${job.cwd.replace(/[\r\n]/g, " ")}`,
    `Mode: ${job.bash_mode} · Elapsed: ${job.elapsed_ms} ms (timeout: ${job.timeout_ms} ms)`,
    `Observed: ${job.observed_bytes} bytes · Last output: ${lastOutput}`,
    ...(!running ? [`Exit: ${job.exit_code}${job.signal ? ` (${job.signal})` : ""}`] : []),
    ...(job.reason ? [`Reason: ${job.reason}`] : []),
    ...(job.cancellation_requested && running ? ["Cancellation requested: yes"] : []),
    ...(job.cleanup_unconfirmed ? ["Process tree cleanup could not be confirmed."] : []),
    ...(job.duplicate ? ["Reused the existing job for this operation ID."] : []),
    ...(running
      ? [`Next: call status(kind='job', workspace_id='${job.workspace_id}', job_id='${job.job_id}', wait_ms=${waitLimit}) or workspace_job(action='cancel', workspace_id='${job.workspace_id}', job_id='${job.job_id}').`]
      : [])
  ];
  const headingSuffix = running ? " (live preview)" : "";
  if (job.stdout) lines.push("", `## stdout${headingSuffix}`, "", diagnosticOutput(job.stdout, 64_000, []));
  if (job.stderr) lines.push("", `## stderr${headingSuffix}`, "", diagnosticOutput(job.stderr, 64_000, []));
  if (job.truncated) lines.push("", "[Output preview truncated; head and latest tail retained.]");
  return textResult(lines.join("\n"), { ...job });
}

export function registerBashTool(
  register: RegisterTool, { config, guard, workspaces }: WorkspaceToolContext,
  requestSignal?: AbortSignal, recordTermination?: BashTerminationObserver, bashJobs?: BashJobManager
): void {
  const expanded = isExpandedGeminiBash(config);
  const diagnostics = config.geminiProfile && !expanded;
  const fullBash = expanded && config.geminiBashScope === "full";
  const acceptsBatch = expanded;
  const supportsBackground = Boolean(expanded && bashJobs);
  const maxBatchCommands = 8;
  const maxBatchCommandChars = fullBash ? 16_384 : 1024;
  const syncMaxTimeoutMs = Math.min(config.maxBashTimeoutMs, MAX_BASH_TIMEOUT_MS);
  const command = z.string().min(1).max(16_384).describe("Command to run.");
  const scopedFull = Boolean(config.geminiBashFullRoots?.length);
  const bgHint = supportsBackground
    ? ` For long-running commands (>60s, up to ${BASH_JOB_MAX_TIMEOUT_MS} ms), pass background=true with command: waits up to wait_ms (default ${BASH_JOB_DEFAULT_WAIT_MS} ms) and detaches to a bash_* job_id if still running.`
    : "";
  register("bash",
    {
      title: "Bash",
      description: diagnostics
        ? `Run one of these fixed workspace diagnostics: ${GEMINI_SAFE_BASH_COMMAND_NAMES.join(", ")}. Use cwd to select a directory relative to the registered workspace. Use tree to list files.`
        : fullBash
        ? `Run host shell commands in an operator-approved writable workspace. Provide either one command (command) or 1 to ${maxBatchCommands} ordered commands (commands) sharing one cwd and execution timeout; a batch stops after the first failure.${bgHint}`
        : scopedFull
        ? `Check the Bash mode in list_workspaces. Use command for one host shell command in a full workspace, or an allowlisted check in a safe workspace. Use commands for a batch of up to ${maxBatchCommands} allowlisted checks.${bgHint}`
        : acceptsBatch
        ? `Run allowlisted checks in an operator-approved writable workspace. Provide either one command (command) or 1 to ${maxBatchCommands} commands in order (commands). A batch shares one execution timeout and stops after the first failure.${bgHint}`
        : "Run an allowlisted build, test, or visual QA command in an operator-approved writable workspace. Run each command separately.",
      inputSchema: {
        workspace_id: z.string().min(1).describe("Explicit workspace ID from list_workspaces."),
        ...(acceptsBatch ? {
          command: command.optional(),
          commands: z.array(z.string().min(1).max(maxBatchCommandChars)).min(1).max(maxBatchCommands).optional()
            .describe(fullBash
              ? "Ordered host shell commands sharing one cwd and execution timeout (stops after first failure). Use in place of command."
              : "Ordered allowlisted commands sharing one cwd and execution timeout (stops after first failure). Use in place of command.")
        } : { command }),
        cwd: z.string().optional().describe("Working directory relative to workspace root. Default: ."),
        timeout_ms: z
          .number()
          .int()
          .min(1000)
          .max(supportsBackground ? BASH_JOB_MAX_TIMEOUT_MS : syncMaxTimeoutMs)
          .optional()
          .describe(supportsBackground
            ? `Execution timeout in milliseconds. Sync default: ${Math.min(30_000, syncMaxTimeoutMs)} (max ${syncMaxTimeoutMs}). With background=true: default ${BASH_JOB_DEFAULT_TIMEOUT_MS} (max ${BASH_JOB_MAX_TIMEOUT_MS}).`
            : `Timeout in milliseconds. Default: ${Math.min(30_000, syncMaxTimeoutMs)}. Max: ${syncMaxTimeoutMs}.`),
        ...(supportsBackground ? {
          background: z.boolean().optional()
            .describe("Run a single command asynchronously (up to 10 min). Waits up to wait_ms first; if still running, returns a bash_* job_id for status(kind='job') and workspace_job(action='cancel')."),
          wait_ms: z.number().int().min(0).max(bashJobs!.waitLimit).optional()
            .describe(`With background=true, wait up to ${bashJobs!.waitLimit} ms before detaching (default ${BASH_JOB_DEFAULT_WAIT_MS} ms; 0 returns immediately).`),
          operation_id: z.string().regex(GEMINI_OPERATION_ID).optional()
            .describe("With background=true, optional idempotency ID (8-128 chars) to safely retry or recover the same background command.")
        } : {})
      },
      annotations: diagnostics ? READ_ONLY_ANNOTATIONS : BASH_ANNOTATIONS
    },
    async (args, toolSignal) => {
      const signal = waitSignal(requestSignal, toolSignal);
      const windows = process.platform === "win32";
      try {
        const workspace = workspaces.getWorkspace(args.workspace_id);
        if (supportsBackground) {
          const isBackground = args.background === true;
          if (!isBackground && (args.wait_ms !== undefined || args.operation_id !== undefined)) {
            throw new WorkspaceError("wait_ms and operation_id require background=true.");
          }
          if (isBackground) {
            if (args.commands !== undefined || !args.command) {
              throw new WorkspaceError("background=true requires a single command (cannot be used with commands).");
            }
            const submitted = await bashJobs!.submit(config, guard, workspace, {
              command: args.command,
              cwd: args.cwd,
              timeoutMs: args.timeout_ms,
              operationId: args.operation_id,
              signal
            });
            const waitMs = args.wait_ms ?? BASH_JOB_DEFAULT_WAIT_MS;
            const job = waitMs > 0 && submitted.status === "running"
              ? {
                ...await bashJobs!.wait(config, workspace, submitted.job_id, waitMs, signal),
                ...(submitted.duplicate ? { duplicate: true as const } : {})
              }
              : submitted;
            return bashJobResult(job, bashJobs!.waitLimit);
          }
        }
        if (args.timeout_ms !== undefined && args.timeout_ms > syncMaxTimeoutMs) {
          throw new WorkspaceError(
            `Synchronous bash timeout_ms must be at most ${syncMaxTimeoutMs} ms.${supportsBackground ? ` Use background=true for up to ${BASH_JOB_MAX_TIMEOUT_MS} ms.` : ""}`
          );
        }
        if (acceptsBatch) {
          if ((args.command === undefined) === (args.commands === undefined)) {
            throw new WorkspaceError("Provide exactly one of command or commands.");
          }
          if (args.commands) return await bashBatchResult(config, guard, workspace, args.commands, {
            cwd: args.cwd, timeoutMs: args.timeout_ms, signal
          }, recordTermination);
        }
        const result = await runBash(config, guard, workspace, String(args.command ?? ""), {
          cwd: args.cwd,
          timeoutMs: args.timeout_ms,
          ...(expanded && { signal })
        });
        if (expanded) {
          if (result.terminationReason) {
            recordTermination?.({ reason: result.terminationReason,
              cleanup_unconfirmed: result.processCleanupUnconfirmed === true, elapsed_ms: result.durationMs });
          }
          const { bashExecutable: _executable, ...visible } = result;
          const safe = redactPathsDeep({ workspace_id: workspace.id, root: workspace.root, ...visible },
            expandedBashPaths(config, workspace), windows);
          return textResult(bashTextResult(config, safe), { ...safe, bash_session_id: safe.bashSessionId ?? null });
        }
        const { bashExecutable: _executable, ...visible } = result;
        return textResult(bashTextResult(config, visible), {
          workspace_id: workspace.id, root: workspace.root, ...visible, bash_session_id: visible.bashSessionId ?? null
        });
      } catch (error) {
        if (!expanded || !(error instanceof Error)) throw error;
        const message = redactPathsInText(error.message, expandedBashPaths(config), windows);
        throw new WorkspaceError(message, error instanceof WorkspaceError ? error.failureKind : undefined);
      }
    }
  );
}
