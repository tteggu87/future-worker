import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { createFutureWorkerServer } from "../dist/mcp.js";
import { DEFAULT_BLOCKED_GLOBS } from "../dist/config.js";
import { saveWorkspaceProfile } from "../dist/profileStore.js";
import { VisualQa } from "../dist/visualQa/runner.js";

// Valid 1x1 lossless WebP (RIFF + WEBP + VP8L)
const VALID_WEBP_1X1 = Buffer.from(
  "UklGRh4AAABXRUJQVlA4TBEAAAAvAAAAAAfQ//73v/+BiOh/AAA=",
  "base64"
);

function makeTempDir(prefix) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  if (process.platform !== "win32") fs.chmodSync(dir, 0o700);
  return fs.realpathSync.native(dir);
}

async function connectServer(options) {
  const server = createFutureWorkerServer(options);
  const client = new Client({ name: "visual-qa-full-test", version: "0.0.1" });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
  return {
    client,
    close: async () => {
      await client.close();
      await server.close();
    }
  };
}

test("full VisualQa engine lists presets, runs command capture, persists jobs, and replays operation_id", async () => {
  const workspace = makeTempDir("fw-vqa-ws-");
  const home = makeTempDir("fw-vqa-home-");
  const prevHome = process.env.FUTURE_WORKER_HOME;
  process.env.FUTURE_WORKER_HOME = home;

  const captureScript = path.join(workspace, "capture.mjs");
  fs.writeFileSync(
    captureScript,
    `import fs from "node:fs";
import path from "node:path";
const outDir = process.env.FUTURE_WORKER_VISUAL_OUT_DIR || process.env.CODEXPRO_VISUAL_OUT_DIR;
const data = Buffer.from("${VALID_WEBP_1X1.toString("base64")}", "base64");
fs.writeFileSync(path.join(outDir, "home-desktop.webp"), data);
`
  );

  saveWorkspaceProfile(workspace, {
    visualAlias: "demo-app",
    visualPresets: {
      smoke: {
        suite: "main",
        adapter: "command",
        cwd: ".",
        timeoutSec: 30,
        command: { cmd: [process.execPath, captureScript] },
        allowedShots: ["home-desktop"]
      }
    }
  });

  const config = {
    defaultRoot: workspace,
    allowedRoots: [workspace],
    blockedGlobs: DEFAULT_BLOCKED_GLOBS,
    contextDir: ".ai-bridge",
    exposeAbsolutePaths: false,
    geminiProfile: true,
    geminiWritableRoots: [workspace],
    visualQaRoots: [workspace],
    writeMode: "workspace",
    bashMode: "full",
    bashRuntime: "native-bash",
    bashTranscript: "full",
    requireBashSession: false,
    inheritEnv: false,
    maxBashTimeoutMs: 30_000,
    maxOutputBytes: 64_000,
    maxReadBytes: 64_000,
    maxWriteBytes: 1_000_000
  };

  const runner = new VisualQa(config);
  const { client, close } = await connectServer({
    root: workspace,
    write: true,
    bashFull: true,
    visualQaRunner: runner,
    visualQaRoots: [workspace]
  });

  try {
    const listed = await client.callTool({ name: "list_workspaces", arguments: {} });
    const workspaceId = listed.structuredContent.available_roots[0].workspace_id;
    assert.ok(workspaceId);

    // 1. List presets (action='run' without preset) and verify action is required / validated
    const missingAction = await client.callTool({
      name: "visual_qa",
      arguments: { workspace_id: workspaceId }
    });
    assert.equal(missingAction.isError, true);

    const presets = await client.callTool({
      name: "visual_qa",
      arguments: { workspace_id: workspaceId, action: "run" }
    });
    assert.equal(presets.isError, undefined);
    assert.equal(presets.structuredContent.presets.length, 1);
    assert.equal(presets.structuredContent.presets[0].id, "smoke");
    assert.equal(presets.structuredContent.presets[0].adapter, "command");

    // Cross-action validation on visual_qa
    assert.equal((await client.callTool({
      name: "visual_qa",
      arguments: { workspace_id: workspaceId, action: "run", suite: "main" }
    })).isError, true);
    assert.equal((await client.callTool({
      name: "visual_qa",
      arguments: { workspace_id: workspaceId, action: "latest", preset: "smoke" }
    })).isError, true);

    // 2. Submit local capture (publish: false) with wait_ms
    const run = await client.callTool({
      name: "visual_qa",
      arguments: {
        workspace_id: workspaceId,
        action: "run",
        preset: "smoke",
        publish: false,
        operation_id: "op_visual_smoke_001",
        wait_ms: 10_000
      }
    });
    assert.equal(run.isError, undefined);
    const jobId = run.structuredContent.job_id;
    assert.match(jobId, /^visual_/);
    assert.equal(run.structuredContent.status, "succeeded");
    assert.equal(run.structuredContent.visualResult.assets.length, 1);
    assert.equal(run.structuredContent.visualResult.assets[0].id, "home-desktop");

    // 3. Idempotent replay with same operation_id
    const replay = await client.callTool({
      name: "visual_qa",
      arguments: {
        workspace_id: workspaceId,
        action: "run",
        preset: "smoke",
        publish: false,
        operation_id: "op_visual_smoke_001"
      }
    });
    assert.equal(replay.structuredContent.job_id, jobId);
    assert.equal(replay.structuredContent.duplicate, true);

    // 4. workspace_job list, get, and cross-action validation
    const jobs = await client.callTool({
      name: "workspace_job",
      arguments: { workspace_id: workspaceId, action: "list" }
    });
    assert.equal(jobs.structuredContent.jobs.length, 1);
    assert.equal(jobs.structuredContent.jobs[0].job_id, jobId);

    const polled = await client.callTool({
      name: "workspace_job",
      arguments: { workspace_id: workspaceId, action: "get", job_id: jobId }
    });
    assert.equal(polled.structuredContent.status, "succeeded");

    assert.equal((await client.callTool({
      name: "workspace_job",
      arguments: { workspace_id: workspaceId, action: "list", job_id: jobId }
    })).isError, true);
    assert.equal((await client.callTool({
      name: "workspace_job",
      arguments: { workspace_id: workspaceId, action: "get" }
    })).isError, true);
    assert.equal((await client.callTool({
      name: "workspace_job",
      arguments: { workspace_id: workspaceId, action: "cancel", job_id: jobId, wait_ms: 1000 }
    })).isError, true);

    // 5. visual_qa action='latest' and read-only get_latest_visual_qa both return not_found since publish was false
    const { tools } = await client.listTools();
    const latestTool = tools.find(t => t.name === "get_latest_visual_qa");
    assert.ok(latestTool, "Expected get_latest_visual_qa to be registered");
    assert.equal(latestTool.annotations?.readOnlyHint, true);
    assert.equal(latestTool.annotations?.destructiveHint, false);
    assert.equal(latestTool.annotations?.openWorldHint, false);

    const latestReadOnly = await client.callTool({
      name: "get_latest_visual_qa",
      arguments: { workspace_id: workspaceId }
    });
    assert.equal(latestReadOnly.isError, undefined);
    assert.equal(latestReadOnly.structuredContent.status, "not_found");

    const latest = await client.callTool({
      name: "visual_qa",
      arguments: { workspace_id: workspaceId, action: "latest" }
    });
    assert.equal(latest.structuredContent.status, "not_found");
  } finally {
    await close();
    await runner.close();
    if (prevHome === undefined) delete process.env.FUTURE_WORKER_HOME;
    else process.env.FUTURE_WORKER_HOME = prevHome;
    fs.rmSync(workspace, { recursive: true, force: true });
    fs.rmSync(home, { recursive: true, force: true });
  }
});
