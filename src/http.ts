import { randomBytes, timingSafeEqual } from "node:crypto";
import { once } from "node:events";
import { createServer } from "node:http";
import express, { type NextFunction, type Request, type Response } from "express";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import metadata from "../package.json" with { type: "json" };
import { DEFAULT_BLOCKED_GLOBS, FUTURE_WORKER_EXTRA_BLOCKED_GLOBS, MAX_BASH_TIMEOUT_MS, type BashMode, type WorkspaceConfig } from "./config.js";
import { DiagnosticsLog } from "./diagnostics.js";
import { GeminiCodexDebate } from "./extensions/geminiCodexDebate.js";
import { GeminiCodexTasks } from "./extensions/geminiCodexTasks.js";
import { GeminiJobs } from "./extensions/geminiJobs.js";
import { sharedGeminiBlockedGlobs } from "./guard.js";
import { createFutureWorkerServer } from "./mcp.js";
import { loadPublishedSkills } from "./extensions/skillsCatalog.js";
import { createRuntimeBashPolicyReader } from "./runtimePolicy.js";
import { createVisualQa, type VisualQaOptions } from "./visualQa.js";
import { VisualQa } from "./visualQa/runner.js";

type BaseOptions = Omit<
  Parameters<typeof createFutureWorkerServer>[0],
  "requestSignal" | "visualQa" | "visualQaRunner" | "codexDebate" | "codexTasks" | "vmJobs"
>;
export type StartBackendOptions = BaseOptions & {
  visualQaConfig?: VisualQaOptions;
  visualQaFull?: boolean;
  codexDebateConfig?: string;
  codexTaskConfig?: string;
  executionConfig?: string;
  bashPolicyPath?: string;
  diagnosticsPath?: string;
  extraHealth?: () => Record<string, unknown>;
  onClose?: () => Promise<void> | void;
};

function rpcError(res: Response, status: number, code: number, message: string): void {
  res.status(status).json({ jsonrpc: "2.0", id: null, error: { code, message } });
}

