import { createHash, randomBytes, randomUUID } from "node:crypto";
import { once } from "node:events";
import { mkdir, readFile, realpath, stat, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import path from "node:path";
import { parseArgs } from "node:util";
import { chromium } from "playwright";

const viewports = [
  { name: "desktop", width: 1440, height: 900 },
  { name: "mobile", width: 390, height: 844 },
];
const maxBatchBytes = 2_000_000;
const mime = {
  ".html": "text/html; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".mjs": "text/javascript; charset=utf-8",
  ".json": "application/json",
  ".png": "image/png",
  ".svg": "image/svg+xml",
  ".webp": "image/webp",
};

function within(root, candidate) {
  const relative = path.relative(root, candidate);
  return relative !== ".." && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative);
}

async function findAsset(root, relative) {
  const candidate = path.resolve(root, relative);
  if (!within(root, candidate)) return null;
  const resolved = await realpath(candidate).catch((error) => {
    if (error.code === "ENOENT" || error.code === "ENOTDIR") return null;
    throw error;
  });
  if (!resolved || !within(root, resolved) || !(await stat(resolved)).isFile()) return null;
  return resolved;
}

async function serve(root, origin, req, res) {
  if (req.method !== "GET" && req.method !== "HEAD") {
    res.writeHead(405, { Allow: "GET, HEAD" }).end();
    return;
  }
  let url;
  let pathname;
  try {
    url = new URL(req.url, origin);
    pathname = decodeURIComponent(url.pathname);
  } catch {
    res.writeHead(400).end();
    return;
  }
  if (url.origin !== origin || req.headers.host !== url.host || /[\\:\0]/.test(pathname)) {
    res.writeHead(400).end();
    return;
  }
  const relative = pathname === "/" ? "index.html" : pathname.slice(1);
  if (!within(root, path.resolve(root, relative))) {
    res.writeHead(404).end();
    return;
  }
  let asset = await findAsset(root, relative);
  if (!asset && req.headers["sec-fetch-mode"] === "navigate" && !path.extname(pathname)) {
    asset = await findAsset(root, "index.html");
  }
  if (!asset) {
    res.writeHead(404).end();
    return;
  }
  const content = await readFile(asset);
  res.writeHead(200, {
    "Content-Type": mime[path.extname(asset)] ?? "application/octet-stream",
    "Content-Length": content.length,
    "Cache-Control": "no-store",
    "X-Content-Type-Options": "nosniff",
  }).end(req.method === "HEAD" ? undefined : content);
}

function inspectMarker(page, screenshot) {
  return page.evaluate(async (encoded) => {
    const result = { markerDrawn: false, markerVisible: false, markerCaptured: false };
    const canvas = document.querySelector("#visual-marker");
    if (!(canvas instanceof HTMLCanvasElement) || !canvas.width || !canvas.height) return result;

    const { left, top, right, bottom, width, height } = canvas.getBoundingClientRect();
    result.markerVisible = canvas.checkVisibility({ opacityProperty: true, visibilityProperty: true })
      && width > 0 && height > 0 && left >= 0 && top >= 0 && right <= innerWidth && bottom <= innerHeight
      && document.elementFromPoint(left + width / 2, top + height / 2) === canvas;

    // Compare a fixed-size sample of the canvas with the same area in the saved WebP.
    // Check both the lettering and its dark backdrop to catch overlays and faded CSS.
    const sample = new OffscreenCanvas(96, 32);
    const ctx = sample.getContext("2d", { willReadFrequently: true });
    if (!ctx) return result;
    const isInk = (pixels, offset) => pixels[offset] > 190 && pixels[offset + 1] > 190 && pixels[offset + 2] > 190;
    const isBackdrop = (pixels, offset) => pixels[offset] < 100 && pixels[offset + 1] < 125 && pixels[offset + 2] < 115;
    try {
      ctx.drawImage(canvas, 0, 0, sample.width, sample.height);
      const expected = ctx.getImageData(0, 0, sample.width, sample.height).data;
      result.markerDrawn = expected.some((_channel, offset) => offset % 4 === 0 && isInk(expected, offset));
      if (!result.markerDrawn || !result.markerVisible) return result;

      const data = Uint8Array.from(atob(encoded), (byte) => byte.charCodeAt(0));
      const image = await createImageBitmap(new Blob([data], { type: "image/webp" }));
      try {
        ctx.clearRect(0, 0, sample.width, sample.height);
        ctx.drawImage(image, left, top, width, height, 0, 0, sample.width, sample.height);
      } finally {
        image.close();
      }
      const actual = ctx.getImageData(0, 0, sample.width, sample.height).data;
      let ink = 0;
      let visibleInk = 0;
      let backdrop = 0;
      let visibleBackdrop = 0;
      for (let offset = 0; offset < expected.length; offset += 4) {
        if (isInk(expected, offset)) {
          ink++;
          if (isInk(actual, offset)) visibleInk++;
        } else if (isBackdrop(expected, offset)) {
          backdrop++;
          if (isBackdrop(actual, offset)) visibleBackdrop++;
        }
      }
      result.markerCaptured = ink >= 8 && backdrop >= 8
        && visibleInk / ink >= 0.75 && visibleBackdrop / backdrop >= 0.9;
    } catch {
      // Unreadable pixels fail the marker check while preserving the capture for inspection.
    }
    return result;
  }, screenshot);
}

