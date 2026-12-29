import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { WorkspaceError } from "../dist/guard.js";
import {
  LOOPBACK,
  forwardingHeaders,
  listen,
  restrictedProxy,
  startTarget,
  validStaticPath,
  waitUntilReady
} from "../dist/visualQa/builtinWebServer.js";

function rawHttpRequest(port, rawPayload) {
  return new Promise((resolve, reject) => {
    const socket = net.connect({ host: LOOPBACK, port }, () => {
      socket.write(rawPayload);
    });
    const chunks = [];
    socket.on("data", (chunk) => chunks.push(chunk));
    socket.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
    socket.on("close", () => resolve(Buffer.concat(chunks).toString("utf8")));
    socket.on("error", reject);
  });
}

function httpGet(port, reqPath, { method = "GET", headers = {} } = {}) {
  return new Promise((resolve, reject) => {
    const req = http.request({ hostname: LOOPBACK, port, path: reqPath, method, headers, agent: false }, (res) => {
      const chunks = [];
      res.on("data", (c) => chunks.push(c));
      res.on("end", () => resolve({
        status: res.statusCode,
        headers: res.headers,
        body: Buffer.concat(chunks).toString("utf8")
      }));
    });
    req.on("error", reject);
    req.end();
  });
}

test("builtinWebServer static serving enforces path, symlink, hardlink, and policy boundaries", async () => {
  const scratch = fs.mkdtempSync(path.join(os.tmpdir(), "fw-web-static-"));
  const siteDir = path.join(scratch, "site");
  const outsideFile = path.join(scratch, "outside.txt");
  fs.mkdirSync(path.join(siteDir, "sub"), { recursive: true });
  fs.writeFileSync(path.join(siteDir, "index.html"), "<h1>home</h1>");
  fs.writeFileSync(path.join(siteDir, "app.js"), "console.log('ok');");
  fs.writeFileSync(path.join(siteDir, "sub", "index.html"), "<h2>sub</h2>");
  fs.writeFileSync(path.join(siteDir, ".env"), "SECRET=1");
  fs.writeFileSync(path.join(siteDir, "blocked.txt"), "blocked-by-policy");
  fs.writeFileSync(outsideFile, "outside-secret");

  // Symlink pointing outside siteDir (skip gracefully on platforms that disallow symlinks)
  let symlinkCreated = false;
  try {
    fs.symlinkSync(outsideFile, path.join(siteDir, "escape-link.txt"));
    symlinkCreated = true;
  } catch {
    // Windows without symlink privilege
  }

  // Hardlink with nlink > 1 (POSIX)
  let hardlinkCreated = false;
  if (process.platform !== "win32") {
    fs.linkSync(path.join(siteDir, "app.js"), path.join(siteDir, "hardlink.js"));
    hardlinkCreated = true;
  }

  const canonicalSite = fs.realpathSync(siteDir);
  assert.equal(validStaticPath(canonicalSite, path.join(canonicalSite, "index.html")), true);
  assert.equal(validStaticPath(canonicalSite, path.join(canonicalSite, ".env")), false);
  assert.equal(validStaticPath(canonicalSite, outsideFile), false);

  const ac = new AbortController();
  const server = await startTarget({
    config: { staticDir: "site" },
    cwd: scratch,
    signal: ac.signal,
    assertStaticPath: (absolutePath) => {
      if (path.basename(absolutePath) === "blocked.txt") {
        throw new WorkspaceError("Blocked by static path guard");
      }
    }
  });

  try {
    // Normal GET
    const home = await httpGet(server.port, "/");
    assert.equal(home.status, 200);
    assert.equal(home.body, "<h1>home</h1>");
    assert.equal(home.headers["cache-control"], "no-store");
    assert.equal(home.headers["x-content-type-options"], "nosniff");
    assert.match(home.headers["content-type"], /^text\/html/);

    // Normal HEAD
    const head = await httpGet(server.port, "/index.html", { method: "HEAD" });
    assert.equal(head.status, 200);
    assert.equal(head.body, "");
    assert.equal(Number(head.headers["content-length"]), Buffer.byteLength("<h1>home</h1>"));

    // Subdirectory index.html
    const sub = await httpGet(server.port, "/sub");
    assert.equal(sub.status, 200);
    assert.equal(sub.body, "<h2>sub</h2>");

    // Non-GET/HEAD rejected with 405
    const post = await httpGet(server.port, "/index.html", { method: "POST" });
    assert.equal(post.status, 405);
    assert.equal(post.headers.allow, "GET, HEAD");

    // SPA navigation fallback for extensionless path vs non-navigate 404
    const spa = await httpGet(server.port, "/dashboard/settings", {
      headers: { "sec-fetch-mode": "navigate" }
    });
    assert.equal(spa.status, 200);
    assert.equal(spa.body, "<h1>home</h1>");

    const nonSpa = await httpGet(server.port, "/dashboard/settings");
    assert.equal(nonSpa.status, 404);

    const missingExt = await httpGet(server.port, "/missing.js", {
      headers: { "sec-fetch-mode": "navigate" }
    });
    assert.equal(missingExt.status, 404);

    // Path traversal, dotfiles, backslash, colon, NUL
    for (const badPath of [
      "/../outside.txt",
      "/%2e%2e/outside.txt",
      "/.env",
      "/%5cindex.html",
      "/a:b",
      "/%00index.html"
    ]) {
      const res = await httpGet(server.port, badPath);
      assert.equal(res.status, 404, `expected 404 for ${badPath}`);
    }

    // assertStaticPath rejection
    const blocked = await httpGet(server.port, "/blocked.txt");
    assert.equal(blocked.status, 404);

    // Symlink escape
    if (symlinkCreated) {
      const escaped = await httpGet(server.port, "/escape-link.txt");
      assert.equal(escaped.status, 404);
    }

    // Hardlink (nlink > 1) rejected on POSIX
    if (hardlinkCreated) {
      const linked = await httpGet(server.port, "/hardlink.js");
      assert.equal(linked.status, 404);
    }
  } finally {
    await server.close();
    fs.rmSync(scratch, { recursive: true, force: true });
  }
});

