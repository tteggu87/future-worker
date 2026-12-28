import { z } from "zod";
import { invalidateWorkspaceAnalysis } from "../analysis/index.js";
import { checkpointConfigurations, effectiveGeminiFileTools, type WorkspaceConfig } from "../config.js";
import { applyGeminiEdits, applyGeminiPatch } from "../extensions/geminiPatch.js";
import { WorkspaceError, isSubpath, type Workspace } from "../guard.js";
import { pathRedactions, redactPathsInText } from "../pathLabels.js";
import { DEFAULT_PREVIEW_BYTES, prepareTextPreviewSnapshot } from "../readPreview.js";
import { prepareReadView, readRanges, readViewFields, sectionSummary, validateView } from "./readViews.js";
import { MAX_EDIT_HUNKS } from "../textEdits.js";
import { batchReadFiles, readBatchToolResult } from "./batchRead.js";
import type { CheckpointJournal } from "./checkpoint.js";
import { LOCAL_WRITE_ANNOTATIONS, READ_ONLY_ANNOTATIONS, diffBlock, mutationDiffFields, mutationDiffStats,
  textResult, type RegisterTool, type WorkspaceIdSchema, type WorkspaceToolContext } from "./contracts.js";

export function workspaceWriteRestriction(config: WorkspaceConfig, workspace?: Workspace, checkpointStore?: CheckpointJournal) {
  if (config.geminiWritableRoots !== undefined && workspace && !config.geminiWritableRoots.includes(workspace.root)) {
    return "workspace_read_only" as const;
  }
  if (workspace && !checkpointStore && checkpointConfigurations(config).some(({ root }) =>
    isSubpath(workspace.root, root) || isSubpath(root, workspace.root)
  )) return "checkpoint_required" as const;
  return undefined;
}

export function assertWriteToolAllowed(config: WorkspaceConfig, _relPath: string, workspace?: Workspace, checkpointStore?: CheckpointJournal): void {
  if (config.writeMode !== "workspace") {
    throw new WorkspaceError("Workspace writes are disabled.");
  }
  const restriction = workspaceWriteRestriction(config, workspace, checkpointStore);
  if (restriction === "workspace_read_only") throw new WorkspaceError("This workspace is read-only.");
  if (restriction === "checkpoint_required") throw new WorkspaceError("The protected workspace requires a checkpoint journal.");
}

export function registerReadTool(
  register: RegisterTool, { config, guard, workspaces }: WorkspaceToolContext, readWorkspaceId: WorkspaceIdSchema
): void {
  const catalog = effectiveGeminiFileTools(config);
  const batch = catalog === "batch" || catalog === "compact";
  const singlePath = z.string().min(1).max(4096).describe("File path relative to workspace root.");
  register("read",
    {
      title: "Read File",
      description: batch
        ? "Read one file with path, or several known files in the same workspace with one files array. Use exactly one form. Each successful item returns its path, preview and full-file sha256. For related edits, copy each sha256 into the matching apply_patch.changes entry."
        : "Read one file with path to obtain its preview and full-file sha256.",
      inputSchema: {
        workspace_id: readWorkspaceId,
        path: batch ? singlePath.optional() : singlePath,
        ...(batch && { files: batchReadFiles.optional() }),
        ...readViewFields,
        ranges: readRanges.optional().describe("Read up to 32 inclusive line ranges from one path in the given order. Use instead of other selectors."),
        max_bytes: z.number().int().min(1000).max(2_000_000).optional().describe(batch
          ? "Maximum preview bytes shared by all requested files. Defaults to 64,000 bytes, bounded by server policy. With files, put line ranges and mode on each entry."
          : "Maximum returned preview bytes. Defaults to 64,000 bytes with up to 16 KiB per line. Capped by server config.")
      },
      annotations: READ_ONLY_ANNOTATIONS
    },
    async (args) => {
      const workspace = workspaces.getWorkspace(args.workspace_id);
      const paths = config.exposeAbsolutePaths ? [] : pathRedactions(config, { root: workspace.root, workspace_id: workspace.id });
      if (batch) {
        if ((args.path === undefined) === (args.files === undefined)) throw new WorkspaceError("Provide exactly one of path or files.");
        if (args.files !== undefined) {
          if (args.ranges || Object.keys(readViewFields).some(key => args[key] !== undefined)) {
            throw new WorkspaceError("With files, put all line selections on the file entries.");
          }
          return readBatchToolResult(config, guard, workspace, args.files, args.max_bytes,
            paths.length ? text => redactPathsInText(text, paths) : undefined);
        }
      }
      validateView(args);
      const snapshot = await prepareTextPreviewSnapshot(config, guard, workspace, args.path, {
        includeLineEnding: true,
        redactPaths: paths.length ? (text) => redactPathsInText(text, paths) : undefined
      });
      const preview = prepareReadView(snapshot, args, args.max_bytes);
      const result = preview(Math.min(args.max_bytes ?? DEFAULT_PREVIEW_BYTES, config.maxReadBytes));
      const clipped = result.clipped_line;
      const budgetHit = result.truncation_reasons.some(reason => reason !== "line_range");
      const notice = clipped
        ? `Preview clipped line ${clipped.line} to ${clipped.returned_bytes} bytes. The source line is ${clipped.source_bytes} bytes.`
        : budgetHit ? "Preview stopped at its byte limit." : "";
      const hint = budgetHit ? "\nUse max_bytes, a narrower line range, or search for more context. Read the complete target line before editing." : "";
      const range = result.sections
        ? `${sectionSummary(result)}  ·  ${snapshot.lastContentLine} lines\nExcerpts only. Use around_line or start_line/end_line for omitted context.`
        : result.outline_matches === undefined
        ? `Lines: ${result.startLine}-${result.endLine} of ${result.totalLines}`
        : [
          `Outline: ${result.outline_returned} of ${result.outline_matches} matching lines returned.`,
          result.outline_returned ? `First and last source lines: ${result.startLine}-${result.endLine} of ${result.totalLines}` : ""
        ].filter(Boolean).join("\n");
      const text = `# Read File\n\nPath: ${result.path}\n${range}\nBytes: ${result.bytes}\nSHA-256: ${result.sha256}` +
        (result.line_ending ? `\nline_ending: ${result.line_ending}` : "") +
        (notice ? `\n\n${notice}${hint}` : "") + `\n\n\`\`\`text\n${result.text}\n\`\`\``;
      return textResult(text, {
        workspace_id: workspace.id, root: workspace.root, ...result,
        start_line: result.startLine, end_line: result.endLine, total_lines: result.totalLines
      });
    }
  );
}

