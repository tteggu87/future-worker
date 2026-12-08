import { randomBytes, timingSafeEqual } from "node:crypto";
import { once } from "node:events";
import { createServer } from "node:http";
import express, { type NextFunction, type Request, type Response } from "express";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { createFutureWorkerServer } from "./mcp.js";
import { createVisualQa, type VisualQaOptions } from "./visualQa.js";

type WorkspaceOptions = Omit<Parameters<typeof createFutureWorkerServer>[0], "requestSignal" | "visualQa"> & { visualQaConfig?: VisualQaOptions };

function rpcError(res: Response, status: number, code: number, message: string): void {
  res.status(status).json({ jsonrpc: "2.0", id: null, error: { code, message } });
}

export async function startBackend({ visualQaConfig, ...options }: WorkspaceOptions) {
  if (visualQaConfig && (!options.write || !options.bashFull)) throw new Error("Visual QA requires write and full Bash access.");
  const visualQa = visualQaConfig ? createVisualQa({ config: visualQaConfig, workspace: options.root }) : undefined;
  const token = randomBytes(32).toString("base64url");
  const expected = Buffer.from(`Bearer ${token}`);
  const app = express();
  app.disable("x-powered-by");

  app.all("/mcp", (req, res, next) => {
    res.setHeader("Cache-Control", "no-store");
    const authorization = Buffer.from(req.get("authorization") ?? "");
    if (authorization.length !== expected.length || !timingSafeEqual(authorization, expected)) {
      return rpcError(res, 401, -32000, "Unauthorized");
    }
    if (req.method !== "POST") {
      res.setHeader("Allow", "POST");
      return rpcError(res, 405, -32000, "Method not allowed");
    }
    next();
  });

  app.post("/mcp", express.json({ limit: "2mb", inflate: false }), async (req, res) => {
    const request = new AbortController();
    const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined });
    const mcp = createFutureWorkerServer({ ...options, visualQa, requestSignal: request.signal });
    let cleanup: Promise<void> | undefined;
    const close = () => {
      if (!res.writableFinished) request.abort();
      cleanup ??= mcp.close().catch(() => {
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
    rpcError(res, 500, -32603, "Internal server error");
  });

  const listener = createServer({ headersTimeout: 10_000, requestTimeout: 30_000 }, app);
  listener.listen(0, "127.0.0.1");
  try {
    await once(listener, "listening");
  } catch (error) {
    await visualQa?.close();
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
    close: () => closing ??= (async () => {
      const quiet = new Promise<void>((resolve, reject) => {
        listener.close(error => error ? reject(error) : resolve());
        listener.closeAllConnections();
      });
      await Promise.all([quiet, visualQa?.close()]);
    })()
  };
}