test("builtinWebServer restrictedProxy enforces loopback origin, strips hop-by-hop headers, and blocks CONNECT/upgrade/abort", async () => {
  const cleaned = forwardingHeaders({
    "content-type": "text/plain",
    "proxy-authorization": "Basic secret",
    "keep-alive": "timeout=5",
    connection: "keep-alive, x-drop-me",
    "x-drop-me": "hop-secret",
    "x-keep": "ok"
  });
  assert.equal(cleaned["x-keep"], "ok");
  assert.equal(cleaned["proxy-authorization"], undefined);
  assert.equal(cleaned["keep-alive"], undefined);
  assert.equal(cleaned.connection, undefined);
  assert.equal(cleaned["x-drop-me"], undefined);

  let receivedHeaders = null;
  const upstream = await listen(http.createServer((req, res) => {
    receivedHeaders = req.headers;
    res.writeHead(200, { "content-type": "text/plain", "x-upstream": "yes" });
    res.end(`upstream:${req.url}`);
  }));

  const ac = new AbortController();
  const proxy = await listen(restrictedProxy(upstream.port, ac.signal));

  try {
    // Allowed loopback origin passes through and strips hop-by-hop headers
    const ok = await httpGet(proxy.port, `http://${LOOPBACK}:${upstream.port}/hello?a=1`, {
      headers: {
        "proxy-authorization": "Basic leak",
        connection: "x-secret-hop",
        "x-secret-hop": "drop",
        "x-forwarded-ok": "1"
      }
    });
    assert.equal(ok.status, 200);
    assert.equal(ok.body, "upstream:/hello?a=1");
    assert.equal(receivedHeaders["x-forwarded-ok"], "1");
    assert.equal(receivedHeaders["proxy-authorization"], undefined);
    assert.equal(receivedHeaders["x-secret-hop"], undefined);

    // Other host, other port, credentials in URL, malformed URL -> 403
    for (const badUrl of [
      "http://example.com/",
      `http://${LOOPBACK}:${upstream.port + 1}/`,
      `http://user:pass@${LOOPBACK}:${upstream.port}/`,
      "/relative-without-origin"
    ]) {
      const res = await httpGet(proxy.port, badUrl);
      assert.equal(res.status, 403, `expected 403 for ${badUrl}`);
    }

    // CONNECT to disallowed target -> 403
    const badConnect = await rawHttpRequest(
      proxy.port,
      "CONNECT example.com:443 HTTP/1.1\r\nHost: example.com:443\r\n\r\n"
    );
    assert.match(badConnect, /^HTTP\/1\.1 403 Forbidden/);

    // WebSocket upgrade -> socket destroyed without 101
    const upgradeRes = await rawHttpRequest(
      proxy.port,
      `GET http://${LOOPBACK}:${upstream.port}/ws HTTP/1.1\r\nHost: ${LOOPBACK}:${upstream.port}\r\nConnection: Upgrade\r\nUpgrade: websocket\r\n\r\n`
    );
    assert.equal(upgradeRes, "");

    // AbortSignal stops further proxying immediately with 403
    ac.abort();
    const afterAbort = await httpGet(proxy.port, `http://${LOOPBACK}:${upstream.port}/hello`);
    assert.equal(afterAbort.status, 403);

    const connectAfterAbort = await rawHttpRequest(
      proxy.port,
      `CONNECT ${LOOPBACK}:${upstream.port} HTTP/1.1\r\nHost: ${LOOPBACK}:${upstream.port}\r\n\r\n`
    );
    assert.match(connectAfterAbort, /^HTTP\/1\.1 403 Forbidden/);
  } finally {
    await proxy.close();
    await upstream.close();
  }
});

