import { z } from "zod";
import { isWritableGeminiBashWorkspace } from "../bashOps.js";
import { checkpointConfigurations } from "../config.js";
import type { PublishedSkills } from "../extensions/skillsCatalog.js";
import { repoTree } from "../fsOps.js";
import type { Workspace } from "../guard.js";
import type { WorkspaceProject } from "../workspaceCatalog.js";
import type { CheckpointJournal } from "./checkpoint.js";
import { READ_ONLY_ANNOTATIONS, limitInt, parseBool, textResult,
  type RegisterTool, type WorkspaceIdSchema, type WorkspaceToolContext } from "./contracts.js";
import { workspaceWriteRestriction } from "./files.js";
import { registerOpenWorkspaceTool, runWorkspaceInspection } from "./workspaceOpen.js";
import { registerSearchTool } from "./workspaceSearch.js";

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

  registerOpenWorkspaceTool(register, { config, guard, workspaces }, {
    projects,
    resolveSkills,
    summarizeSkillDescription,
    workspaceCapabilities,
    workspaceCapabilitiesText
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
      const inspected = await runWorkspaceInspection(config, guard, workspace, {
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

  registerSearchTool(register, { config, guard, workspaces }, readWorkspaceId);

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
      const bashIsFull = hasTool("bash") && config.bashMode === "full";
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
