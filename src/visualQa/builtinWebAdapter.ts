import { constants, promises as fs } from "node:fs";
import { createServer, request, type IncomingMessage, type OutgoingHttpHeaders, type RequestListener, type Server, type ServerResponse } from "node:http";
import { connect, type Socket } from "node:net";
import os from "node:os";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import type { Browser } from "playwright";
import { WorkspaceError, isSubpath } from "../guard.js";
import { beginVisualBrowserReceipt, launchVisualCommand, visualCleanupError, visualGroupOwnsPort, visualProcessEnvironment, type VisualProcess } from "./process.js";
import { MAX_VISUAL_DIMENSION, MAX_VISUAL_PIXELS, VISUAL_QUALITY, type BuiltinWebPreset, type VisualShotMetadata } from "./types.js";

const LOOPBACK = "127.0.0.1";
const OPERATION_TIMEOUT_MS = 10_000;
const MIME: Record<string, string> = {
  ".css": "text/css; charset=utf-8", ".gif": "image/gif", ".htm": "text/html; charset=utf-8",
  ".html": "text/html; charset=utf-8", ".ico": "image/x-icon", ".jpeg": "image/jpeg",
  ".jpg": "image/jpeg", ".js": "text/javascript; charset=utf-8", ".json": "application/json",
  ".mjs": "text/javascript; charset=utf-8", ".png": "image/png", ".svg": "image/svg+xml",
  ".wasm": "application/wasm", ".webp": "image/webp", ".woff": "font/woff", ".woff2": "font/woff2"
};

interface LocalServer {
  port: number;
  close(): Promise<void>;
  checkOwnership?: () => Promise<void>;
}

async function loadPlaywrightChromium(): Promise<any> {
  try {
    const moduleName = "playwright";
    const mod = await import(moduleName);
    const chromium = mod.chromium ?? mod.default?.chromium;
    if (!chromium) throw new Error("missing chromium export");
    return chromium;
  } catch {
    throw new WorkspaceError(
      "Builtin browser Visual QA requires the optional 'playwright' package. Install it with: npm install playwright && npx playwright install chromium"
    );
  }
}

async function listen(server: Server): Promise<LocalServer> {
  const sockets = new Set<Socket>();
  server.on("connection", (socket) => {
    sockets.add(socket);
    socket.once("close", () => sockets.delete(socket));
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, LOOPBACK, () => {
      server.removeListener("error", reject);
      resolve();
    });
  });
  const address = server.address();
  if (!address || typeof address === "string") throw new WorkspaceError("Could not allocate a Visual QA loopback port.");
  return {
    port: address.port,
    close: () => new Promise((resolve) => {
      server.close(() => resolve());
      for (const socket of sockets) socket.destroy();
    })
  };
}

function validStaticPath(root: string, candidate: string): boolean {
  return isSubpath(candidate, root) && !path.relative(root, candidate).split(path.sep).some((part) => part.startsWith("."));
}

