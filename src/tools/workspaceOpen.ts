import fsp from "node:fs/promises";
import path from "node:path";
import { z } from "zod";
import { inDegreeByPath } from "../analysis/graph.js";
import { DEFAULT_ANALYSIS_LIMITS, inspectWorkspace, type WorkspaceAnalysis } from "../analysis/index.js";
import type { WorkspaceConfig } from "../config.js";
import { geminiGitChanges, geminiGitLog } from "../extensions/geminiWorkspace.js";
import type { PublishedSkills } from "../extensions/skillsCatalog.js";
import { repoTree } from "../fsOps.js";
import { readGitLogStructured, readGitReviewStatus } from "../gitOps.js";
import { WorkspaceError, type PathGuard, type Workspace } from "../guard.js";
import { pathRedactions, redactPathsInText } from "../pathLabels.js";
import { readBoundedText } from "../readPreview.js";
import type { WorkspaceProject } from "../workspaceCatalog.js";
import { batchReadFile, readBatchToolResult, type BatchFile } from "./batchRead.js";
import {
  READ_ONLY_ANNOTATIONS,
  limitInt,
  textResult,
  type RegisterTool,
  type WorkspaceToolContext
} from "./contracts.js";
import { analysisTextLabel } from "./workspaceSearch.js";

const MAX_OPEN_WORKSPACE_READ_FILES = 16;
const DEFAULT_OPEN_WORKSPACE_READ_BYTES = 32_000;

function analysisHighlights(result: WorkspaceAnalysis): string[] {
  const label = (value: string) => {
    const points = Array.from(value.replace(/\s+/gu, " "));
    return points.length > 120 ? points.slice(0, 120).join("") + "…" : points.join("");
  };
  return [
    "",
    "## Top Areas",
    ...(result.areas.length
      ? result.areas.slice(0, 6).map(({ path, role, files }) => `- ${label(path)} · ${role} · ${files} files`)
      : ["- None detected."]),
    "",
    "## Important Files in Scope",
    ...(result.importantFiles.length
      ? result.importantFiles.slice(0, 10).map(file => `- ${label(file)}`)
      : ["- None detected."])
  ];
}

function analysisTextExamples(
  { files, symbols, relationships }: Pick<WorkspaceAnalysis, "files" | "symbols" | "relationships">,
  observed: WorkspaceAnalysis["relationships"]
): string[] {
  const degree = inDegreeByPath(observed);
  const byDegree = (a: string, b: string) => (degree.get(b) ?? 0) - (degree.get(a) ?? 0);
  const fits = (row: string) => Buffer.byteLength(row, "utf8") <= 320;
  const fileRows: string[] = [];
  for (const { path, role } of [...files].sort((a, b) => byDegree(a.path, b.path) || a.path.localeCompare(b.path))) {
    const row = `- ${analysisTextLabel(path)} · ${role}`;
    if (fits(row)) fileRows.push(row);
    if (fileRows.length === 6) break;
  }
  const ranked = [...symbols].sort((a, b) => byDegree(a.path, b.path) || Number(b.exported) - Number(a.exported) ||
    a.path.localeCompare(b.path) || a.line - b.line);
  const symbolRows: string[] = [];
  const overflow: string[] = [];
  const shownPerFile = new Map<string, number>();
  for (const { name, path, line, kind } of ranked) {
    const row = `- ${analysisTextLabel(name)} · ${analysisTextLabel(path)}:${line} · ${kind}`;
    if (!fits(row)) continue;
    const shown = shownPerFile.get(path) ?? 0;
    if (shown < 2) {
      symbolRows.push(row);
      shownPerFile.set(path, shown + 1);
      if (symbolRows.length === 8) break;
    } else if (overflow.length < 8) {
      overflow.push(row);
    }
  }
  symbolRows.push(...overflow.slice(0, 8 - symbolRows.length));
  const relationshipRows: string[] = [];
  for (const { from, to, kind, confidence } of relationships) {
    const row = `- ${analysisTextLabel(from)} → ${analysisTextLabel(to)} · ${kind} · ${confidence}`;
    if (fits(row)) relationshipRows.push(row);
    if (relationshipRows.length === 6) break;
  }
  const examples = [
    { heading: "File examples", rows: fileRows },
    { heading: "Symbol examples", rows: symbolRows },
    { heading: "Relationship examples", rows: relationshipRows }
  ];
  const [fileExamples, symbolExamples, relationshipExamples] = examples;
  return [
    `Shown in text: ${fileExamples.rows.length} files, ${symbolExamples.rows.length} symbols, ${relationshipExamples.rows.length} relationships`,
    ...examples.flatMap(({ heading, rows }) => rows.length ? ["", `## ${heading}`, ...rows] : [])
  ];
}

