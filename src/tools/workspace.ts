import fsp from "node:fs/promises";
import path from "node:path";
import { z } from "zod";
import { inDegreeByPath } from "../analysis/graph.js";
import { DEFAULT_ANALYSIS_LIMITS, inspectWorkspace, type StructuredSearchResult, type WorkspaceAnalysis } from "../analysis/index.js";
import { isWritableGeminiBashWorkspace, workspaceAllowsFullGeminiBash } from "../bashOps.js";
import { checkpointConfigurations, readScanLimit } from "../config.js";
import { geminiGitChanges, geminiGitLog } from "../extensions/geminiWorkspace.js";
import type { PublishedSkills } from "../extensions/skillsCatalog.js";
import { fileDigest, readFileImage } from "../fileImages.js";
import { repoTree } from "../fsOps.js";
import { readGitLogStructured, readGitReviewStatus } from "../gitOps.js";
import { WorkspaceError, type Workspace } from "../guard.js";
import { pathRedactions, redactPathsInText } from "../pathLabels.js";
import { readBoundedText } from "../readPreview.js";
import { readHint, searchWorkspace } from "../searchOps.js";
import type { WorkspaceProject } from "../workspaceCatalog.js";
import { batchReadFile, readBatchToolResult, type BatchFile } from "./batchRead.js";
import type { CheckpointJournal } from "./checkpoint.js";
import { READ_ONLY_ANNOTATIONS, limitInt, parseBool, textResult,
  type RegisterTool, type WorkspaceIdSchema, type WorkspaceToolContext } from "./contracts.js";
import { workspaceWriteRestriction } from "./files.js";

const SKILL_FILE_LIST_TEXT_MAX_BYTES = 16_000;
const SKILL_DESCRIPTION_SUMMARY_MAX_CHARS = 180;
const MAX_OPEN_WORKSPACE_READ_FILES = 16;
const DEFAULT_OPEN_WORKSPACE_READ_BYTES = 32_000;
const MAX_SEARCH_QUERIES = 5;
const MAX_SEARCH_SHA256_FILES = 8;
const MAX_SEARCH_SHA256_TOTAL_BYTES = 16 * 1024 * 1024;

