import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import type { Browser } from "playwright";
import { WorkspaceError } from "../guard.js";
import { LOOPBACK, listen, restrictedProxy, startTarget } from "./builtinWebServer.js";
import { beginVisualBrowserReceipt, visualCleanupError, visualProcessEnvironment } from "./process.js";
import { MAX_VISUAL_DIMENSION, MAX_VISUAL_PIXELS, VISUAL_QUALITY, type BuiltinWebPreset, type VisualShotMetadata } from "./types.js";

const OPERATION_TIMEOUT_MS = 10_000;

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
