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

  register("checkpoint_list", {
    title: "List File Checkpoints",
    description: "List recent protected file changes and interrupted operations for the configured workspace.",
    inputSchema: { workspace_id, limit: z.number().int().min(1).max(30).optional() },
    annotations: READ_ONLY_ANNOTATIONS
  }, async (args) => {
    const workspace = workspaceFor(args.workspace_id);
    const checkpoints = await store.list(workspace, args.limit, { restrictPaths: gemini });
    return textResult(checkpoints.map((item) => `${item.checkpoint_id} · ${item.tool} · ${item.state} · ${item.paths.join(", ")}`).join("\n") ||
      "No checkpoints recorded.", { workspace_id: workspace.id, checkpoints });
  });

  register("checkpoint_restore", {
    title: "Restore File Checkpoint",
    description: "Preview a restore by default. Applying requires operator approval for this workspace, dry_run=false, and the preview fingerprint.",
    inputSchema: {
      workspace_id,
      checkpoint_id: z.string().regex(CHECKPOINT_ID),
      paths: z.array(z.string().min(1).max(4096)).min(1).max(MAX_CHECKPOINT_PATHS).optional(),
      dry_run: z.boolean().optional(),
      preview_fingerprint: z.string().regex(/^[a-f0-9]{64}$/).optional()
        .describe("Fingerprint returned by the preceding dry run for the same paths.")
    },
    annotations: LOCAL_WRITE_ANNOTATIONS
  }, async (args) => {
    const workspace = workspaceFor(args.workspace_id);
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
