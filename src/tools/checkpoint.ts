import { z } from "zod";
import type { WorkspaceConfig } from "../config.js";
import { invalidateWorkspaceAnalysis } from "../analysis/index.js";
import { CHECKPOINT_ID, checkpointMetadataNotice, MAX_CHECKPOINT_PATHS, type CheckpointStore } from "../extensions/checkpoint.js";
import { WorkspaceError, type WorkspaceManager } from "../guard.js";
import { LOCAL_WRITE_ANNOTATIONS, READ_ONLY_ANNOTATIONS, textResult, type RegisterTool } from "./contracts.js";

export type CheckpointJournal = Pick<CheckpointStore, "appliesTo" | "overlaps" | "list" | "restore" | "record">;

export function registerCheckpointTools(
  register: RegisterTool, config: WorkspaceConfig, workspaces: WorkspaceManager, store: CheckpointJournal
): void {
  const gemini = config.geminiProfile;
  const workspace_id = gemini && workspaces.requiresWorkspaceId() ? z.string().min(1) : z.string().optional();

  function workspaceFor(id?: string) {
    const workspace = workspaces.getWorkspace(id);
    if (gemini && (!config.geminiWritableRoots?.includes(workspace.root) || !store.appliesTo(workspace))) {
      throw new WorkspaceError("Checkpoints are unavailable for this workspace.");
    }
    return workspace;
  }

  async function listCheckpointsResult(workspaceId?: string, limit?: number) {
    const workspace = workspaceFor(workspaceId);
    const checkpoints = await store.list(workspace, limit, { restrictPaths: gemini });
    return textResult(checkpoints.map((item) => `${item.checkpoint_id} · ${item.tool} · ${item.state} · ${item.paths.join(", ")}`).join("\n") ||
      "No checkpoints recorded.", { workspace_id: workspace.id, checkpoints });
  }

  register("checkpoint_list", {
    title: "List File Checkpoints",
    description: "List recent protected file changes for a workspace without modifying files.",
    inputSchema: {
      workspace_id,
      limit: z.number().int().min(1).max(30).optional().describe("Maximum checkpoints to return.")
    },
    annotations: READ_ONLY_ANNOTATIONS
  }, async (args) => listCheckpointsResult(args.workspace_id, args.limit));

  register("checkpoint", {
    title: "Manage File Checkpoints",
    description: "List recent protected file changes (action='list'; prefer checkpoint_list for read-only lookup) or preview/apply a checkpoint restore (action='restore'; dry_run defaults to true, applying requires operator approval, dry_run=false, and preview_fingerprint).",
    inputSchema: {
      workspace_id,
      action: z.enum(["list", "restore"]).describe("Choose 'list' to inspect recent checkpoints or 'restore' to preview/apply a rollback."),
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
      return listCheckpointsResult(args.workspace_id, args.limit);
    }
    const workspace = workspaceFor(args.workspace_id);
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
