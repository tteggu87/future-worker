import { z } from "zod";
import { WorkspaceError } from "../guard.js";
import { viewWorkspaceImage } from "../imageOps.js";
import { READ_ONLY_ANNOTATIONS, textResult, type RegisterTool, type WorkspaceIdSchema, type WorkspaceToolContext } from "./contracts.js";

export function registerImageTools(
  register: RegisterTool, { config, guard, workspaces }: WorkspaceToolContext, workspaceId: WorkspaceIdSchema
): void {
  const relativeFile = z.string().min(1).max(4096).describe("PNG, JPEG, GIF, or WebP path relative to the workspace root.");
  const imageSchema = z.object({ workspace_id: workspaceId, path: relativeFile });
  const imageLimit = z.number().int().min(4096).max(2_000_000).optional().describe("Maximum bytes, capped at 2 MB.");

  async function readImages(items: Array<{ workspace_id?: string; path: string }>, maxBytes = 2_000_000) {
    let remaining = maxBytes;
    const metadata = [];
    const images = [];
    for (const item of items) {
      const workspace = workspaces.getWorkspace(item.workspace_id);
      if (remaining <= 0) throw new WorkspaceError("Images exceed the combined byte limit.");
      const { data, ...image } = await viewWorkspaceImage(config, guard, workspace, item.path, remaining);
      remaining -= image.bytes;
      metadata.push({ workspace_id: workspace.id, ...image });
      images.push({ type: "image" as const, mimeType: image.mimeType, data });
    }
    const text = metadata.map(image => `${image.path} (${image.width}×${image.height}, ${image.mimeType})`).join("\n");
    const output = textResult(text, { images: metadata, ...(metadata.length === 1 ? metadata[0] : {}) });
    return { ...output, content: [...output.content, ...images] };
  }

  register("view_image", {
    title: "Read Workspace Image",
    description: "Return existing workspace images as native image blocks and file metadata.",
    inputSchema: {
      workspace_id: workspaceId.optional().describe("For a single path only. For a batch, include the workspace ID in each item."),
      path: relativeFile.optional(),
      images: z.array(imageSchema).min(1).max(6).optional().describe("Existing workspace images in display order, up to six."),
      max_bytes: imageLimit
    },
    annotations: READ_ONLY_ANNOTATIONS
  }, (args) => {
    if ((args.images && (args.path || args.workspace_id)) || (!args.images && !args.path)) {
      throw new WorkspaceError("Provide a path with an optional workspace_id, or an images array.");
    }
    return readImages(args.images ?? [{ path: args.path!, workspace_id: args.workspace_id }], args.max_bytes);
  });

  register("inspect_image", {
    title: "Inspect Image",
    description: "Return file metadata and a native image block.",
    inputSchema: { ...imageSchema.shape, max_bytes: imageLimit },
    annotations: READ_ONLY_ANNOTATIONS
  }, (args) => readImages([args], args.max_bytes));
}
