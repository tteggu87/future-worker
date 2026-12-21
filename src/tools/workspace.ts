import fsp from "node:fs/promises";
import path from "node:path";
import { z } from "zod";
import { inDegreeByPath } from "../analysis/graph.js";
import { DEFAULT_ANALYSIS_LIMITS, inspectWorkspace, type StructuredSearchResult, type WorkspaceAnalysis } from "../analysis/index.js";
import { isWritableGeminiBashWorkspace, workspaceAllowsFullGeminiBash } from "../bashOps.js";
import { checkpointConfigurations } from "../config.js";
import { geminiGitChanges } from "../extensions/geminiWorkspace.js";
import type { PublishedSkills } from "../extensions/skillsCatalog.js";
import { repoTree } from "../fsOps.js";
import { WorkspaceError, type Workspace } from "../guard.js";
import { readBoundedText } from "../readPreview.js";
import { readHint, searchWorkspace } from "../searchOps.js";
import type { WorkspaceProject } from "../workspaceCatalog.js";
import type { CheckpointJournal } from "./checkpoint.js";
import { READ_ONLY_ANNOTATIONS, limitInt, parseBool, textResult,
  type RegisterTool, type WorkspaceIdSchema, type WorkspaceToolContext } from "./contracts.js";
import { workspaceWriteRestriction } from "./files.js";

const SKILL_FILE_LIST_TEXT_MAX_BYTES = 16_000;
const SKILL_DESCRIPTION_SUMMARY_MAX_CHARS = 180;

function summarizeSkillDescription(description: string, maxChars = SKILL_DESCRIPTION_SUMMARY_MAX_CHARS): string {
  const normalized = description.replace(/\s+/gu, " ").trim();
  const points = Array.from(normalized);
  if (points.length <= maxChars) return normalized;
  const slice = points.slice(0, maxChars - 1).join("");
  const lastSpace = slice.lastIndexOf(" ");
  const clipped = lastSpace >= Math.floor(maxChars * 0.6) ? slice.slice(0, lastSpace) : slice;
  return `${clipped.replace(/[,;:\s-]+$/u, "")}…`;
}

function supportingFilesText(files: Array<{ path: string; size: number; digest: string }>): string {
  const supporting = files.filter((file) => file.path !== "SKILL.md");
  const lines: string[] = [];
  let bytes = 0;
  for (const file of supporting) {
    const line = `- \`${file.path}\` (${file.size} bytes, \`${file.digest}\`)`;
    bytes += Buffer.byteLength(line) + 1;
    if (bytes > SKILL_FILE_LIST_TEXT_MAX_BYTES) break;
    lines.push(line);
  }
  const omitted = supporting.length - lines.length;
  if (omitted > 0) lines.push(`Additional files in structuredContent.files: ${omitted}.`);
  return `\n\n## Supporting files\n\n${lines.join("\n") || "No supporting files."}`;
}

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