export function registerFileMutationTools(
  register: RegisterTool, { config, guard, workspaces }: WorkspaceToolContext,
  { mutationWorkspaceId, checkpointStore }: { mutationWorkspaceId: WorkspaceIdSchema; checkpointStore?: CheckpointJournal }
): void {
  const editFields = {
    start_line: z.int().min(1).optional().describe("Match from this 1-based line. In ordered edits, count after earlier replacements."),
    end_line: z.int().min(1).optional().describe("Last eligible line, inclusive. Set both bounds to the same line to target one occurrence."),
    old_text: z.string().min(1).describe("Exact non-empty text to replace."),
    new_text: z.string().describe("Replacement text. Use an empty string to delete the matched text."),
    replace_all: z.boolean().optional().describe("Replace all occurrences. Default: false."),
    expected_replacements: z.number().int().min(1).optional().describe("Fail if the actual replacement count differs.")
  };
  const editList = z.array(z.object(editFields)).min(1).max(MAX_EDIT_HUNKS);

  register("apply_patch",
    {
      title: "Apply Patch",
      description: "Create new files, replace full files, or apply partial edits atomically across 1 to 32 files in one changes array. For new files, pass expected_sha256: null (do not omit) with content (creates missing parent directories). For existing files, pass the full-file SHA-256 from read/open_workspace/search with either content (full replacement) or edits (ordered partial replacements). For a prepared unified diff use patch and expected_sha256_by_path instead.",
      inputSchema: {
        workspace_id: mutationWorkspaceId,
        patch: z.string().optional().describe("Unified diff patch to apply. File paths must stay inside the workspace and avoid blocked paths."),
        expected_sha256_by_path: z.record(z.string(), z.string().regex(/^[a-f0-9]{64}$/).nullable())
          .optional().describe("Required with patch. Map every affected workspace-relative path to its current SHA-256 or null for an absent file."),
        changes: z.array(z.object({
          path: z.string().min(1),
          expected_sha256: z.string().regex(/^[a-f0-9]{64}$/).nullable()
            .describe("Required on every entry: pass the full-file SHA-256 from read/open_workspace/search for existing files, or explicit null (do not omit) to create a new file."),
          edits: editList.optional()
            .describe("Ordered partial replacements for an existing file. Use instead of content; requires a non-null expected_sha256."),
          content: z.string().max(config.maxWriteBytes).optional()
            .describe("Complete UTF-8 file contents to create a new file (expected_sha256: null) or replace an existing file (expected_sha256 from read). Use instead of edits.")
        })).min(1).max(32).optional().describe('1 to 32 file entries applied atomically under one checkpoint. Examples: create {"path":"a.ts","expected_sha256":null,"content":"..."}, replace {"path":"b.ts","expected_sha256":"<sha>","content":"..."}, partial edit {"path":"c.ts","expected_sha256":"<sha>","edits":[{"old_text":"...","new_text":"..."}]}.')
      },
      annotations: LOCAL_WRITE_ANNOTATIONS
    },
    async (args) => {
      if (args.changes !== undefined ? args.patch !== undefined || args.expected_sha256_by_path !== undefined
        : args.patch === undefined || args.expected_sha256_by_path === undefined) {
        throw new WorkspaceError("Provide either changes or patch with expected_sha256_by_path.");
      }
      const workspace = workspaces.getWorkspace(args.workspace_id);
      const result = args.changes !== undefined
        ? await applyGeminiEdits(config, guard, workspace, args.changes, checkpointStore)
        : await applyGeminiPatch(config, guard, workspace, String(args.patch ?? ""), args.expected_sha256_by_path, checkpointStore);
      if (result.changed) invalidateWorkspaceAnalysis(workspace.id);
      const files = result.files;
      const text = [
        "# Apply Patch",
        "",
        `Paths: ${result.paths.join(", ")}`,
        ...(files ? files.map(file => JSON.stringify(file)) : []),
        files && result.checkpointId ? `Checkpoint ID: ${result.checkpointId}` : "",
        mutationDiffStats(result),
        result.stderr ? `stderr: ${result.stderr}` : "",
        result.diff ? diffBlock(result.diff) : "No diff output."
      ].filter(Boolean).join("\n");
      return textResult(text, {
        workspace_id: workspace.id, root: workspace.root, paths: result.paths,
        ...(files && { files }), stdout: result.stdout, stderr: result.stderr,
        changed: result.changed, ...mutationDiffFields(result),
        ...(result.checkpointId ? { checkpoint_id: result.checkpointId } : {})
      });
    }
  );
}