test("builtinWebServer waitUntilReady handles origin escape, early exit, timeout, AbortSignal, and readiness", async () => {
  const dummyChild = (running, log = "") => ({
    isRunning: () => running,
    finished: Promise.resolve({ code: 1, signal: null, log }),
    stop: async () => {}
  });

  // 1. Remote origin escape in readyPath
  await assert.rejects(
    () => waitUntilReady(`http://${LOOPBACK}:9999`, "http://evil.example/health", 1, dummyChild(true), async () => true, new AbortController().signal),
    /managed local origin/
  );

  // 2. Early child exit includes log
  await assert.rejects(
    () => waitUntilReady(`http://${LOOPBACK}:9999`, "/health", 1, dummyChild(false, "boot crash line"), async () => true, new AbortController().signal),
    /exited before it was ready[\s\S]*boot crash line/
  );

  // 3. Timeout when ownsPort() stays false
  await assert.rejects(
    () => waitUntilReady(`http://${LOOPBACK}:9999`, "/health", 0.25, dummyChild(true), async () => false, new AbortController().signal),
    /before its deadline/
  );

  // 4. AbortSignal cancels wait immediately
  const ac = new AbortController();
  ac.abort(new Error("cancelled-by-test"));
  await assert.rejects(
    () => waitUntilReady(`http://${LOOPBACK}:9999`, "/health", 5, dummyChild(true), async () => false, ac.signal),
    /cancelled-by-test/
  );

  // 5. Transitions from 503 -> 200 and succeeds
  let hits = 0;
  const target = await listen(http.createServer((_req, res) => {
    hits += 1;
    res.writeHead(hits < 2 ? 503 : 200);
    res.end("ok");
  }));
  try {
    await waitUntilReady(
      `http://${LOOPBACK}:${target.port}`,
      "/ready",
      3,
      dummyChild(true),
      async () => true,
      new AbortController().signal
    );
    assert.ok(hits >= 2);
  } finally {
    await target.close();
  }
});