function analysisTextLabel(value: string): string {
  return value.replace(/[\p{Cc}\p{Zl}\p{Zp}`<>]/gu,
    (character) => `\\u${character.charCodeAt(0).toString(16).padStart(4, "0")}`);
}

const STRUCTURED_SEARCH_SUMMARY_MAX_BYTES = 1800;
const STRUCTURED_SEARCH_VIEW_MAX_BYTES = 6 * 1024;
const STRUCTURED_SEARCH_GROUP_LABELS = [
  ["definitions", "Definitions"],
  ["references", "References"],
  ["tests", "Tests"],
  ["configuration", "Configuration"],
  ["documentation", "Documentation"],
  ["other", "Other"]
] as const;

function boundedSearchLines(lines: string[], maxBytes: number): string[] {
  const bounded: string[] = [];
  let usedBytes = 0;
  for (const line of lines) {
    const lineBytes = Buffer.byteLength(line, "utf8") + (bounded.length ? 1 : 0);
    if (usedBytes + lineBytes > maxBytes) {
      const remaining = maxBytes - usedBytes - (bounded.length ? 1 : 0) - Buffer.byteLength("…");
      if (remaining > 0) {
        const prefix = new TextDecoder().decode(Buffer.from(line).subarray(0, remaining), { stream: true });
        bounded.push(prefix + "…");
      }
      break;
    }
    bounded.push(line);
    usedBytes += lineBytes;
  }
  return bounded;
}

function structuredSearchText(analysis: StructuredSearchResult, grouped: boolean): string {
  const statusLabels = {
    ok: "",
    partial: " (partial)",
    lexical_fallback: " (lexical fallback, lexical results only)",
    disabled: " (disabled, lexical results only)",
    error: " (error, lexical results only)"
  };
  const header = [`Analysis — ${analysis.intent}${statusLabels[analysis.status]}`];
  const groups = STRUCTURED_SEARCH_GROUP_LABELS.filter(([key]) => analysis.groups[key].length);
  const maxBytes = grouped ? STRUCTURED_SEARCH_VIEW_MAX_BYTES : STRUCTURED_SEARCH_SUMMARY_MAX_BYTES;
  const warnings = boundedSearchLines(
    [...new Set([...analysis.warnings, ...analysis.coverage.warnings].filter(Boolean))]
      .map(warning => `Warning — ${analysisTextLabel(warning)}`),
    Math.floor(maxBytes / 3)
  );
  const footer = grouped ? [...warnings, readHint(analysis.matches).trim()] : warnings;
  if (groups.length) {
    header.push(`Returned — ${groups.map(([key, label]) => `${analysis.groups[key].length} ${label.toLowerCase()}`).join(", ")}`);
  } else if (analysis.status === "ok" || analysis.status === "partial") {
    header.push("Returned — no structured matches");
  }
  const groupBudget = Math.floor((maxBytes - Buffer.byteLength([...header, ...footer].join("\n")) - groups.length) / Math.max(1, groups.length));
  const sections = groups.flatMap(([key, label]) => {
    const items = analysis.groups[key];
    const location = (item: StructuredSearchResult["matches"][number]) =>
      `${analysisTextLabel(item.path)}:${item.line}`;
    const inference = (item: StructuredSearchResult["matches"][number]) => item.confidence === "inferred" ? " (inferred)" : "";
    return grouped
      ? boundedSearchLines([label, ...items.map(item => `${location(item)}:${inference(item)} ${analysisTextLabel(item.text.trim())}`)], groupBudget)
      : boundedSearchLines([`${label} — ${items.slice(0, 2).map(item => location(item) + inference(item)).join(", ")}`], groupBudget);
  });
  return [...header, ...sections, ...footer].join("\n");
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

export interface WorkspaceToolOptions {
  projects: readonly WorkspaceProject[];
  readWorkspaceId: WorkspaceIdSchema;
  mutationWorkspaceId: WorkspaceIdSchema;
  publishedSkills?: PublishedSkills;
  getPublishedSkills?: () => PublishedSkills;
  checkpointStore?: CheckpointJournal;
  visualQaAvailable?: (workspace: Workspace) => boolean;
  debateCapability?: (workspace: Workspace) => { enabled: boolean; available: boolean };
  codexTaskCapability?: (workspace: Workspace) => Promise<{ enabled: boolean; available: boolean; default_model?: string; default_reasoning_effort?: string }>;
  validationCapability?: (workspace: Workspace) => { enabled: boolean; available: boolean; presets: Array<{ id: string }> };
  hasTool(name: string): boolean;
}

export function registerWorkspaceTools(
  register: RegisterTool, { config, guard, workspaces }: WorkspaceToolContext, options: WorkspaceToolOptions
): void {
  const { projects, readWorkspaceId, mutationWorkspaceId, publishedSkills, getPublishedSkills, checkpointStore,
    visualQaAvailable, debateCapability, codexTaskCapability, validationCapability, hasTool } = options;
  const resolveSkills = (): PublishedSkills | undefined => getPublishedSkills ? getPublishedSkills() : publishedSkills;

  async function workspaceCapabilities(workspace: Workspace) {
    const denied = workspaceWriteRestriction(config, workspace, checkpointStore);
    const writeEnabled = config.writeMode === "workspace" && denied !== "workspace_read_only";
    const writeAvailable = writeEnabled && denied === undefined && hasTool("write");
    const checkpointEnabled = checkpointConfigurations(config).some(({ root }) => root === workspace.root);
    const checkpointAvailable = writeAvailable && checkpointStore?.appliesTo(workspace) === true;
    const bashMode = !hasTool("bash") ? "off"
      : config.bashMode === "full" && isWritableGeminiBashWorkspace(config, workspace) ? "full"
      : config.geminiBashFullRoots?.length && workspaceAllowsFullGeminiBash(config, workspace) ? "full"
      : config.bashMode === "safe" ? "safe" : "off";
    const debate = debateCapability ? debateCapability(workspace) : { enabled: false, available: false };
    const codexTask = codexTaskCapability && writeAvailable ? await codexTaskCapability(workspace) : undefined;
    const validation = validationCapability ? validationCapability(workspace) : { enabled: false, available: false, presets: [] };
    const visualQa = visualQaAvailable
      ? { enabled: true, available: hasTool("visual_qa") && visualQaAvailable(workspace) }
      : undefined;
    const skills = config.skillCatalogFile
      ? resolveSkills()?.forWorkspace(workspace).summaries().map(({ name }) => name) ?? []
      : undefined;
    return {
      write: { enabled: writeEnabled, available: writeAvailable, ...(denied ? { reason: denied } : {}) },
      bash: { mode: bashMode },
      checkpoint: {
        enabled: checkpointEnabled,
        available: checkpointAvailable,
        restore_available: checkpointAvailable && hasTool("checkpoint"),
        apply_available: checkpointAvailable && hasTool("checkpoint") && config.geminiCheckpointRestoreRoots?.includes(workspace.root) === true
      },
      debate,
      ...(codexTask && { codex_task: codexTask }),
      validation,
      ...(visualQa && { visual_qa: visualQa }),
      ...(skills && { skills })
    };
  }

  function workspaceCapabilitiesText(capabilities: Awaited<ReturnType<typeof workspaceCapabilities>>): string {
    const label = ({ enabled, available }: { enabled: boolean; available: boolean }) => available ? "available" : enabled ? "unavailable" : "off";
    const presets = capabilities.validation.presets.map(({ id }) => id).join(", ");
    const write = capabilities.write.available ? "read/write" : "read-only";
    const worker = capabilities.codex_task;
    const workerDefaults = worker?.default_model ? ` (${worker.default_model}, ${worker.default_reasoning_effort})` : "";
    return [
      write,
      `Bash ${capabilities.bash.mode}`,
      `checkpoint recording ${label(capabilities.checkpoint)}`,
      capabilities.debate.enabled && `debate ${label(capabilities.debate)}`,
      worker?.enabled && `Codex implementation ${label(worker)}${workerDefaults}`,
      capabilities.validation.enabled && `validation ${label(capabilities.validation)}${presets ? ` (${presets})` : ""}`,
      capabilities.visual_qa && `visual QA ${label(capabilities.visual_qa)}`,
      capabilities.skills?.length && `published skills ${capabilities.skills.join(", ")}`
    ].filter(Boolean).join(" · ");
  }

  register("list_workspaces", {
    title: "List Workspaces",
    description: "List allowed projects with aliases, workspace IDs, and permissions. Use a project alias or workspace ID with open_workspace.",
    inputSchema: {},
    annotations: READ_ONLY_ANNOTATIONS
  }, async () => {
    const availableRoots = await Promise.all(projects.map(async (project) => {
      const capabilities = await workspaceCapabilities({ id: project.workspace_id, root: project.root, openedAt: "" });
      return {
        ...project,
        write_access: capabilities.write.available,
        bash_mode: capabilities.bash.mode,
        capabilities
      };
    }));
    const available = availableRoots.map(({ name, alias, root, workspace_id, capabilities }) =>
      `- ${name}${alias ? ` (${alias})` : ""}: ${workspace_id} — ${root} · ${workspaceCapabilitiesText(capabilities)}`
    ).join("\n");
    return textResult(`Available projects (select with open_workspace):\n${available}`, {
      available_roots: availableRoots,
      count: availableRoots.length
    });
  });

  register("open_workspace", {
    title: "Open Workspace",
    description: "Open an allowed project by alias, workspace ID, or root/path. Use the returned workspace_id in subsequent project calls.",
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
      include_git_status: z.boolean().optional().describe("Include the bounded Git status.")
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
    let agentsText: string | undefined;
    if (args.include_agents) {
      try {
        const resolved = guard.resolve(workspace, "AGENTS.md");
        const stat = await fsp.stat(resolved.absPath);
        if (stat.isFile() && stat.size <= 8192) {
          agentsText = (await readBoundedText(guard, workspace, resolved.absPath, resolved.relPath, 8192)).text;
          sections.push(`## Workspace instructions (AGENTS.md)\n\n${agentsText}`);
        }
      } catch { /* No AGENTS.md or unreadable */ }
    }
    let gitStatusText: string | undefined;
    if (args.include_git_status && process.platform !== "win32") {
      try {
        const changes = await geminiGitChanges(config, guard, workspace, { status: true, diff: false, untrackedMode: "summary" });
        gitStatusText = changes.status;
        sections.push(`## Git status\n\n${gitStatusText}`);
      } catch { /* Not a git repo */ }
    }
    let treeText: string | undefined;
    if (args.include_tree !== false) {
      const tree = await repoTree(config, guard, workspace, {
        path: ".", maxDepth: limitInt(args.max_depth, 3, 1, 8), maxEntries: limitInt(args.max_files, 500, 1, 3000), includeHidden: false
      });
      treeText = tree.text;
      sections.push(`## Files\n\n${treeText}`);
    }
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
      ...(gitStatusText !== undefined && { git_status: gitStatusText }),
      ...(skills !== undefined && { published_skills: skills })
    });
  });

  if (config.analysisEnabled !== false) {
    register("inspect_workspace", {
      title: "Inspect Workspace",
      description: "Build a bounded repository map with languages, project types, entrypoints, areas, symbols, relationships, and coverage warnings. Use detail='summary' for a fast, low-token repo overview on large repositories before drilling into a path.",
      inputSchema: {
        workspace_id: mutationWorkspaceId,
        path: z.string().optional().describe("Optional workspace-relative file or subtree to analyze. Default: entire workspace."),
        detail: z.enum(["summary", "full"]).optional().describe("Use 'summary' to skip symbol/relationship extraction for a fast, low-token overview. Defaults to 'full'."),
        max_files: z.number().int().min(1).max(100000).optional().describe("Maximum returned file records. Default: 100 in summary mode, 300 in full mode."),
        include_symbols: z.boolean().optional().describe("Include symbols in the structured result and text examples. Default: false in summary mode, true in full mode."),
        include_relationships: z.boolean().optional().describe("Include relationships in the structured result and text examples. Default: false in summary mode, true in full mode."),
        max_symbols: z.number().int().min(1).max(100000).optional().describe("Maximum returned symbols."),
        max_relationships: z.number().int().min(1).max(250000).optional().describe("Maximum returned relationships.")
      },
      annotations: READ_ONLY_ANNOTATIONS
    }, async (args) => {
      const workspace = workspaces.getWorkspace(args.workspace_id);
      const summaryMode = args.detail === "summary";
      const includeSymbols = args.include_symbols ?? !summaryMode;
      const includeRelationships = args.include_relationships ?? !summaryMode;
      const result = await inspectWorkspace(config, guard, workspace, {
        path: args.path,
        includeSymbols,
        includeRelationships
      });
      const limits = config.analysisLimits ?? DEFAULT_ANALYSIS_LIMITS;
      const fileLimit = limitInt(args.max_files, summaryMode ? 100 : 300, 1, limits.maxInventoryFiles);
      const symbolLimit = limitInt(args.max_symbols, 500, 1, limits.maxSymbols);
      const relationshipLimit = limitInt(args.max_relationships, 800, 1, limits.maxRelationships);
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
      const text = [
        "# Workspace Analysis", "",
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
      ].join("\n");
      return textResult(text, {
        schema_version: 1, workspace_id: workspace.id, root: workspace.root, path: result.scope,
        languages: result.languages, project_types: result.projectTypes, entrypoints: result.entrypoints,
        important_files: result.importantFiles, areas: result.areas, files, symbols, relationships,
        coverage: result.coverage, warnings: outputWarnings, output_limited: outputLimited,
        returned: { files: files.length, symbols: symbols.length, relationships: relationships.length },
        cache: result.cache
      });
    });
  }

  register("tree", {
    title: "File Tree",
    description: "List files and directories inside the workspace, excluding blocked paths.",
    inputSchema: {
      workspace_id: readWorkspaceId,
      path: z.string().optional().describe("Directory relative to workspace root. Default: ."),
      max_depth: z.number().int().min(1).max(12).optional().describe("Maximum depth. Default: 4."),
      include_hidden: z.boolean().optional().describe("Include dotfiles/dotfolders that are not blocked. Default: false."),
      include_ignored: z.boolean().optional().describe("Include generated files, worktrees, and caches. Default: false."),
      max_entries: z.number().int().min(1).max(3000).optional().describe("Maximum entries. Default: 800.")
    },
    annotations: READ_ONLY_ANNOTATIONS
  }, async (args) => {
    const workspace = workspaces.getWorkspace(args.workspace_id);
    const result = await repoTree(config, guard, workspace, {
      path: args.path ?? ".",
      maxDepth: limitInt(args.max_depth, 4, 1, 12),
      includeHidden: parseBool(args.include_hidden, false),
      includeIgnored: parseBool(args.include_ignored, false),
      maxEntries: limitInt(args.max_entries, 800, 1, 3000)
    });
    return textResult(result.text, { workspace_id: workspace.id, root: workspace.root, ...result });
  });

  register("search", {
    title: "Search Files",
    description: "Search text, regex (with ripgrep), or structured symbol/reference/impact queries in workspace files.",
    inputSchema: {
      workspace_id: readWorkspaceId,
      query: z.string().min(1).max(1024).describe("Text or regex to search for."),
      regex: z.boolean().optional().describe("Treat query as a bounded regular expression using ripgrep. Default: false."),
      path: z.string().optional().describe("Directory or file relative to workspace root. Default: ."),
      root: z.string().optional().describe("Alias for path."),
      glob: z.string().max(256).optional().describe("Optional glob, for example src/**/*.ts."),
      include_hidden: z.boolean().optional().describe("Include hidden files that are not blocked. Default: false."),
      include_ignored: z.boolean().optional().describe("Include generated and cache files skipped by exploration."),
      max_results: z.number().int().min(1).max(2000).optional().describe("Maximum results."),
      intent: z.enum(["auto", "text", "symbol", "references", "impact"]).optional().describe("Optional structured search intent."),
      symbol: z.string().optional().describe("Optional symbol query. Uses repository analysis and overrides query text."),
      include_tests: z.boolean().optional().describe("Include related tests in structured results. Default: false.")
    },
    annotations: READ_ONLY_ANNOTATIONS
  }, async (args) => {
    const workspace = workspaces.getWorkspace(args.workspace_id);
    const maxSearchResults = config.maxSearchResults ?? 200;
    const result = await searchWorkspace(config, guard, workspace, {
      query: args.query,
      regex: parseBool(args.regex, false),
      root: args.path ?? args.root ?? ".",
      glob: args.glob,
      includeHidden: parseBool(args.include_hidden, false),
      includeIgnored: parseBool(args.include_ignored, false),
      maxResults: limitInt(args.max_results, maxSearchResults, 1, maxSearchResults),
      intent: args.intent,
      symbol: args.symbol,
      includeTests: args.include_tests === undefined ? undefined : parseBool(args.include_tests, false)
    });
    const structured: Record<string, unknown> = {
      workspace_id: workspace.id, root: workspace.root, matches: result.matches,
      truncated: result.truncated, used: result.used
    };
    if (result.coverage) structured.coverage = result.coverage;
    if (result.analysis) structured.analysis = result.analysis;
    let text = result.text;
    if (result.analysis) {
      const grouped = result.analysis.status === "ok" && result.analysis.matches.length > 0 &&
        !args.glob && !parseBool(args.include_hidden, false) && !parseBool(args.include_ignored, false);
      const analysisText = structuredSearchText(result.analysis, grouped);
      text = grouped ? analysisText : `${result.text}\n\n${analysisText}`;
    }
    return textResult(text, structured);
  });

  if ((config.skillCatalogFile || config.skillsDir) && (getPublishedSkills || publishedSkills)) {
    register("load_skill", {
      title: "Load Skill",
      description: "List available skills or load a skill and its supporting files by name when explicitly requested. Omit workspace_id for global skills.",
      inputSchema: {
        workspace_id: z.string().min(1).optional().describe("Optional workspace ID from list_workspaces. Omit for global skills."),
        name: z.string().min(1).max(128).optional().describe("Skill name (exact or partial). Omit to list available skills."),
        subpath: z.string().min(1).max(512).optional().describe("Exact relative supporting file path. Defaults to SKILL.md."),
        list_files: z.boolean().optional().describe("Include the skill supporting file manifest."),
        max_bytes: z.number().int().min(1000).max(100_000).optional().describe("Maximum bytes to return. Default: 40000.")
      },
      annotations: READ_ONLY_ANNOTATIONS
    }, (args) => {
      const workspace = args.workspace_id !== undefined
        ? workspaces.getWorkspace(args.workspace_id)
        : !workspaces.requiresWorkspaceId()
          ? workspaces.getWorkspace(undefined)
          : undefined;
      const skills = resolveSkills()!;
      if (!args.name) {
        const list = skills.forScope(workspace).summaries();
        const rawWarnings = skills.warnings;
        const maxWarnings = 20;
        const sanitizeWarning = (value: string, maxChars: number) =>
          summarizeSkillDescription(value.replace(/[\p{Cc}\p{Zl}\p{Zp}`]/gu, " "), maxChars);
        const warnings = rawWarnings.slice(0, maxWarnings).map(({ directory, reason }) => ({
          directory: sanitizeWarning(directory, 80),
          reason: sanitizeWarning(reason, 160)
        }));
        const skillsText = list.map(s => `- ${s.name} [${s.scope}]: ${summarizeSkillDescription(s.description)}`).join("\n") || "No skills available.";
        const warningsText = warnings.length
          ? `\n\n## Skipped skills (${rawWarnings.length})\n${warnings.map(w => `- ${w.directory}: ${w.reason}`).join("\n")}` +
            (rawWarnings.length > maxWarnings ? `\n- ... and ${rawWarnings.length - maxWarnings} more.` : "")
          : "";
        return textResult(
          `${skillsText}${warningsText}`,
          {
            ...(workspace ? { workspace_id: workspace.id } : {}),
            skills: list,
            ...(warnings.length ? { warnings } : {})
          }
        );
      }
      const loaded = skills.load(workspace, {
        name: args.name, subpath: args.subpath, listFiles: args.list_files, maxBytes: limitInt(args.max_bytes, 40_000, 1000, 100_000)
      });
      const fuzzyHeader = loaded.match_kind === "fuzzy"
        ? `[Resolved "${loaded.requested_name}" -> "${loaded.skill.name}" (${loaded.skill.source})]\n\n`
        : "";
      const filesText = loaded.files ? supportingFilesText(loaded.files) : "";
      const bashIsFull = hasTool("bash") && (
        config.bashMode === "full" ||
        (workspace ? workspaceAllowsFullGeminiBash(config, workspace) : Boolean(config.geminiBashFullRoots?.length))
      );
      const scriptsHint = loaded.skill.source === "global" && loaded.skill.has_scripts && bashIsFull
        ? `\n\nSkill scripts root: "$FW_SKILLS_DIR/${loaded.skill.directory}"`
        : "";
      return textResult(`${fuzzyHeader}${loaded.text}${filesText}${scriptsHint}`, {
        ...(workspace ? { workspace_id: workspace.id } : {}),
        ...loaded
      });
    });
  }
}
