import { z } from "zod";
import { geminiGitChanges, geminiGitLog } from "../extensions/geminiWorkspace.js";
import { readGitLogStructured, readGitReviewDiff, readGitReviewStats, readGitReviewStatus } from "../gitOps.js";
import { WorkspaceError } from "../guard.js";
import { redactSensitiveText } from "../redact.js";
import { READ_ONLY_ANNOTATIONS, textResult, type RegisterTool, type WorkspaceIdSchema, type WorkspaceToolContext } from "./contracts.js";
import { sharedGitImpact } from "./gitImpact.js";

const gitView = z.enum(["status", "diff", "log", "impact"]);
const maxChangePreviewBytes = 32 * 1024;

export function registerGitTools(
  register: RegisterTool, { config, guard, workspaces }: WorkspaceToolContext, workspaceId: WorkspaceIdSchema
): void {
  register("git", {
    title: "Inspect Git",
    description: "Read filtered workspace Git status, tracked diff, recent HEAD history, or the impact of tracked changes in one call. Request only the views you need.",
    inputSchema: {
      workspace_id: workspaceId,
      include: z.array(gitView).min(1).max(4).refine(views => new Set(views).size === views.length, "Include each view only once.")
        .optional().describe("Choose status, diff, log, impact, or any combination. Defaults to status."),
      path: z.string().optional().describe("Filter changes for status, diff, and impact to a workspace-relative file or directory. History is repository-wide."),
      staged: z.boolean().optional().describe("Limit changes to the index. Defaults to false."),
      include_diff: z.boolean().optional().describe("With the diff view, set false to return statistics only. Defaults to true."),
      untracked_mode: z.enum(["summary", "all", "none"]).optional().describe("With status, summarize, expand, or hide untracked files. Defaults to summary."),
      limit: z.number().int().min(1).max(10).optional().describe("With log, return this many recent commits. Defaults to 5.")
    },
    annotations: READ_ONLY_ANNOTATIONS
  }, async (args) => {
    const workspace = workspaces.getWorkspace(args.workspace_id);
    const include: z.infer<typeof gitView>[] = args.include ?? ["status"];
    const status = include.includes("status");
    const diff = include.includes("diff");
    const log = include.includes("log");
    const impact = include.includes("impact");
    if ((!status && !diff && !impact && (args.path !== undefined || args.staged !== undefined)) ||
        (!status && args.untracked_mode !== undefined) || (!diff && args.include_diff !== undefined) ||
        (!log && args.limit !== undefined)) {
      throw new WorkspaceError("Use path/staged with status, diff or impact, untracked_mode with status, include_diff with diff, and limit with log.");
    }
    const structured: Record<string, unknown> = { workspace_id: workspace.id };
    const sections: string[] = [];
    const limit = args.limit ?? 5;
    const includeDiff = diff && args.include_diff !== false;
    const analyzeImpact = impact && config.analysisEnabled !== false;

    if (process.platform === "win32") {
      if (status) {
        const st = await readGitReviewStatus(config, guard, workspace, {
          path: args.path, staged: args.staged, untrackedMode: args.untracked_mode ?? "summary"
        });
        structured.status = { text: st.status, changed_files: st.changedFiles, changed: st.changed, truncated: st.truncated, untracked: st.untracked };
        sections.push("Git status\n" + (st.error || st.status));
      }
      if (diff) {
        const stats = await readGitReviewStats(config, guard, workspace, args.path, args.staged === true);
        const preview = includeDiff ? await readGitReviewDiff(config, guard, workspace, args.path, args.staged === true) : { diff: "", truncated: false };
        const diffError = stats.error ?? preview.error;
        structured.diff = {
          additions: stats.additions ?? 0, deletions: stats.deletions ?? 0, changed: stats.changed,
          staged: args.staged === true, truncated: preview.truncated,
          ...(includeDiff && { text: preview.diff }),
          ...(diffError ? { error: diffError } : {})
        };
        sections.push(["Git diff",
          diffError ? `Git diff error: ${diffError}` : `Diff stats: +${stats.additions ?? 0} -${stats.deletions ?? 0}`,
          includeDiff && preview.diff, preview.truncated && "Diff preview truncated."].filter(Boolean).join("\n"));
      }
      if (log) {
        const history = readGitLogStructured(config, workspace, limit);
        structured.log = history;
        const text = history.available
          ? history.commits.map(commit => `${commit.hash} ${commit.date} ${commit.subject}`).join("\n") || "No commits."
          : `Git history is unavailable for this workspace (${history.reason}).`;
        sections.push("Git log\n" + text);
      }
      if (impact) {
        if (analyzeImpact) {
          const st = await readGitReviewStatus(config, guard, workspace, { path: args.path, staged: args.staged, untrackedMode: "none" });
          const result = await sharedGitImpact(config, guard, workspace, { paths: st.changedPaths.slice(0, 256), omitted: Math.max(0, st.changedPaths.length - 256), conflicts: 0 }, {
            scoped: Boolean(args.path), staged: args.staged === true
          });
          structured.impact = result.structured;
          sections.push(result.text);
        } else {
          structured.impact = { available: false, reason: "analysis_disabled" };
          sections.push("Git impact\nRepository analysis is disabled.");
        }
      }
      return textResult(sections.join("\n\n"), structured);
    }

    const changes = status || diff || analyzeImpact ? await geminiGitChanges(config, guard, workspace, {
      maxPreviewBytes: maxChangePreviewBytes,
      path: args.path, staged: args.staged, status, diff, impact: analyzeImpact, includeDiff,
      untrackedMode: status ? args.untracked_mode ?? "summary" : undefined, logLimit: log ? limit : undefined
    }) : undefined;
    if (changes) structured.path = redactSensitiveText(args.path ?? ".");
    if (status && changes) {
      structured.status = {
        text: changes.status, changed_files: changes.changedFiles, changed: changes.changed,
        truncated: changes.truncated, untracked: changes.untracked
      };
      sections.push("Git status\n" + changes.status);
    }
    if (diff && changes) {
      structured.diff = {
        additions: changes.additions, deletions: changes.deletions, changed: changes.diffChanged,
        staged: args.staged === true, truncated: changes.diffTruncated, ...(includeDiff && { text: changes.diff })
      };
      sections.push(["Git diff", `Diff stats: +${changes.additions} -${changes.deletions}`,
        includeDiff && changes.diff, changes.diffTruncated && "Diff preview truncated."].filter(Boolean).join("\n"));
    }
    if (log) {
      const history = changes?.log ?? await geminiGitLog(config, workspace, limit);
      structured.log = history;
      const text = history.available
        ? history.commits.map(commit => `${commit.hash} ${commit.date} ${commit.subject}`).join("\n") || "No commits."
        : `Git history is unavailable for this workspace (${history.reason}).`;
      sections.push("Git log\n" + text);
    }
    if (impact) {
      if (changes?.impact) {
        const result = await sharedGitImpact(config, guard, workspace, changes.impact, {
          scoped: Boolean(changes.scope), staged: args.staged === true
        });
        structured.impact = result.structured;
        sections.push(result.text);
      } else {
        structured.impact = { available: false, reason: "analysis_disabled" };
        sections.push("Git impact\nRepository analysis is disabled.");
      }
    }
    return textResult(sections.join("\n\n"), structured);
  });
}