function detectLineEnding(data: Buffer): "LF" | "CRLF" | "mixed" | "none" {
  let crlf = 0;
  let lf = 0;
  for (let i = 0; i < data.length; i += 1) {
    if (data[i] === 0x0a) {
      if (i > 0 && data[i - 1] === 0x0d) crlf += 1;
      else lf += 1;
    }
  }
  if (crlf && lf) return "mixed";
  if (crlf) return "CRLF";
  if (lf) return "LF";
  return "none";
}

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
    const writeAvailable = writeEnabled && denied === undefined && hasTool("apply_patch");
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

  async function runWorkspaceInspection(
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

  async function collectMatchedFileDigests(workspace: Workspace, matchedPaths: readonly string[]) {
    const unique: string[] = [];
    const seen = new Set<string>();
    for (const rel of matchedPaths) {
      if (!rel || seen.has(rel)) continue;
      seen.add(rel);
      unique.push(rel);
    }
    const selected = unique.slice(0, MAX_SEARCH_SHA256_FILES);
    const omitted = Math.max(0, unique.length - selected.length);
    const fileByteLimit = config.maxReadScanBytes ?? readScanLimit();
    let remaining = MAX_SEARCH_SHA256_TOTAL_BYTES;
    const fileSha256: Record<string, string> = {};
    const fileMetadata: Array<{ path: string; sha256: string; bytes: number; line_ending: "LF" | "CRLF" | "mixed" | "none" }> = [];
    for (const rel of selected) {
      if (remaining <= 0) break;
      try {
        const resolved = guard.resolve(workspace, rel);
        const image = await readFileImage(resolved.absPath, Math.min(fileByteLimit, remaining), rel);
        if (!image || image.data.includes(0)) continue;
        remaining -= image.data.length;
        const digest = fileDigest(image.data);
        const lineEnding = detectLineEnding(image.data);
        fileSha256[rel] = digest;
        fileMetadata.push({ path: rel, sha256: digest, bytes: image.data.length, line_ending: lineEnding });
      } catch {
        // Skip files that disappeared, exceed scan limits, or cannot be verified safely.
      }
    }
    const lines = fileMetadata.map(item => `- ${item.path}: ${item.sha256} (${item.line_ending}, ${item.bytes} bytes)`);
    if (omitted > 0) lines.push(`(${omitted} additional matched file${omitted === 1 ? "" : "s"} omitted from SHA-256 summary.)`);
    const textSection = lines.length ? `## File SHA-256\n${lines.join("\n")}` : "";
    return {
      file_sha256: fileSha256,
      file_metadata: fileMetadata,
      ...(omitted > 0 ? { file_sha256_omitted: omitted } : {}),
      textSection
    };
  }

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
        const inspected = await runWorkspaceInspection(workspace, {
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
      const inspected = await runWorkspaceInspection(workspace, {
        path: args.path,
        detail: args.detail,
        maxFiles: args.max_files,
        includeSymbols: args.include_symbols,
        includeRelationships: args.include_relationships,
        maxSymbols: args.max_symbols,
        maxRelationships: args.max_relationships
      });
      return textResult(inspected.text, inspected.structured);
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
    description: "Search text, regex (with ripgrep), or structured symbol/reference/impact queries in workspace files. Pass query for a single search or queries (1 to 5 items) for a multi-query batch; pass include_sha256=true to also return full-file SHA-256 digests for up to 8 matched files.",
    inputSchema: {
      workspace_id: readWorkspaceId,
      query: z.string().min(1).max(1024).optional().describe("Text or regex to search for. Provide either query or queries (or symbol)."),
      queries: z.array(z.string().min(1).max(1024)).min(1).max(MAX_SEARCH_QUERIES).optional()
        .describe("Run 1 to 5 searches in one call sharing scope and options. Use instead of query."),
      regex: z.boolean().optional().describe("Treat query/queries as bounded regular expressions using ripgrep. Default: false."),
      path: z.string().optional().describe("Directory or file relative to workspace root. Default: ."),
      root: z.string().optional().describe("Alias for path."),
      glob: z.string().max(256).optional().describe("Optional glob, for example src/**/*.ts."),
      include_hidden: z.boolean().optional().describe("Include hidden files that are not blocked. Default: false."),
      include_ignored: z.boolean().optional().describe("Include generated and cache files skipped by exploration."),
      max_results: z.number().int().min(1).max(2000).optional().describe("Maximum results (per query when using queries)."),
      intent: z.enum(["auto", "text", "symbol", "references", "impact"]).optional().describe("Optional structured search intent."),
      symbol: z.string().optional().describe("Optional symbol query. Uses repository analysis and overrides query text."),
      include_tests: z.boolean().optional().describe("Include related tests in structured results. Default: false."),
      include_sha256: z.boolean().optional().describe("Include full-file SHA-256 digests and line endings for up to 8 distinct matched files. Default: false.")
    },
    annotations: READ_ONLY_ANNOTATIONS
  }, async (args) => {
    if (args.symbol !== undefined && args.queries !== undefined) {
      throw new WorkspaceError("Use either symbol or queries, not both.");
    }
    if (args.symbol === undefined && (args.query === undefined) === (args.queries === undefined)) {
      throw new WorkspaceError("Provide either query or queries (or symbol).");
    }
    const workspace = workspaces.getWorkspace(args.workspace_id);
    const maxSearchResults = config.maxSearchResults ?? 200;
    const includeSha256 = parseBool(args.include_sha256, false);
    const sharedFilters = {
      regex: parseBool(args.regex, false),
      root: args.path ?? args.root ?? ".",
      glob: args.glob,
      includeHidden: parseBool(args.include_hidden, false),
      includeIgnored: parseBool(args.include_ignored, false),
      intent: args.intent,
      includeTests: args.include_tests === undefined ? undefined : parseBool(args.include_tests, false)
    };
    const renderOne = (result: Awaited<ReturnType<typeof searchWorkspace>>) => {
      const grouped = Boolean(
        result.analysis &&
        result.analysis.status === "ok" &&
        result.analysis.matches.length > 0 &&
        !args.glob &&
        !sharedFilters.includeHidden &&
        !sharedFilters.includeIgnored
      );
      let text = result.text;
      if (result.analysis) {
        const analysisText = structuredSearchText(result.analysis, grouped);
        text = grouped ? analysisText : `${result.text}\n\n${analysisText}`;
      }
      const matchedPaths = (grouped && result.analysis ? result.analysis.matches : result.matches).map(m => m.path);
      return { text, grouped, matchedPaths };
    };

    if (args.queries !== undefined) {
      const queryList: string[] = args.queries;
      const defaultPerQuery = Math.max(10, Math.floor(maxSearchResults / queryList.length));
      const perQueryMax = limitInt(args.max_results, defaultPerQuery, 1, maxSearchResults);
      const perQueryResults: Array<Record<string, unknown>> = [];
      const sections: string[] = [];
      const allMatchedPaths: string[] = [];
      let remainingBytes = config.maxOutputBytes;
      let anyTruncated = false;

      // Run sequentially so multi-query regex batches never contend on guardedRipgrep's concurrency cap.
      for (const [index, q] of queryList.entries()) {
        const result = await searchWorkspace(config, guard, workspace, {
          ...sharedFilters,
          query: q,
          maxResults: perQueryMax
        });
        const rendered = renderOne(result);
        allMatchedPaths.push(...rendered.matchedPaths);
        anyTruncated ||= result.truncated;
        const entry: Record<string, unknown> = {
          query: q,
          matches: result.matches,
          truncated: result.truncated,
          used: result.used
        };
        if (result.coverage) entry.coverage = result.coverage;
        if (result.analysis) entry.analysis = result.analysis;
        perQueryResults.push(entry);

        const header = `## Query ${index + 1}: ${analysisTextLabel(q)}`;
        const share = Math.max(512, Math.floor(remainingBytes / (queryList.length - index)));
        const sectionBody = boundedSearchLines(rendered.text.split("\n"), share).join("\n");
        const section = `${header}\n${sectionBody}`;
        remainingBytes = Math.max(0, remainingBytes - Buffer.byteLength(section, "utf8") - 2);
        sections.push(section);
      }

      const structured: Record<string, unknown> = {
        workspace_id: workspace.id,
        root: workspace.root,
        queries: perQueryResults,
        truncated: anyTruncated
      };
      let text = sections.join("\n\n");
      if (includeSha256) {
        const digests = await collectMatchedFileDigests(workspace, allMatchedPaths);
        structured.file_sha256 = digests.file_sha256;
        structured.file_metadata = digests.file_metadata;
        if (digests.file_sha256_omitted !== undefined) structured.file_sha256_omitted = digests.file_sha256_omitted;
        if (digests.textSection) text += `\n\n${digests.textSection}`;
      }
      return textResult(text, structured);
    }

    const result = await searchWorkspace(config, guard, workspace, {
      ...sharedFilters,
      query: args.query ?? "",
      symbol: args.symbol,
      maxResults: limitInt(args.max_results, maxSearchResults, 1, maxSearchResults)
    });
    const structured: Record<string, unknown> = {
      workspace_id: workspace.id, root: workspace.root, matches: result.matches,
      truncated: result.truncated, used: result.used
    };
    if (result.coverage) structured.coverage = result.coverage;
    if (result.analysis) structured.analysis = result.analysis;
    const rendered = renderOne(result);
    let text = rendered.text;
    if (includeSha256) {
      const digests = await collectMatchedFileDigests(workspace, rendered.matchedPaths);
      structured.file_sha256 = digests.file_sha256;
      structured.file_metadata = digests.file_metadata;
      if (digests.file_sha256_omitted !== undefined) structured.file_sha256_omitted = digests.file_sha256_omitted;
      if (digests.textSection) text += `\n\n${digests.textSection}`;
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
