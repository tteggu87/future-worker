import path from "node:path";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import metadata from "../package.json" with { type: "json" };
import { DEFAULT_ANALYSIS_LIMITS } from "./analysis/types.js";
import { readScanLimit, DEFAULT_BLOCKED_GLOBS, MAX_BASH_TIMEOUT_MS, type BashMode, type CheckpointConfig, type WorkspaceConfig } from "./config.js";
import { createWorkspaceCheckpoints } from "./extensions/checkpoint.js";
import type { GeminiCodexDebate } from "./extensions/geminiCodexDebate.js";
import type { GeminiCodexTasks } from "./extensions/geminiCodexTasks.js";
import type { GeminiJobs } from "./extensions/geminiJobs.js";
import { loadPublishedSkills } from "./extensions/skillsCatalog.js";
import { PathGuard, WorkspaceError, WorkspaceManager, sharedGeminiBlockedGlobs, type WorkspaceRegistry } from "./guard.js";
import { pathRedactions, redactPathsDeep, redactPathsInText } from "./pathLabels.js";
import { redactSensitiveText, redactStructured } from "./redact.js";
import { registerBashTool, type BashTerminationObserver } from "./tools/bash.js";
import { boundTaggedBatchRead } from "./tools/batchRead.js";
import { registerCheckpointTools, type CheckpointJournal } from "./tools/checkpoint.js";
import { registerCodexTaskTools } from "./tools/codexTasks.js";
import type { RegisterTool, ToolHandler } from "./tools/contracts.js";
import { registerGeminiDebateTools } from "./tools/debate.js";
import { registerFileMutationTools, registerReadTool } from "./tools/files.js";
import { registerGeminiJobTools, registerGeminiReviewApplyTool } from "./tools/geminiJobs.js";
import { registerGitTools } from "./tools/git.js";
import { registerImageTools } from "./tools/images.js";
import { registerVisualQaTools } from "./tools/visualQa.js";
import { registerWorkspaceTools } from "./tools/workspace.js";
import type { DriveResult } from "./visualDrive.js";
import type { createVisualQa } from "./visualQa.js";
import type { VisualQa } from "./visualQa/runner.js";
import { workspaceProjects, type WorkspaceCatalogEntry } from "./workspaceCatalog.js";

export interface ServerOptions {
  root: string;
  roots?: readonly string[];
  requireWorkspaceId?: boolean;
  workspaceCatalog?: readonly WorkspaceCatalogEntry[];
  write: boolean;
  writableRoots?: readonly string[];
  bashMode?: BashMode;
  bashFull: boolean;
  bashFullRoots?: readonly string[];
  maxBashTimeoutMs?: number;
  images: boolean;
  analysisEnabled?: boolean;
  checkpoints?: readonly CheckpointConfig[];
  checkpointRestoreRoots?: readonly string[];
  checkpointStore?: CheckpointJournal;
  skillCatalogFile?: string;
  skillsDir?: string;
  workspaceRegistry?: WorkspaceRegistry;
  requestSignal?: AbortSignal;
  recordBashTermination?: BashTerminationObserver;
  visualQa?: ReturnType<typeof createVisualQa>;
  visualQaRunner?: VisualQa;
  visualQaRoots?: readonly string[];
  codexDebate?: GeminiCodexDebate;
  codexTasks?: GeminiCodexTasks;
  vmJobs?: GeminiJobs;
  allowGuestCommand?: boolean;
  hasExternalJobPolling?: boolean;
  registerExtensions?: (ctx: {
    register: RegisterTool;
    config: WorkspaceConfig;
    guard: PathGuard;
    workspaces: WorkspaceManager;
    checkpointStore?: CheckpointJournal;
    requestSignal?: AbortSignal;
  }) => void;
}

const annotationsRead = { readOnlyHint: true, openWorldHint: false, destructiveHint: false };
const annotationsWrite = { readOnlyHint: false, destructiveHint: true, openWorldHint: false };

