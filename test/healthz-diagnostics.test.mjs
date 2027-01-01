import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { HTTP_SERVER_TIMEOUTS, startBackend } from "../dist/http.js";

function makeTempDir(prefix) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  if (process.platform !== "win32") fs.chmodSync(dir, 0o700);
  return fs.realpathSync.native(dir);
}

test("/healthz requires bearer auth, reports multi-workspace capabilities, and writes JSONL diagnostics", async () => {
  const ws1 = makeTempDir("fw-hz-1-");
  const ws2 = makeTempDir("fw-hz-2-");
  const diagDir = makeTempDir("fw-hz-diag-");
  const diagFile = path.join(diagDir, "events.jsonl");

  const backend = await startBackend({
    root: ws1,
    roots: [ws1, ws2],
    write: true,
    bashMode: "safe",
    bashFull: false,
    diagnosticsPath: diagFile
  });

  try {
    const baseUrl = `http://127.0.0.1:${backend.port}`;

    // Unauthorized request is rejected
    const unauth = await fetch(`${baseUrl}/healthz`);
    assert.equal(unauth.status, 401);

    // Authorized /healthz returns capabilities & workspace count
    const ok = await fetch(`${baseUrl}/healthz`, {
      headers: { Authorization: `Bearer ${backend.token}` }
    });
    assert.equal(ok.status, 200);
    const body = await ok.json();
    assert.equal(body.ok, true);
    assert.equal(body.name, "Future Worker");
    assert.equal(body.workspaces, 2);
    assert.equal(body.capabilities.write, true);
    assert.equal(body.capabilities.bash_mode, "safe");
    assert.equal(body.capabilities.images, undefined);
    assert.equal(body.capabilities.visual_qa, false);

    // Trigger an unauthorized /mcp call to verify JSONL diagnostics recording
    const mcpUnauth = await fetch(`${baseUrl}/mcp`, { method: "POST" });
    assert.equal(mcpUnauth.status, 401);
    const lines = fs.readFileSync(diagFile, "utf8").trim().split("\n").map(line => JSON.parse(line));
    assert.ok(lines.some(entry => entry.category === "auth" && entry.event === "unauthorized"));
  } finally {
    await backend.close();
    fs.rmSync(ws1, { recursive: true, force: true });
    fs.rmSync(ws2, { recursive: true, force: true });
    fs.rmSync(diagDir, { recursive: true, force: true });
  }
});

test("HTTP_SERVER_TIMEOUTS keeps idle sockets alive longer than common 90s reverse-proxy keep-alives", () => {
  assert.ok(HTTP_SERVER_TIMEOUTS.keepAliveTimeout >= 120_000);
  assert.ok(HTTP_SERVER_TIMEOUTS.headersTimeout > HTTP_SERVER_TIMEOUTS.keepAliveTimeout);
  assert.ok(HTTP_SERVER_TIMEOUTS.requestTimeout > HTTP_SERVER_TIMEOUTS.headersTimeout);
});
