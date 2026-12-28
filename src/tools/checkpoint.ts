import { z } from "zod";
import type { WorkspaceConfig } from "../config.js";
import { invalidateWorkspaceAnalysis } from "../analysis/index.js";
import { CHECKPOINT_ID, checkpointMetadataNotice, MAX_CHECKPOINT_PATHS, type CheckpointStore } from "../extensions/checkpoint.js";
import { WorkspaceError, type WorkspaceManager } from "../guard.js";
import { LOCAL_WRITE_ANNOTATIONS, textResult, type RegisterTool } from "./contracts.js";

export type CheckpointJournal = Pick<CheckpointStore, "appliesTo" | "overlaps" | "list" | "restore" | "record">;

function checkpointWorkspaceFor(
  config: WorkspaceConfig, workspaces: WorkspaceManager, store: CheckpointJournal, workspaceId?: string
) {
  const workspace = workspaces.getWorkspace(workspaceId);
  if (config.geminiProfile && (!config.geminiWritableRoots?.includes(workspace.root) || !store.appliesTo(workspace))) {
    throw new WorkspaceError("Checkpoints are unavailable for this workspace.");
  }
  return workspace;
}

export async function listCheckpointsResult(
  config: WorkspaceConfig, workspaces: WorkspaceManager, store: CheckpointJournal, workspaceId?: string, limit?: number
) {
  const workspace = checkpointWorkspaceFor(config, workspaces, store, workspaceId);
  const checkpoints = await store.list(workspace, limit, { restrictPaths: config.geminiProfile });
  return textResult(checkpoints.map((item) => `${item.checkpoint_id} · ${item.tool} · ${item.state} · ${item.paths.join(", ")}`).join("\n") ||
    "No checkpoints recorded.", { workspace_id: workspace.id, checkpoints });
}

export function registerCheckpointTools(
  register: RegisterTool, config: WorkspaceConfig, workspaces: WorkspaceManager, store: CheckpointJournal
): void {
  const gemini = config.geminiProfile;
  const workspace_id = gemini && workspaces.requiresWorkspaceId() ? z.string().min(1) : z.string().optional();

  register("checkpoint", {
    title: "Manage File Checkpoints",
    description: "Preview or apply a rollback for a protected file checkpoint (action='restore'; dry_run defaults to true; applying requires operator approval, dry_run=false, and preview_fingerprint). For read-only checkpoint listing, prefer status(kind='checkpoints'); legacy action='list' remains supported.",
    inputSchema: {
      workspace_id,
      action: z.enum(["restore", "list"]).describe("Choose 'restore' to preview/apply a rollback, or legacy 'list' (prefer status kind='checkpoints')."),
      limit: z.number().int().min(1).max(30).optional().describe("With action='list', maximum checkpoints to return."),
      checkpoint_id: z.string().regex(CHECKPOINT_ID).optional().describe("Required with action='restore'."),
      paths: z.array(z.string().min(1).max(4096)).min(1).max(MAX_CHECKPOINT_PATHS).optional()
        .describe("With action='restore', restrict rollback to these paths."),
      dry_run: z.boolean().optional().describe("With action='restore', defaults to true. Set false with preview_fingerprint to apply."),
      preview_fingerprint: z.string().regex(/^[a-f0-9]{64}$/).optional()
        .describe("Fingerprint returned by the preceding dry run for the same paths.")
    },
    annotations: LOCAL_WRITE_ANNOTATIONS
  }, async (args) => {
    if (args.action === "list") {
      if ([args.checkpoint_id, args.paths, args.dry_run, args.preview_fingerprint].some(value => value !== undefined)) {
        throw new WorkspaceError("Restore options (checkpoint_id, paths, dry_run, preview_fingerprint) are only valid with action='restore'.");
      }
      return listCheckpointsResult(config, workspaces, store, args.workspace_id, args.limit);
    }
    const workspace = checkpointWorkspaceFor(config, workspaces, store, args.workspace_id);
    if (args.limit !== undefined) {
      throw new WorkspaceError("limit is only valid with action='list'.");
    }
    if (!args.checkpoint_id) {
      throw new WorkspaceError("checkpoint_id is required when action='restore'.");
    }
    const applying = args.dry_run === false;
    if (applying && !config.geminiCheckpointRestoreRoots?.includes(workspace.root)) {
      throw new WorkspaceError("Applying a checkpoint restore is disabled for this workspace.");
    }
    if (applying && !args.preview_fingerprint) {
      throw new WorkspaceError("Preview the restore first and provide its fingerprint.");
    }
    const result = await store.restore(workspace, args.checkpoint_id, {
      paths: args.paths,
      dryRun: args.dry_run,
      restrictPaths: gemini,
      ...(applying && { beforeRestore: async (preview: { fingerprint: string }) => {
        if (preview.fingerprint !== args.preview_fingerprint) {
          throw new WorkspaceError("Checkpoint restore preview changed. Run a new dry run.");
        }
      } })
    });
    if (!result.dry_run) invalidateWorkspaceAnalysis(workspace.id);
    const text = result.dry_run ? "Checkpoint restore preview" : "Checkpoint restored";
    return textResult([`${text}: ${result.paths.join(", ")}`, checkpointMetadataNotice(result.metadata_restore)]
      .filter(Boolean).join("\n"), result);
  });
}