export function createFutureWorkerServer(options: ServerOptions): McpServer {
  const effectiveBashMode: BashMode = options.bashMode ?? (options.bashFull ? "full" : "off");
  const isFullBash = effectiveBashMode === "full";
  const isSafeBash = effectiveBashMode === "safe";
  if (options.visualQa && (!options.write || !isFullBash)) {
    throw new Error("Visual QA requires write and full Bash access.");
  }
  if (isFullBash && !options.write) throw new Error("Full Bash requires write permission.");
  if (isSafeBash && !options.write) throw new Error("Safe Bash requires write permission.");

  const allowedRoots = options.roots?.length ? [...new Set([options.root, ...options.roots])] : [options.root];
  const writableRoots = options.write
    ? (options.writableRoots?.length ? [...options.writableRoots] : allowedRoots)
    : [];
  const bashFullRoots = options.bashFullRoots?.length ? [...options.bashFullRoots] : undefined;
  const contextDir = ".ai-bridge";
  const config: WorkspaceConfig = {
    defaultRoot: options.root,
    requireWorkspaceId: options.requireWorkspaceId,
    allowedRoots,
    workspaceCatalog: options.workspaceCatalog,
    blockedGlobs: sharedGeminiBlockedGlobs([
      ...DEFAULT_BLOCKED_GLOBS,
      "**/.future-worker", "**/.future-worker/**", "**/.ssh", "**/.ssh/**",
      "**/.npmrc", "**/.netrc", "**/.git-credentials", "**/id_ecdsa*", "**/.future-worker-write-*"
    ], contextDir),
    contextDir,
    exposeAbsolutePaths: false,
    geminiProfile: true,
    geminiMode: options.write ? "full" : "standard",
    geminiFileTools: "batch",
    geminiWritableRoots: writableRoots,
    geminiBashFullRoots: bashFullRoots,
    geminiCheckpointRestoreRoots: options.checkpointRestoreRoots ?? (options.checkpoints?.length ? writableRoots : undefined),
    visualQaRoots: options.visualQaRoots,
    checkpoints: options.checkpoints,
    skillCatalogFile: options.skillCatalogFile,
    skillsDir: options.skillsDir,
    geminiExecution: Boolean(options.vmJobs),
    geminiCommand: Boolean(options.vmJobs && options.allowGuestCommand),
    geminiCodexDebate: Boolean(options.codexDebate),
    geminiCodexTasks: Boolean(options.codexTasks),
    geminiGitPublish: Boolean(options.codexTasks?.hasGitPublish),
    imageViewer: options.images,
    writeMode: options.write ? "workspace" : "off",
    bashMode: effectiveBashMode,
    geminiBashScope: isFullBash ? "full" : isSafeBash ? "workspace" : undefined,
    bashRuntime: "native-bash",
    bashTranscript: "full",
    requireBashSession: false,
    inheritEnv: false,
    maxBashTimeoutMs: Math.min(options.maxBashTimeoutMs ?? MAX_BASH_TIMEOUT_MS, MAX_BASH_TIMEOUT_MS),
    maxOutputBytes: 64_000,
    maxReadBytes: 64_000,
    maxReadScanBytes: readScanLimit(),
    maxWriteBytes: 1_000_000,
    maxSearchResults: 200,
    analysisEnabled: options.analysisEnabled ?? true,
    analysisLimits: DEFAULT_ANALYSIS_LIMITS
  };

  const guard = new PathGuard(config);
  const workspaces = new WorkspaceManager(config, options.workspaceRegistry);
  const paths = pathRedactions(config);
  const checkpointStore = options.checkpointStore ?? createWorkspaceCheckpoints(config, guard);
  const getPublishedSkills = (config.skillCatalogFile || config.skillsDir)
    ? () => loadPublishedSkills(config)
    : undefined;
  const projects = workspaceProjects(config.allowedRoots, config.workspaceCatalog);

  const server = new McpServer({ name: "Future Worker", version: metadata.version }, {
    instructions: [
      "Use list_workspaces to find available workspace IDs and permissions. Use open_workspace, tree, search, inspect_workspace, and git to explore.",
      "Use read with path or files. Large previews sample head, middle and tail. Focus with around_line, ranges or mode (lines, outline, overview, head, middle, tail). For edits, pass the full-file SHA-256 from read to edit, write, or apply_patch.",
      "If checkpoint tools are available, use checkpoint_list and checkpoint_restore (dry_run first) to roll back protected writes.",
      "If run_visual_qa is available, use it to publish screenshots to Google Drive and get_latest_visual_qa for the latest run. Use view_image to inspect workspace images."
    ].join(" ")
  });

  const ignorePathCase = process.platform === "win32";
  function sanitizeResult(res: any, toolName: string): CallToolResult {
    if (!res || typeof res !== "object") return res;
    if (Array.isArray(res.content)) {
      res.content = res.content.map((item: any) =>
        item?.type === "text" && typeof item.text === "string"
          ? { ...item, text: redactSensitiveText(redactPathsInText(item.text, paths, ignorePathCase)) }
          : item
      );
    }
    if (res.structuredContent && typeof res.structuredContent === "object") {
      res.structuredContent = redactStructured(redactPathsDeep(res.structuredContent, paths, ignorePathCase));
    }
    if (toolName === "read" && Array.isArray(res.structuredContent?.files)) {
      boundTaggedBatchRead(res);
    }
    return res;
  }

  const registeredNames = new Set<string>();
  const register: RegisterTool = (name, toolOptions, handler: ToolHandler) => {
    registeredNames.add(name);
    const rawShape = (toolOptions.inputSchema ?? {}) as z.ZodRawShape;
    const schema = z.object(rawShape);
    server.registerTool<z.ZodType, z.ZodType>(name, {
      title: toolOptions.title as string | undefined,
      description: (toolOptions.description as string | undefined) ?? name,
      inputSchema: schema,
      annotations: (toolOptions.annotations as typeof annotationsRead | undefined) ?? annotationsRead
    }, async (args, extra) => {
      try {
        const signal = options.requestSignal ? AbortSignal.any([options.requestSignal, extra.signal]) : extra.signal;
        signal.throwIfAborted();
        const parsed = schema.parse(args ?? {});
        const output = await handler(parsed, signal);
        return sanitizeResult(output, name);
      } catch (error) {
        const message = error instanceof WorkspaceError
          ? error.message
          : "The workspace operation failed. Check the path and local permissions.";
        return {
          ...sanitizeResult({
            content: [{ type: "text" as const, text: message }],
            structuredContent: { error: message }
          }, name),
          isError: true
        };
      }
    });
  };

  const requiresId = workspaces.requiresWorkspaceId();
  const workspaceIdSchema = requiresId
    ? z.string().min(1).describe("Explicit workspace ID from list_workspaces.")
    : z.string().min(1).optional().describe("Workspace ID from list_workspaces.");
  const toolCtx = { config, guard, workspaces };

  // Register core tools
  registerReadTool(register, toolCtx, workspaceIdSchema);
  registerGitTools(register, toolCtx, workspaceIdSchema);

  if (options.write) {
    registerFileMutationTools(register, toolCtx, { mutationWorkspaceId: workspaceIdSchema, checkpointStore });
  }

  if (checkpointStore && options.write) {
    registerCheckpointTools(register, config, workspaces, checkpointStore);
  }

  if (effectiveBashMode !== "off") {
    registerBashTool(register, toolCtx, options.requestSignal, options.recordBashTermination);
  }

  if (options.images) {
    registerImageTools(register, toolCtx, workspaceIdSchema);
  }

  const visualQa = options.visualQa;
  const visualQaRunner = options.visualQaRunner;
  const codexTasks = options.write ? options.codexTasks : undefined;
  const vmJobs = options.vmJobs;
  const usesUnifiedJobPolling = Boolean(vmJobs || codexTasks || options.hasExternalJobPolling);

  if (options.codexDebate) {
    registerGeminiDebateTools(register, workspaces, options.codexDebate, options.images, options.requestSignal);
  }

  if (codexTasks) {
    registerCodexTaskTools(register, toolCtx, codexTasks, checkpointStore, options.requestSignal, !visualQaRunner);
  }

  if (visualQaRunner) {
    registerVisualQaTools(
      register,
      workspaces,
      visualQaRunner,
      options.requestSignal,
      codexTasks ? (ws, limit, status) => codexTasks.recent(ws, limit, status) : () => [],
      { registerStandaloneJobPolling: !usesUnifiedJobPolling }
    );
  } else if (visualQa) {
    function driveResult(value: DriveResult) {
      const lines = [`Capture check: ${value.status}`, `Google Drive folder: ${value.folder_url}`,
        ...value.images.map(image => `${image.file_name}: ${image.url}`)];
      return { content: [{ type: "text" as const, text: lines.join("\n") }], structuredContent: { ...value } };
    }
    register("run_visual_qa", {
      title: "Run Visual QA",
      description: "Run the operator-configured visual check and publish screenshots to private Google Drive. Use a new operation_id for a new run and reuse it for retry.",
      inputSchema: {
        workspace_id: workspaceIdSchema,
        operation_id: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/),
        wait_ms: z.number().int().min(0).max(8_000).default(3_000)
      },
      annotations: { ...annotationsWrite, openWorldHint: true }
    }, async (args, signal) => {
      const workspace = workspaces.getWorkspace(args.workspace_id);
      if (workspace.root !== options.root) {
        throw new WorkspaceError("Legacy Visual QA is only configured for the primary workspace.");
      }
      const value = await visualQa.submit(args.operation_id, args.wait_ms, signal!);
      return value.status === "running"
        ? { content: [{ type: "text" as const, text: `Visual QA is running. Call run_visual_qa again with operation_id ${value.operation_id}.` }], structuredContent: value }
        : driveResult(value);
    });
    register("get_latest_visual_qa", {
      title: "Get Latest Visual QA",
      description: "Get the folder and screenshot links for the latest published visual check in Google Drive.",
      inputSchema: { workspace_id: workspaceIdSchema },
      annotations: { ...annotationsRead, openWorldHint: true }
    }, async (args, signal) => {
      const workspace = workspaces.getWorkspace(args.workspace_id);
      if (workspace.root !== options.root) {
        throw new WorkspaceError("Legacy Visual QA is only configured for the primary workspace.");
      }
      const value = await visualQa.latest(signal!);
      return value
        ? driveResult(value)
        : { content: [{ type: "text" as const, text: "No Visual QA run has been published for this project yet." }], structuredContent: { published: false } };
    });
  }

  if (vmJobs || codexTasks) {
    registerGeminiJobTools(
      register,
      workspaces,
      vmJobs,
      Boolean(options.allowGuestCommand),
      options.requestSignal,
      codexTasks,
      visualQaRunner
    );
  }

  if (vmJobs && options.write) {
    registerGeminiReviewApplyTool(register, toolCtx, vmJobs, checkpointStore);
  }

  // Allow Phase 2 / Phase 4 extensions to register additional tools cleanly
  options.registerExtensions?.({
    register, config, guard, workspaces, checkpointStore, requestSignal: options.requestSignal
  });

  // Register workspace discovery/search/analysis/skills tools last so hasTool() reflects all registered tools
  registerWorkspaceTools(register, toolCtx, {
    projects,
    readWorkspaceId: workspaceIdSchema,
    mutationWorkspaceId: workspaceIdSchema,
    imagesEnabled: options.images,
    getPublishedSkills,
    checkpointStore,
    visualQaAvailable: visualQaRunner
      ? (ws) => visualQaRunner.available(ws)
      : visualQa ? (ws) => ws.root === options.root : undefined,
    debateCapability: options.codexDebate ? (ws) => options.codexDebate!.capability(ws) : undefined,
    codexTaskCapability: codexTasks ? (ws) => codexTasks.capability(ws) : undefined,
    validationCapability: vmJobs ? (ws) => vmJobs.workspaceValidation(ws) : undefined,
    hasTool: (name) => registeredNames.has(name)
  });

  return server;
}
