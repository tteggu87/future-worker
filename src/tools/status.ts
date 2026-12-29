import { z } from "zod";
import { geminiJobStatusSchema } from "../extensions/geminiJobState.js";
import { WorkspaceError } from "../guard.js";
import { visualIdSchema } from "../visualQa/types.js";
import { listCheckpointsResult } from "./checkpoint.js";
import { READ_ONLY_ANNOTATIONS, WORKSPACE_ID_DESCRIPTION, type RegisterTool, type WorkspaceToolContext } from "./contracts.js";
import { createWorkspaceJobReaders, workspaceJobWaitLimit, type WorkspaceJobBackends } from "./geminiJobs.js";
import { waitMilliseconds } from "./jobWait.js";
import { latestVisualQaResult, listVisualQaPresetsResult } from "./visualQa.js";

const kindParameters = {
  checkpoints: ["limit"],
  visual_qa_latest: ["suite"],
  visual_qa_presets: [],
  jobs: ["limit", "status"],
  job: ["job_id", "wait_ms"]
} as const;
type StatusKind = keyof typeof kindParameters;
const statusParameters = ["limit", "suite", "job_id", "status", "wait_ms"] as const;

export function registerStatusTool(
  register: RegisterTool,
  { config, workspaces }: Pick<WorkspaceToolContext, "config" | "workspaces">,
  options: WorkspaceJobBackends
): void {
  const { checkpointStore, visualQa, jobs, tasks, bashJobs } = options;
  const kinds: StatusKind[] = [];
  if (checkpointStore) kinds.push("checkpoints");
  if (visualQa) kinds.push("visual_qa_latest", "visual_qa_presets");
  if (visualQa || jobs || tasks || bashJobs) kinds.push("jobs", "job");
  if (!kinds.length) return;

  const checkpointOnly = kinds.length === 1 && kinds[0] === "checkpoints";
  const workspace_id = checkpointOnly && config.geminiProfile && workspaces.requiresWorkspaceId()
    ? z.string().min(1)
    : z.string().optional();
  const readers = createWorkspaceJobReaders(config, options);
  const debateBoundary = config.geminiCodexDebate ? " For codex_debate jobs, use get_codex_debate." : "";
  const statusWaitLimit = workspaceJobWaitLimit(options);
  const recommendedWaitMs = bashJobs ? statusWaitLimit : 15_000;

  register("status", {
    title: "Workspace Status",
    description: `Read available workspace checkpoints, published Visual QA runs, approved Visual QA presets, or background job status without modifying files or submitting jobs.${debateBoundary}`,
    annotations: READ_ONLY_ANNOTATIONS,
    inputSchema: {
      kind: z.enum(kinds).describe("Choose which workspace status to read."),
      workspace_id: workspace_id.describe(`${WORKSPACE_ID_DESCRIPTION} Required for jobs and Visual QA; for checkpoints, may be omitted when the connection permits it.`),
      limit: z.int().min(1).max(checkpointStore ? 30 : 20).optional()
        .describe("With kind='checkpoints', return up to 30 checkpoints; with kind='jobs', return up to 20 jobs."),
      suite: visualIdSchema.optional().describe("With kind='visual_qa_latest', filter by suite name."),
      job_id: z.string().min(16).max(256).optional().describe(
        config.geminiCodexDebate
          ? "Required with kind='job' (for codex_debate jobs, use get_codex_debate)."
          : "Required with kind='job'."
      ),
      status: geminiJobStatusSchema.optional().describe("With kind='jobs', return only jobs in this state."),
      wait_ms: waitMilliseconds(statusWaitLimit, recommendedWaitMs)
    }
  }, async (args, signal) => {
    const kind: StatusKind = args.kind;
    const allowed: readonly string[] = kindParameters[kind];
    for (const parameter of statusParameters) {
      if (args[parameter] !== undefined && !allowed.includes(parameter)) {
        throw new WorkspaceError(`${parameter} is not valid with kind='${kind}'.`);
      }
    }

    if (kind === "checkpoints") {
      return listCheckpointsResult(config, workspaces, checkpointStore!, args.workspace_id, args.limit);
    }
    if (!args.workspace_id) {
      throw new WorkspaceError(`workspace_id is required when kind='${kind}'.`);
    }
    const workspace = workspaces.getWorkspace(args.workspace_id);
    switch (kind) {
      case "visual_qa_latest":
        return latestVisualQaResult(visualQa!, workspace, args.suite);
      case "visual_qa_presets":
        return listVisualQaPresetsResult(visualQa!, workspace);
      case "jobs":
        if (args.limit !== undefined && args.limit > 20) {
          throw new WorkspaceError("limit must be between 1 and 20 with kind='jobs'.");
        }
        return readers.list(workspace, args.limit, args.status);
      case "job":
        if (!args.job_id) {
          throw new WorkspaceError("job_id is required when kind='job'.");
        }
        return readers.get(workspace, args.job_id, args.wait_ms, signal);
    }
  });
}