export async function runWorkspaceInspection(
  config: WorkspaceConfig,
  guard: PathGuard,
  workspace: Workspace,
  opts: {
    path?: string;
    detail?: "summary" | "full";
    maxFiles?: number;
    includeSymbols?: boolean;
    includeRelationships?: boolean;
    maxSymbols?: number;
    maxRelationships?: number;
  }
) {
  const summaryMode = opts.detail === "summary";
  const includeSymbols = opts.includeSymbols ?? !summaryMode;
  const includeRelationships = opts.includeRelationships ?? !summaryMode;
  const result = await inspectWorkspace(config, guard, workspace, {
    path: opts.path,
    includeSymbols,
    includeRelationships
  });
  const limits = config.analysisLimits ?? DEFAULT_ANALYSIS_LIMITS;
  const fileLimit = limitInt(opts.maxFiles, summaryMode ? 100 : 300, 1, limits.maxInventoryFiles);
  const symbolLimit = limitInt(opts.maxSymbols, 500, 1, limits.maxSymbols);
  const relationshipLimit = limitInt(opts.maxRelationships, 800, 1, limits.maxRelationships);
  const files = result.files.slice(0, fileLimit);
  const symbols = !includeSymbols ? [] : result.symbols.slice(0, symbolLimit);
  const relationships = !includeRelationships ? [] : result.relationships.slice(0, relationshipLimit);
  const outputLimited = files.length < result.files.length ||
    (includeSymbols && symbols.length < result.symbols.length) ||
    (includeRelationships && relationships.length < result.relationships.length);
  const outputWarnings = [
    ...result.warnings,
    ...(outputLimited ? ["Structured output was limited. Use path or max_* arguments to request a narrower or larger result."] : [])
  ];
  const returned = `${files.length} files, ${symbols.length} symbols, ${relationships.length} relationships`;
  const entrypoints = result.entrypoints.slice(0, 8).map(analysisTextLabel).filter(value => Buffer.byteLength(value, "utf8") <= 320);
  const omittedEntrypoints = result.entrypoints.length - entrypoints.length;
  const entrypointText = [entrypoints.join(", "), omittedEntrypoints ? `(${omittedEntrypoints} omitted from text)` : ""].filter(Boolean).join(" ") || "none detected";
  const bodyLines = [
    `Workspace: ${workspace.root}`,
    `Scope: ${result.scope}`,
    `Projects in scope: ${result.projectTypes.join(", ") || "none detected"}`,
    `Languages: ${result.languages.join(", ") || "unknown"}`,
    `Entrypoints: ${entrypointText}`,
    `Coverage: ${result.coverage.analyzedFiles}/${result.coverage.inventoryFiles} files analyzed, ${result.coverage.symbolCount} symbols, ${result.coverage.relationshipCount} relationships${result.coverage.truncated ? " (partial)" : ""}`,
    `Structured records: ${returned}`,
    ...analysisTextExamples({ files, symbols, relationships }, result.relationships),
    ...analysisHighlights(result),
    ...(outputWarnings.length ? ["", "## Warnings", "", ...outputWarnings.map((warning) => `- ${warning}`)] : [])
  ];
  return {
    text: ["# Workspace Analysis", "", ...bodyLines].join("\n"),
    body: bodyLines.join("\n"),
    structured: {
      schema_version: 1, workspace_id: workspace.id, root: workspace.root, path: result.scope,
      languages: result.languages, project_types: result.projectTypes, entrypoints: result.entrypoints,
      important_files: result.importantFiles, areas: result.areas, files, symbols, relationships,
      coverage: result.coverage, warnings: outputWarnings, output_limited: outputLimited,
      returned: { files: files.length, symbols: symbols.length, relationships: relationships.length },
      cache: result.cache
    }
  };
}