async function inspectViewport(browser, origin, viewport, broken) {
  const { width, height } = viewport;
  const context = await browser.newContext({
    viewport: { width, height }, deviceScaleFactor: 1, serviceWorkers: "block",
  });
  try {
    const blockedOrigins = new Set();
    await context.route("**/*", (route) => {
      const url = new URL(route.request().url());
      if (url.origin === origin) return route.continue();
      blockedOrigins.add(url.origin);
      return route.abort("blockedbyclient");
    });
    await context.routeWebSocket("**/*", (socket) => {
      blockedOrigins.add(new URL(socket.url()).origin);
      return socket.close();
    });
    const page = await context.newPage();
    page.setDefaultTimeout(5_000);
    let consoleErrors = 0;
    let pageErrors = 0;
    page.on("console", (message) => { if (message.type() === "error") consoleErrors++; });
    page.on("pageerror", () => { pageErrors++; });

    const response = await page.goto(`${origin}/preview`, { waitUntil: "load" });
    if (!response?.ok()) throw new Error(`Fixture navigation failed (${response?.status() ?? "no response"}).`);
    await page.evaluate(({ marker, broken }) => {
      const canvas = document.querySelector("#visual-marker");
      if (canvas instanceof HTMLCanvasElement) {
        const ctx = canvas.getContext("2d");
        if (ctx) {
          ctx.fillStyle = "#173b32";
          ctx.fillRect(0, 0, canvas.width, canvas.height);
          ctx.fillStyle = "#ffffff";
          ctx.font = "bold 34px monospace";
          ctx.textAlign = "center";
          ctx.textBaseline = "middle";
          ctx.fillText(marker, canvas.width / 2, canvas.height / 2);
        }
      }
      if (broken) {
        const image = document.createElement("img");
        image.src = "/intentional-missing-image.png";
        image.alt = "Intentional broken image";
        document.querySelector("#app")?.append(image);
      }
    }, { marker: randomBytes(3).toString("hex").toUpperCase(), broken });
    await page.waitForFunction(() => document.fonts.status === "loaded" && [...document.images].every((image) => image.complete));
    await page.evaluate(() => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))));

    const metrics = await page.evaluate(() => ({
      horizontalOverflow: Math.max(0, document.documentElement.scrollWidth - document.documentElement.clientWidth),
      brokenImages: [...document.images].filter((image) => image.naturalWidth === 0).length,
      canvases: document.querySelectorAll("canvas").length,
      mountHasText: Boolean(document.querySelector("#app")?.innerText.trim()),
    }));
    const mountVisible = await page.locator("#app").isVisible();
    const session = await context.newCDPSession(page);
    const { data } = await session.send("Page.captureScreenshot", {
      format: "webp", captureBeyondViewport: false,
    });
    const bytes = Buffer.from(data, "base64");
    if (bytes.toString("ascii", 0, 4) !== "RIFF" || bytes.toString("ascii", 8, 12) !== "WEBP") {
      throw new Error("Chromium did not return a WebP image.");
    }
    const marker = await inspectMarker(page, data);
    return { bytes, width, height, ...metrics, ...marker, mountVisible, consoleErrors, pageErrors, blockedOrigins: [...blockedOrigins] };
  } finally {
    await context.close();
  }
}

async function run(broken) {
  const fixture = await realpath(new URL("../", import.meta.url));
  const root = path.join(fixture, "dist");
  if (await realpath(root) !== root) throw new Error("dist must be the fixture's own directory.");
  let origin;
  const server = createServer((req, res) => {
    serve(root, origin, req, res).catch(() => {
      if (res.headersSent) res.destroy();
      else res.writeHead(500).end();
    });
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  origin = `http://127.0.0.1:${server.address().port}`;

  let browser;
  try {
    browser = await chromium.launch({ timeout: 10_000 });
    const captures = [];
    for (const viewport of viewports) {
      captures.push({ viewport: viewport.name, ...await inspectViewport(browser, origin, viewport, broken) });
    }
    const totalBytes = captures.reduce((total, capture) => total + capture.bytes.length, 0);
    if (totalBytes > maxBatchBytes) throw new Error(`Screenshots exceed ${maxBatchBytes} bytes in total.`);

    const shotsRoot = path.join(fixture, "qa-shots");
    await mkdir(shotsRoot, { recursive: true });
    if (await realpath(shotsRoot) !== shotsRoot) throw new Error("qa-shots must be the fixture's own directory.");
    const runId = randomUUID();
    await mkdir(path.join(shotsRoot, runId));
    const shots = [];
    for (const { bytes, ...report } of captures) {
      const relativePath = `qa-shots/${runId}/${report.viewport}.webp`;
      await writeFile(path.join(fixture, relativePath), bytes, { flag: "wx" });
      shots.push({ ...report, path: relativePath, bytes: bytes.length, sha256: createHash("sha256").update(bytes).digest("hex") });
    }
    const passed = shots.every((shot) => shot.mountVisible && shot.mountHasText && shot.markerCaptured
      && shot.horizontalOverflow === 0 && shot.brokenImages === 0
      && shot.consoleErrors === 0 && shot.pageErrors === 0 && shot.blockedOrigins.length === 0);
    return { status: passed ? "passed" : "failed", totalBytes, shots };
  } finally {
    try {
      await browser?.close();
    } finally {
      await server[Symbol.asyncDispose]();
    }
  }
}

try {
  const { values } = parseArgs({ options: { broken: { type: "boolean" } } });
  const report = await run(values.broken);
  console.log(JSON.stringify(report));
  process.exitCode = report.status === "passed" ? 0 : 1;
} catch (error) {
  console.error(JSON.stringify({ status: "error", message: error.message }));
  process.exitCode = 1;
}