async function openStaticFile(root: string, candidate: string, assertStaticPath?: (absolutePath: string) => void) {
  if (!validStaticPath(root, candidate)) return undefined;
  const canonical = await fs.realpath(candidate).catch(() => undefined);
  if (!canonical || !validStaticPath(root, canonical)) return undefined;
  assertStaticPath?.(candidate);
  assertStaticPath?.(canonical);
  const stat = await fs.lstat(canonical);
  if (!stat.isFile() || stat.nlink !== 1) return undefined;
  const file = await fs.open(canonical, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
  try {
    const opened = await file.stat();
    if (stat.ino !== opened.ino || stat.dev !== opened.dev || opened.nlink !== 1 ||
        canonical !== await fs.realpath(canonical)) {
      await file.close();
      return undefined;
    }
    return { file, size: opened.size, mime: MIME[path.extname(canonical).toLowerCase()] ?? "application/octet-stream" };
  } catch (error) {
    await file.close();
    throw error;
  }
}

async function serveStatic(root: string, req: IncomingMessage, res: ServerResponse, assertStaticPath?: (absolutePath: string) => void) {
  if (req.method !== "GET" && req.method !== "HEAD") {
    res.writeHead(405, { Allow: "GET, HEAD" }).end();
    return;
  }
  const target = new URL(req.url ?? "", `http://${LOOPBACK}`);
  const pathname = decodeURIComponent(target.pathname);
  if (target.origin !== `http://${LOOPBACK}` || /[\\:\0]/.test(pathname) ||
      pathname.split("/").some((part) => part.startsWith("."))) {
    res.writeHead(404).end();
    return;
  }
  const candidate = path.resolve(root, "." + pathname);
  const asset = await openStaticFile(root, candidate, assertStaticPath) ??
    await openStaticFile(root, path.join(candidate, "index.html"), assertStaticPath) ??
    (req.headers["sec-fetch-mode"] === "navigate" && !path.extname(pathname)
      ? await openStaticFile(root, path.join(root, "index.html"), assertStaticPath) : undefined);
  if (!asset) {
    res.writeHead(404).end();
    return;
  }
  res.writeHead(200, {
    "Cache-Control": "no-store", "Content-Type": asset.mime,
    "Content-Length": asset.size, "X-Content-Type-Options": "nosniff"
  });
  if (req.method === "HEAD") {
    await asset.file.close();
    res.end();
    return;
  }
  const stream = asset.file.createReadStream();
  res.once("close", () => stream.destroy());
  stream.once("error", () => res.destroy());
  stream.pipe(res);
}

function forwardingHeaders(headers: IncomingMessage["headers"]): OutgoingHttpHeaders {
  const forwarded = { ...headers };
  const hopByHop = ["connection", "proxy-connection", "keep-alive", "proxy-authenticate",
    "proxy-authorization", "te", "trailer", "transfer-encoding", "upgrade",
    ...(headers.connection ?? "").toLowerCase().split(",").map((name) => name.trim())];
  for (const name of hopByHop) delete forwarded[name];
  return forwarded;
}

function restrictedProxy(port: number, signal: AbortSignal): Server {
  const origin = `http://${LOOPBACK}:${port}`;
  const proxy = createServer((req, res) => {
    let url: URL;
    try {
      url = new URL(req.url ?? "");
    } catch {
      res.writeHead(403).end();
      return;
    }
    if (signal.aborted || url.origin !== origin || url.username || url.password) {
      res.writeHead(403).end();
      return;
    }
    const upstream = request({
      hostname: LOOPBACK, port, method: req.method, path: url.pathname + url.search, agent: false,
      headers: { ...forwardingHeaders(req.headers), host: url.host }
    }, (response) => {
      res.writeHead(response.statusCode ?? 502, forwardingHeaders(response.headers));
      response.once("error", () => res.destroy());
      response.pipe(res);
    });
    upstream.once("error", () => {
      if (res.headersSent) res.destroy();
      else res.writeHead(502).end();
    });
    res.once("close", () => upstream.destroy());
    req.once("error", () => upstream.destroy());
    req.pipe(upstream);
  });
  proxy.on("connect", (req, downstream: Socket, head: Buffer) => {
    if (signal.aborted || req.url !== `${LOOPBACK}:${port}`) {
      downstream.end("HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n");
      return;
    }
    const upstream = connect({ host: LOOPBACK, port }, () => {
      downstream.write("HTTP/1.1 200 Connection Established\r\n\r\n");
      if (head.length) upstream.write(head);
      downstream.pipe(upstream).pipe(downstream);
    });
    upstream.once("error", () => downstream.destroy());
    downstream.once("error", () => upstream.destroy());
    downstream.once("close", () => upstream.destroy());
  });
  proxy.on("upgrade", (_req, socket) => socket.destroy());
  return proxy;
}

async function waitUntilReady(origin: string, readyPath: string, timeoutSec: number, child: VisualProcess,
  ownsPort: () => Promise<boolean>, signal: AbortSignal) {
  const target = new URL(readyPath, origin);
  if (target.origin !== origin) throw new WorkspaceError("Visual QA readiness must use the managed local origin.");
  const deadline = Date.now() + timeoutSec * 1_000;
  while (Date.now() < deadline) {
    signal.throwIfAborted();
    if (!child.isRunning()) {
      const { log } = await child.finished;
      throw new WorkspaceError(`The Visual QA server exited before it was ready.${log ? "\n" + log : ""}`);
    }
    if (!(await ownsPort())) {
      await delay(100, undefined, { signal });
      continue;
    }
    const requestSignal = AbortSignal.any([signal, AbortSignal.timeout(Math.min(750, Math.max(deadline - Date.now(), 1)))]);
    const ready = await new Promise<boolean>((resolve) => {
      const req = request(target, { agent: false, signal: requestSignal }, (response) => {
        response.destroy();
        const status = response.statusCode ?? 0;
        resolve(status >= 200 && status < 400);
      });
      req.once("error", () => resolve(false));
      req.end();
    });
    if (ready && child.isRunning() && await ownsPort()) return;
    await delay(100, undefined, { signal });
  }
  throw new WorkspaceError("The approved Visual QA server did not take ownership of a ready loopback listener before its deadline.");
}

async function startTarget({ config, cwd, signal, assertStaticPath, processStateDir }: {
  config: BuiltinWebPreset["server"];
  cwd: string;
  signal: AbortSignal;
  processStateDir?: string;
  assertStaticPath?: (absolutePath: string) => void;
}): Promise<LocalServer> {
  if ("staticDir" in config) {
    const canonicalCwd = await fs.realpath(cwd);
    const root = await fs.realpath(path.resolve(canonicalCwd, config.staticDir));
    if (!isSubpath(root, canonicalCwd) || !(await fs.stat(root)).isDirectory()) {
      throw new WorkspaceError("Visual QA staticDir must be an existing directory inside the approved cwd.");
    }
    assertStaticPath?.(root);
    const handle: RequestListener = (req, res) => {
      void serveStatic(root, req, res, assertStaticPath).catch(() => {
        if (res.headersSent) res.destroy();
        else res.writeHead(404).end();
      });
    };
    return listen(createServer(handle));
  }
  const reservation = await listen(createServer());
  const port = reservation.port;
  await reservation.close();
  const command = config.cmd.map((part) => part.replaceAll("{PORT}", String(port)));
  const child = await launchVisualCommand(command, { cwd, signal, processStateDir });
  const ownsPort = async () => !child.processGroupId || visualGroupOwnsPort(child.processGroupId, port, signal);
  try {
    await waitUntilReady(`http://${LOOPBACK}:${port}`, config.readyPath, config.timeoutSec, child, ownsPort, signal);
    return {
      port,
      close: () => child.stop(),
      checkOwnership: async () => {
        if (!child.isRunning() || !(await ownsPort())) {
          throw new WorkspaceError("The managed Visual QA server lost ownership of its loopback listener.");
        }
      }
    };
  } catch (error) {
    await child.stop();
    throw error;
  }
}

async function screenshot(browser: Browser, origin: string, route: BuiltinWebPreset["routes"][number],
  viewport: BuiltinWebPreset["viewports"][number]): Promise<{ image: Buffer; audit: NonNullable<VisualShotMetadata["audit"]> }> {
  const { width, height } = viewport;
  const context = await browser.newContext({
    viewport: { width, height }, deviceScaleFactor: 1, serviceWorkers: "block", acceptDownloads: false
  });
  try {
    await context.route("**/*", (entry) => new URL(entry.request().url()).origin === origin
      ? entry.continue() : entry.abort("blockedbyclient"));
    const websocketOrigin = origin.replace(/^http:/, "ws:");
    await context.routeWebSocket("**/*", (socket) => {
      if (new URL(socket.url()).origin === websocketOrigin) socket.connectToServer();
      else return socket.close();
    });
    let consoleErrors = 0;
    let pageErrors = 0;
    context.on("console", (message) => { if (message.type() === "error") consoleErrors++; });
    context.on("weberror", () => { pageErrors++; });
    const page = await context.newPage();
    page.setDefaultTimeout(OPERATION_TIMEOUT_MS);
    const target = new URL(route.path, origin);
    if (target.origin !== origin) throw new WorkspaceError("Visual QA route escaped the managed local origin.");
    const response = await page.goto(target.href, { waitUntil: "load" });
    if (!response?.ok() || new URL(page.url()).origin !== origin) {
      throw new WorkspaceError(`Visual QA navigation failed for route "${route.id}" (${response?.status() ?? "no response"}).`);
    }
    if (route.waitForSelector) await page.locator(route.waitForSelector).first().waitFor();
    if (route.waitForNetworkIdle) await page.waitForLoadState("networkidle");
    await page.waitForFunction(() => (globalThis as any).document.fonts.status === "loaded");
    const overflowX = await page.evaluate(() => {
      const doc = (globalThis as any).document;
      return Math.max(doc.documentElement.scrollWidth, doc.body?.scrollWidth ?? 0) > doc.documentElement.clientWidth;
    });
    const session = await context.newCDPSession(page);
    let clip;
    if (route.fullPage) {
      const { cssContentSize } = await session.send("Page.getLayoutMetrics");
      const fullHeight = Math.max(height, Math.ceil(cssContentSize.height));
      if (fullHeight > MAX_VISUAL_DIMENSION || width * fullHeight > MAX_VISUAL_PIXELS) {
        throw new WorkspaceError(`Full-page Visual QA shot for route "${route.id}" exceeds the supported dimensions.`);
      }
      clip = { x: 0, y: 0, width, height: fullHeight, scale: 1 };
    }
    const { data } = await session.send("Page.captureScreenshot", {
      format: "webp", quality: VISUAL_QUALITY, captureBeyondViewport: Boolean(route.fullPage), fromSurface: true,
      ...(clip && { clip })
    });
    return { image: Buffer.from(data, "base64"), audit: { consoleErrors, pageErrors, overflowX } };
  } finally {
    await context.close();
  }
}

export async function captureBuiltinWeb({ preset, cwd, directory, shots, routeIds, signal, assertStaticPath, processStateDir }: {
  preset: BuiltinWebPreset;
  cwd: string;
  directory: string;
  shots?: readonly string[];
  routeIds?: readonly string[];
  signal: AbortSignal;
  processStateDir?: string;
  assertStaticPath?: (absolutePath: string) => void;
}): Promise<{ metadata: Record<string, VisualShotMetadata> }> {
  signal.throwIfAborted();
  if (!(await fs.lstat(directory)).isDirectory() || (await fs.readdir(directory)).length) {
    throw new WorkspaceError("Visual QA capture requires an empty staging directory.");
  }
  const chromium = await loadPlaywrightChromium();
  const target = await startTarget({ config: preset.server, cwd, signal, assertStaticPath, processStateDir });
  try {
    const proxy = await listen(restrictedProxy(target.port, signal));
    try {
      const browserHome = await fs.mkdtemp(path.join(processStateDir ?? os.tmpdir(), "future-worker-visual-browser-"));
      let preserveHome = false;
      let tracking: ReturnType<typeof beginVisualBrowserReceipt> | undefined;
      try {
        signal.throwIfAborted();
        if (processStateDir) tracking = beginVisualBrowserReceipt(processStateDir);
        const server = await chromium.launchServer({
          host: LOOPBACK, timeout: OPERATION_TIMEOUT_MS, env: visualProcessEnvironment(cwd, browserHome),
          args: [
            `--proxy-server=http://${LOOPBACK}:${proxy.port}`,
            "--proxy-bypass-list=<-loopback>",
            `--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE ${LOOPBACK}`,
            "--disable-quic",
            "--force-webrtc-ip-handling-policy=disable_non_proxied_udp"
          ]
        }).catch((error: unknown) => {
          if (error instanceof Error && error.message.includes("Executable doesn't exist")) {
            throw new WorkspaceError("Playwright Chromium is unavailable. Install it with: npx playwright install chromium");
          }
          throw error;
        });
        let killing: Promise<void> | undefined;
        const kill = (): Promise<void> => {
          killing ??= Promise.resolve(server.kill()).catch(() => {
            preserveHome = true;
            throw visualCleanupError();
          });
          return killing;
        };
        const abort = () => { void kill().catch(() => {}); };
        signal.addEventListener("abort", abort, { once: true });
        try {
          await tracking?.register(server.process()?.pid);
          signal.throwIfAborted();
          const browser = await chromium.connect(server.wsEndpoint(), { timeout: OPERATION_TIMEOUT_MS });
          const metadata: Record<string, VisualShotMetadata> = {};
          const origin = `http://${LOOPBACK}:${target.port}`;
          for (const route of preset.routes) {
            if (routeIds && !routeIds.includes(route.id)) continue;
            for (const viewport of preset.viewports) {
              const id = `${route.id}-${viewport.name}`;
              if (shots && !shots.includes(id)) continue;
              signal.throwIfAborted();
              await target.checkOwnership?.();
              const { image, audit } = await screenshot(browser, origin, route, viewport);
              await fs.writeFile(path.join(directory, `${id}.webp`), image, { flag: "wx", mode: 0o600 });
              metadata[id] = { viewport: { ...viewport, deviceScaleFactor: 1 }, routeId: route.id,
                fullPage: Boolean(route.fullPage), audit };
            }
          }
          return { metadata };
        } finally {
          signal.removeEventListener("abort", abort);
          await kill();
        }
      } finally {
        if (!preserveHome) {
          await tracking?.clear();
          await fs.rm(browserHome, { recursive: true, force: true });
        }
      }
    } finally {
      await proxy.close();
    }
  } finally {
    await target.close();
  }
}