export async function startBackend({
  visualQaConfig,
  visualQaFull,
  codexDebateConfig,
  codexTaskConfig,
  executionConfig,
  bashPolicyPath,
  diagnosticsPath,
  extraHealth,
  onClose,
  ...options
}: StartBackendOptions) {
  const effectiveBashMode: BashMode = options.bashMode ?? (options.bashFull ? "full" : "off");
  if (visualQaConfig && visualQaFull) {
    throw new Error("Choose either visualQaConfig or visualQaFull, not both.");
  }
  if (visualQaConfig && (!options.write || effectiveBashMode !== "full")) {
    throw new Error("Visual QA requires write and full Bash access.");
  }
  if (visualQaConfig && bashPolicyPath) {
    throw new Error("Legacy --visual-qa-config cannot be combined with --bash-policy. Use --visual-qa-full.");
  }
  if (codexTaskConfig && !options.write) {
    throw new Error("Codex tasks require write access.");
  }
  const diagnostics = new DiagnosticsLog(diagnosticsPath);
  const allowedRoots = options.roots?.length ? [...new Set([options.root, ...options.roots])] : [options.root];
  const resolveBashMode = createRuntimeBashPolicyReader({
    policyPath: bashPolicyPath,
    fallbackBashMode: effectiveBashMode,
    writeEnabled: options.write,
    allowedRoots,
    onError: (reason) => diagnostics.record("policy", reason)
  });
  const writableRoots = options.write
    ? (options.writableRoots?.length ? [...options.writableRoots] : allowedRoots)
    : [];

  const contextDir = ".ai-bridge";
  const sharedConfig: WorkspaceConfig = {
    defaultRoot: options.root,
    allowedRoots,
    blockedGlobs: sharedGeminiBlockedGlobs([
      ...DEFAULT_BLOCKED_GLOBS,
      ...FUTURE_WORKER_EXTRA_BLOCKED_GLOBS
    ], contextDir),
    contextDir,
    exposeAbsolutePaths: false,
    geminiProfile: true,
    geminiWritableRoots: writableRoots,
    visualQaRoots: visualQaFull ? (options.visualQaRoots?.length ? [...options.visualQaRoots] : writableRoots) : undefined,
    imageViewer: options.images,
    writeMode: options.write ? "workspace" : "off",
    bashMode: effectiveBashMode,
    bashRuntime: "native-bash",
    bashTranscript: "full",
    requireBashSession: false,
    inheritEnv: false,
    maxBashTimeoutMs: Math.min(options.maxBashTimeoutMs ?? MAX_BASH_TIMEOUT_MS, MAX_BASH_TIMEOUT_MS),
    maxOutputBytes: 64_000,
    maxReadBytes: 64_000,
    maxWriteBytes: 1_000_000
  };

  // Validate root-dependent entries before accepting a new workspace list.
  if (options.skillCatalogFile) loadPublishedSkills({ ...sharedConfig, skillCatalogFile: options.skillCatalogFile });

  const visualQa = visualQaConfig ? createVisualQa({ config: visualQaConfig, workspace: options.root }) : undefined;
  let visualQaRunner: VisualQa | undefined;
  if (visualQaFull && !visualQa) {
    if (!options.write) throw new Error("Full Visual QA requires write access.");
    visualQaRunner = new VisualQa(sharedConfig, (reason, jobId) => {
      diagnostics.record("visual_qa", reason, jobId);
    });
  }

  let vmJobs: GeminiJobs | undefined;
  let codexDebate: GeminiCodexDebate | undefined;
  let codexTasks: GeminiCodexTasks | undefined;
  try {
    if (executionConfig) {
      vmJobs = new GeminiJobs(sharedConfig, {
        settingsPath: executionConfig,
        recordError: (reason, jobId) => diagnostics.record("vm_jobs", reason, jobId),
        recordReadiness: (reason) => diagnostics.record("vm_readiness", reason)
      });
    }
    if (codexDebateConfig) {
      codexDebate = new GeminiCodexDebate(sharedConfig, {
        settingsPath: codexDebateConfig,
        recordError: (reason, jobId) => diagnostics.record("codex_debate", reason, jobId)
      });
    }
    if (codexTaskConfig) {
      codexTasks = new GeminiCodexTasks(sharedConfig, {
        settingsPath: codexTaskConfig,
        validation: vmJobs,
        recordError: (reason, jobId) => diagnostics.record("codex_tasks", reason, jobId)
      });
    }
  } catch (error) {
    await Promise.allSettled([
      visualQa?.close(), visualQaRunner?.close(),
      vmJobs?.close(), codexDebate?.close(), codexTasks?.close()
    ]);
    throw error;
  }

  const startedAt = Date.now();
  const token = randomBytes(32).toString("base64url");
  const expected = Buffer.from(`Bearer ${token}`);
  const app = express();
  app.disable("x-powered-by");

  function isAuthorized(req: Request): boolean {
    const authorization = Buffer.from(req.get("authorization") ?? "");
    return authorization.length === expected.length && timingSafeEqual(authorization, expected);
  }

  app.get("/healthz", (req, res) => {
    res.setHeader("Cache-Control", "no-store");
    if (!isAuthorized(req)) {
      return res.status(401).json({ ok: false, error: "Unauthorized" });
    }
    res.json({
      ok: true,
      name: "Future Worker",
      version: metadata.version,
      uptime_sec: Math.floor((Date.now() - startedAt) / 1000),
      workspaces: allowedRoots.length,
      capabilities: {
        write: options.write,
        bash_mode: resolveBashMode(),
        bash_policy: Boolean(bashPolicyPath),
        images: options.images,
        checkpoints: Boolean(options.checkpoints?.length || options.checkpointStore),
        skills: Boolean(options.skillCatalogFile),
        visual_qa: Boolean(visualQa || visualQaRunner),
        visual_qa_engine: visualQaRunner ? "full" : visualQa ? "legacy" : "off",
        codex_debate: Boolean(codexDebate),
        codex_tasks: Boolean(codexTasks),
        git_publish: Boolean(codexTasks?.hasGitPublish),
        vm_execution: Boolean(vmJobs)
      },
      jobs: {
        visual_qa: visualQaRunner ? visualQaRunner.activity() : { queued: 0, running: 0 },
        ...(codexTasks ? { codex_tasks: codexTasks.activity() } : {}),
        ...(vmJobs ? { vm_execution: vmJobs.readiness() } : {})
      },
      ...(extraHealth ? { extensions: extraHealth() } : {}),
      diagnostics: diagnostics.summary()
    });
  });

  app.all("/mcp", (req, res, next) => {
    res.setHeader("Cache-Control", "no-store");
    if (!isAuthorized(req)) {
      diagnostics.record("auth", "unauthorized");
      return rpcError(res, 401, -32000, "Unauthorized");
    }
    if (req.method !== "POST") {
      res.setHeader("Allow", "POST");
      return rpcError(res, 405, -32000, "Method not allowed");
    }
    next();
  });

  app.post("/mcp", express.json({ limit: "2mb", inflate: false }), async (req, res) => {
    diagnostics.record("mcp", "request");
    const request = new AbortController();
    const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined });
    const liveBashMode = resolveBashMode();
    const mcp = createFutureWorkerServer({
      ...options,
      bashMode: liveBashMode,
      bashFull: liveBashMode === "full",
      visualQa,
      visualQaRunner,
      codexDebate,
      codexTasks,
      vmJobs,
      requestSignal: request.signal,
      recordBashTermination: (info) => diagnostics.record("bash", info.reason)
    });
    let cleanup: Promise<void> | undefined;
    const close = () => {
      if (!res.writableFinished) request.abort();
      cleanup ??= mcp.close().catch(() => {
        diagnostics.record("mcp", "close_error");
        console.error("Future Worker could not close an MCP request.");
      });
      return cleanup;
    };
    res.once("close", close);
    try {
      await mcp.connect(transport);
      if (!res.destroyed) await transport.handleRequest(req, res, req.body);
    } finally {
      if (res.writableFinished || res.destroyed) await close();
    }
  });

  app.use((error: unknown, _req: Request, res: Response, next: NextFunction) => {
    if (res.headersSent) return next(error);
    const status = (error as { status?: number } | null)?.status;
    if (status === 413) return rpcError(res, 413, -32600, "Request body is too large");
    if (status === 415) return rpcError(res, 415, -32600, "Unsupported request encoding");
    if (status === 400) return rpcError(res, 400, -32700, "Invalid JSON");
    diagnostics.record("http", "internal_error");
    rpcError(res, 500, -32603, "Internal server error");
  });

  const listener = createServer({ headersTimeout: 10_000, requestTimeout: 135_000 }, app);
  listener.listen(0, "127.0.0.1");
  try {
    await once(listener, "listening");
  } catch (error) {
    await Promise.allSettled([
      visualQa?.close(), visualQaRunner?.close(),
      vmJobs?.close(), codexDebate?.close(), codexTasks?.close(), onClose?.()
    ]);
    throw error;
  }
  const address = listener.address();
  if (typeof address !== "object" || address === null) {
    listener.close();
    throw new Error("The workspace server did not obtain a loopback port.");
  }
  let closing: Promise<void> | undefined;
  return {
    port: address.port,
    token,
    diagnostics,
    close: () => closing ??= (async () => {
      const quiet = new Promise<void>((resolve, reject) => {
        listener.close(error => error ? reject(error) : resolve());
        listener.closeAllConnections();
      });
      const settled = await Promise.allSettled([
        quiet, visualQa?.close(), visualQaRunner?.close(),
        vmJobs?.close(), codexDebate?.close(), codexTasks?.close(), onClose?.()
      ]);
      const failed = settled.find((item): item is PromiseRejectedResult => item.status === "rejected");
      if (failed) throw failed.reason;
    })()
  };
}