export interface OpenWorkspaceDeps<TCapabilities extends { write: { available: boolean }; bash: { mode: string } }> {
  projects: readonly WorkspaceProject[];
  resolveSkills: () => PublishedSkills | undefined;
  summarizeSkillDescription: (description: string) => string;
  workspaceCapabilities: (workspace: Workspace) => Promise<TCapabilities>;
  workspaceCapabilitiesText: (capabilities: TCapabilities) => string;
}

export function registerOpenWorkspaceTool<TCapabilities extends { write: { available: boolean }; bash: { mode: string } }>(
  register: RegisterTool,
  { config, guard, workspaces }: WorkspaceToolContext,
  deps: OpenWorkspaceDeps<TCapabilities>
): void {
  const { projects, resolveSkills, summarizeSkillDescription, workspaceCapabilities, workspaceCapabilitiesText } = deps;

  register("open_workspace", {
    title: "Open Workspace",
    description: "Open an allowed project by alias, workspace ID, or root/path. Optionally gather tree, AGENTS.md, git status/log, workspace inspection, and up to 16 files (with full-file SHA-256 ready for apply_patch) in one call.",
    inputSchema: {
      project: z.string().trim().min(1).optional().describe("Project alias returned by list_workspaces."),
      workspace_id: z.string().trim().min(1).optional().describe("Workspace ID returned by list_workspaces."),
      root: z.string().optional().describe("Project directory to open."),
      path: z.string().optional().describe("Alias for root."),
      include_tree: z.boolean().optional().describe("Include a compact file tree. Default: true."),
      max_depth: z.number().int().min(1).max(8).optional().describe("Tree depth. Default: 3."),
      max_files: z.number().int().min(1).max(3000).optional().describe("Maximum tree entries. Default: 500."),
      include_skills: z.boolean().optional().describe("List operator-published skills for this workspace. Default: false."),
      include_agents: z.boolean().optional().describe("Include the workspace AGENTS.md when it fits within 8 KiB."),
      include_git_status: z.boolean().optional().describe("Include the bounded Git status."),
      include_git_log: z.union([z.boolean(), z.number().int().min(1).max(10)]).optional()
        .describe("Include recent HEAD commit history (1 to 10 commits; true defaults to 5). Default: false."),
      include_inspect: z.union([z.boolean(), z.enum(["summary", "full"])]).optional()
        .describe("Include bounded repository analysis (true or 'summary' for a fast overview, 'full' for symbols and relationships). Default: false."),
      read_files: z.array(z.union([z.string().min(1).max(512), batchReadFile])).min(1).max(MAX_OPEN_WORKSPACE_READ_FILES).optional()
        .describe("Read up to 16 workspace-relative files in the same call, returning previews and full-file sha256 ready for apply_patch. Each item can be a path string or a read files entry."),
      read_max_bytes: z.number().int().min(1000).max(256_000).optional()
        .describe("Maximum shared preview bytes for read_files. Defaults to 32,000 bytes, capped by server config.")
    },
    annotations: READ_ONLY_ANNOTATIONS
  }, async (args) => {
    if (args.root !== undefined && args.path !== undefined && args.root !== args.path) {
      throw new WorkspaceError("If root and path are both provided, they must match.");
    }
    const root = args.root ?? args.path;
    if ([root, args.project, args.workspace_id].filter((value) => value !== undefined).length > 1) {
      throw new WorkspaceError("Choose one selector: project, workspace_id, or root/path.");
    }
    const requiresSelector = workspaces.requiresWorkspaceId();
    if (requiresSelector && !root?.trim() && args.project === undefined && args.workspace_id === undefined) {
      throw new WorkspaceError("Choose a registered workspace with its project alias or workspace_id.");
    }
    let selectedRoot = root;
    if (args.project !== undefined) {
      const key = args.project.toLowerCase();
      const matches = projects.filter((project) => project.alias?.toLowerCase() === key);
      if (matches.length !== 1) {
        const ambiguous = projects.filter((project) => !project.alias && path.basename(project.root).trim().toLowerCase() === key);
        if (ambiguous.length > 1) {
          throw new WorkspaceError(`Project alias is ambiguous. Use a workspace_id: ${ambiguous.map((project) => project.workspace_id).join(", ")}.`);
        }
        throw new WorkspaceError("Unknown project alias. Use list_workspaces to choose a project.");
      }
      selectedRoot = matches[0].root;
    }
    const workspace = args.workspace_id !== undefined
      ? workspaces.selectWorkspace(args.workspace_id)
      : workspaces.openWorkspace(selectedRoot, { expectedRoot: args.project !== undefined ? selectedRoot : undefined });
    const capabilities = await workspaceCapabilities(workspace);
    const sections = [
      `# Workspace\n\nWorkspace: ${workspace.id}\nName: ${path.basename(workspace.root)}\nRoot: ${workspace.root}\nWrite: ${capabilities.write.available}\nBash: ${capabilities.bash.mode}`
    ];

    const gitLogLimit = args.include_git_log === true
      ? 5
      : typeof args.include_git_log === "number" ? args.include_git_log : undefined;
    const redactReadPaths = config.exposeAbsolutePaths
      ? undefined
      : (() => {
        const paths = pathRedactions(config, { root: workspace.root, workspace_id: workspace.id });
        return paths.length ? (text: string) => redactPathsInText(text, paths) : undefined;
      })();

    const [agentsText, gitInfo, treeText, inspectResult, readFilesResult] = await Promise.all([
      (async (): Promise<string | undefined> => {
        if (!args.include_agents) return undefined;
        try {
          const resolved = guard.resolve(workspace, "AGENTS.md");
          const stat = await fsp.stat(resolved.absPath);
          if (stat.isFile() && stat.size <= 8192) {
            return (await readBoundedText(guard, workspace, resolved.absPath, resolved.relPath, 8192)).text;
          }
        } catch { /* No AGENTS.md or unreadable */ }
        return undefined;
      })(),
      (async (): Promise<{ statusText?: string; logText?: string; logStructured?: unknown }> => {
        if (!args.include_git_status && gitLogLimit === undefined) return {};
        try {
          if (process.platform === "win32") {
            let statusText: string | undefined;
            if (args.include_git_status) {
              const st = await readGitReviewStatus(config, guard, workspace, { untrackedMode: "summary" });
              statusText = st.error || st.status;
            }
            let logText: string | undefined;
            let logStructured: unknown;
            if (gitLogLimit !== undefined) {
              const history = readGitLogStructured(config, workspace, gitLogLimit);
              logText = history.available
                ? history.commits.map(commit => `${commit.hash} ${commit.date} ${commit.subject}`).join("\n") || "No commits."
                : `Git history is unavailable for this workspace (${history.reason}).`;
              logStructured = history;
            }
            return { statusText, logText, logStructured };
          }
          if (args.include_git_status) {
            const changes = await geminiGitChanges(config, guard, workspace, {
              status: true, diff: false, untrackedMode: "summary", logLimit: gitLogLimit
            });
            const history = gitLogLimit !== undefined ? (changes.log ?? await geminiGitLog(config, workspace, gitLogLimit)) : undefined;
            const logText = history
              ? (history.available
                ? history.commits.map(commit => `${commit.hash} ${commit.date} ${commit.subject}`).join("\n") || "No commits."
                : `Git history is unavailable for this workspace (${history.reason}).`)
              : undefined;
            return { statusText: changes.status, logText, logStructured: history };
          }
          if (gitLogLimit !== undefined) {
            const history = await geminiGitLog(config, workspace, gitLogLimit);
            const logText = history.available
              ? history.commits.map(commit => `${commit.hash} ${commit.date} ${commit.subject}`).join("\n") || "No commits."
              : `Git history is unavailable for this workspace (${history.reason}).`;
            return { logText, logStructured: history };
          }
        } catch { /* Not a git repo */ }
        return {};
      })(),
      (async (): Promise<string | undefined> => {
        if (args.include_tree === false) return undefined;
        const tree = await repoTree(config, guard, workspace, {
          path: ".", maxDepth: limitInt(args.max_depth, 3, 1, 8), maxEntries: limitInt(args.max_files, 500, 1, 3000), includeHidden: false
        });
        return tree.text;
      })(),
      (async () => {
        if (!args.include_inspect) return undefined;
        if (config.analysisEnabled === false) {
          return {
            body: "Repository analysis is disabled.",
            structured: { available: false, reason: "analysis_disabled" }
          };
        }
        const detail = args.include_inspect === "full" ? "full" : "summary";
        const inspected = await runWorkspaceInspection(config, guard, workspace, {
          detail,
          maxFiles: detail === "summary" ? 60 : 150,
          maxSymbols: 200,
          maxRelationships: 300
        });
        return { body: inspected.body, structured: inspected.structured };
      })(),
      (async () => {
        if (!args.read_files?.length) return undefined;
        const normalized: BatchFile[] = args.read_files.map((item: string | BatchFile) =>
          typeof item === "string" ? { path: item } : item
        );
        const batchBudget = Math.min(args.read_max_bytes ?? DEFAULT_OPEN_WORKSPACE_READ_BYTES, config.maxReadBytes);
        return readBatchToolResult(config, guard, workspace, normalized, batchBudget, redactReadPaths);
      })()
    ]);

    if (agentsText !== undefined) sections.push(`## Workspace instructions (AGENTS.md)\n\n${agentsText}`);
    if (gitInfo.statusText !== undefined) sections.push(`## Git status\n\n${gitInfo.statusText}`);
    if (gitInfo.logText !== undefined) sections.push(`## Git log\n\n${gitInfo.logText}`);
    if (treeText !== undefined) sections.push(`## Files\n\n${treeText}`);
    if (inspectResult !== undefined) sections.push(`## Workspace Analysis\n\n${inspectResult.body}`);
    if (readFilesResult !== undefined) sections.push(`## Read files\n\n${readFilesResult.content[0].text}`);

    const skills = args.include_skills ? resolveSkills()?.forScope(workspace).summaries() ?? [] : undefined;
    if (skills?.length) {
      sections.push(`## Published skills\n\n${skills.map(s => `- ${s.name}: ${summarizeSkillDescription(s.description)}`).join("\n")}`);
    }
    sections.push(`Workspace access: ${workspaceCapabilitiesText(capabilities)}`);
    return textResult(sections.join("\n\n"), {
      workspace_id: workspace.id,
      name: path.basename(workspace.root),
      root: workspace.root,
      write_access: capabilities.write.available,
      bash_mode: capabilities.bash.mode,
      capabilities,
      ...(treeText !== undefined && { tree: treeText }),
      ...(agentsText !== undefined && { agents_text: agentsText }),
      ...(gitInfo.statusText !== undefined && { git_status: gitInfo.statusText }),
      ...(gitInfo.logStructured !== undefined && { git_log: gitInfo.logStructured }),
      ...(inspectResult !== undefined && { inspect: inspectResult.structured }),
      ...(readFilesResult !== undefined && {
        read_files: {
          scanned_bytes: readFilesResult.structuredContent.scanned_bytes,
          returned_bytes: readFilesResult.structuredContent.returned_bytes,
          files: readFilesResult.structuredContent.files
        }
      }),
      ...(skills !== undefined && { published_skills: skills })
    });
  });
}
