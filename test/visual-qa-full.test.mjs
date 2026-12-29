import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { createFutureWorkerServer } from "../dist/mcp.js";
import { DEFAULT_BLOCKED_GLOBS } from "../dist/config.js";
import { workspaceIdForRoot } from "../dist/guard.js";
import { loadVisualProfile, profilePathForRoot, saveWorkspaceProfile } from "../dist/profileStore.js";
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

    const statusPresets = await client.callTool({
      name: "status",
      arguments: { workspace_id: workspaceId, kind: "visual_qa_presets" }
    });
    assert.deepEqual(statusPresets, presets);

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
    assert.equal(run.structuredContent.status, "succeeded", run.content[0].text);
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

    // Read-only job queries have the same results as the legacy actions.
    const statusJobs = await client.callTool({
      name: "status",
      arguments: { workspace_id: workspaceId, kind: "jobs", limit: 1, status: "succeeded" }
    });
    assert.deepEqual(statusJobs, jobs);
    const statusJob = await client.callTool({
      name: "status",
      arguments: { workspace_id: workspaceId, kind: "job", job_id: jobId, wait_ms: 0 }
    });
    assert.deepEqual(statusJob, polled);

    // 5. Both latest-run entry points return not_found since publish was false
    const { tools } = await client.listTools();
    const latestTool = tools.find(t => t.name === "status");
    assert.ok(latestTool, "Expected status to be registered");
    assert.equal(tools.some(t => t.name === "get_latest_visual_qa"), false);
    assert.deepEqual(latestTool.inputSchema.properties.kind.enum,
      ["visual_qa_latest", "visual_qa_presets", "jobs", "job"]);
    assert.equal(latestTool.annotations?.readOnlyHint, true);
    assert.equal(latestTool.annotations?.destructiveHint, false);
    assert.equal(latestTool.annotations?.openWorldHint, false);

    const latestReadOnly = await client.callTool({
      name: "status",
      arguments: { workspace_id: workspaceId, kind: "visual_qa_latest", suite: "main" }
    });
    assert.equal(latestReadOnly.isError, undefined);
    assert.equal(latestReadOnly.structuredContent.status, "not_found");

    const latest = await client.callTool({
      name: "visual_qa",
      arguments: { workspace_id: workspaceId, action: "latest", suite: "main" }
    });
    assert.deepEqual(latest, latestReadOnly);

    for (const args of [
      { kind: "visual_qa_presets", suite: "main" },
      { kind: "visual_qa_latest", limit: 1 },
      { kind: "jobs", job_id: jobId },
      { kind: "jobs", wait_ms: 0 },
      { kind: "job", job_id: jobId, status: "succeeded" },
      { kind: "job" }
    ]) {
      const invalid = await client.callTool({ name: "status", arguments: { workspace_id: workspaceId, ...args } });
      assert.equal(invalid.isError, true, JSON.stringify(args));
      assert.match(invalid.structuredContent.error, /kind=/);
    }
    const missingWorkspace = await client.callTool({
      name: "status",
      arguments: { kind: "visual_qa_presets" }
    });
    assert.equal(missingWorkspace.isError, true);
    assert.match(missingWorkspace.structuredContent.error, /workspace_id is required/);
  } finally {
    await close();
    await runner.close();
    if (prevHome === undefined) delete process.env.FUTURE_WORKER_HOME;
    else process.env.FUTURE_WORKER_HOME = prevHome;
    fs.rmSync(workspace, { recursive: true, force: true });
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test("status job waits enforce the common schema maximum and the selected backend limit", async () => {
  const workspace = makeTempDir("fw-status-ws-");
  const workspaceId = workspaceIdForRoot(workspace);
  const vmJobId = "a".repeat(43);
  const visualJobId = "visual_" + "b".repeat(43);
  const request = new AbortController();
  const waits = [];
  const result = { job_id: vmJobId, workspace_id: workspaceId, status: "succeeded" };
  const vmJobs = {
    waitLimit: 10,
    get() { return result; },
    async wait(ws, id, ms, signal) {
      waits.push({ workspace: ws.id, id, ms, signal });
      return result;
    }
  };
  const visualQaRunner = { waitLimit: 100, allows: () => false };
  const { client, close } = await connectServer({
    root: workspace, write: true, bashFull: false, vmJobs, visualQaRunner, requestSignal: request.signal
  });

  try {
    const { tools } = await client.listTools();
    const statusTool = tools.find(t => t.name === "status");
    assert.equal(statusTool.inputSchema.properties.wait_ms.maximum, 100);

    const list = await client.callTool({ name: "status", arguments: { kind: "jobs", workspace_id: workspaceId } });
    assert.equal(list.isError, undefined);
    assert.equal(list.structuredContent.listing_supported, false);
    assert.deepEqual(list.structuredContent.listed_job_types, []);
    assert.deepEqual(list.structuredContent.unlisted_job_types, ["vm"]);
    assert.deepEqual(list.structuredContent.jobs, []);
    const legacy = await client.callTool({
      name: "workspace_job",
      arguments: { action: "list", workspace_id: workspaceId }
    });
    assert.deepEqual(list, legacy);

    const poll = await client.callTool({
      name: "status",
      arguments: { kind: "job", workspace_id: workspaceId, job_id: vmJobId, wait_ms: 100 }
    });
    assert.equal(poll.isError, undefined);
    assert.deepEqual(poll.structuredContent, result);
    assert.equal(waits.length, 1);
    assert.equal(waits[0].ms, 10);
    assert.equal(waits[0].workspace, workspaceId);
    assert.equal(waits[0].id, vmJobId);
    assert.ok(waits[0].signal instanceof AbortSignal);

    const oversized = await client.callTool({
      name: "status",
      arguments: { kind: "job", workspace_id: workspaceId, job_id: vmJobId, wait_ms: 101 }
    });
    assert.equal(oversized.isError, true);
    assert.equal(waits.length, 1);

    const denied = await client.callTool({
      name: "status",
      arguments: { kind: "job", workspace_id: workspaceId, job_id: visualJobId }
    });
    assert.equal(denied.isError, true);
    assert.match(denied.structuredContent.error, /Visual QA is not enabled/);
    request.abort();
    assert.equal(waits[0].signal.aborted, true);
  } finally {
    await close();
    fs.rmSync(workspace, { recursive: true, force: true });
  }
});

test("loadVisualProfile enforces private path, permission, and root boundaries", () => {
  const workspace = makeTempDir("fw-vp-ws-");
  const home = makeTempDir("fw-vp-home-");
  const prevHome = process.env.FUTURE_WORKER_HOME;
  process.env.FUTURE_WORKER_HOME = home;

  const validPresets = {
    smoke: {
      suite: "main",
      adapter: "command",
      cwd: ".",
      timeoutSec: 30,
      command: { cmd: [process.execPath, "-e", "process.exit(0)"] },
      allowedShots: ["home-desktop"]
    }
  };

  try {
    const profileFile = saveWorkspaceProfile(workspace, {
      visualAlias: "demo-app",
      visualPresets: validPresets
    });
    const loaded = loadVisualProfile({ allowedRoots: [workspace] }, workspace);
    assert.equal(loaded.root, workspace);
    assert.equal(loaded.visualAlias, "demo-app");

    // Reject profile stored inside an allowed workspace root
    const nestedHome = path.join(workspace, "nested-home");
    fs.mkdirSync(nestedHome, { recursive: true, mode: 0o700 });
    process.env.FUTURE_WORKER_HOME = nestedHome;
    saveWorkspaceProfile(workspace, { visualAlias: "demo-app", visualPresets: validPresets });
    assert.throws(
      () => loadVisualProfile({ allowedRoots: [workspace] }, workspace),
      /owner-only profile/
    );
    process.env.FUTURE_WORKER_HOME = home;

    // Reject group/other readable profile file on POSIX
    if (process.platform !== "win32") {
      fs.chmodSync(profileFile, 0o644);
      assert.throws(
        () => loadVisualProfile({ allowedRoots: [workspace] }, workspace),
        /owner-only profile/
      );
      fs.chmodSync(profileFile, 0o600);
    }

    // Reject mismatched root inside profile JSON
    const parsed = JSON.parse(fs.readFileSync(profileFile, "utf8"));
    parsed.root = path.join(workspace, "other");
    fs.writeFileSync(profileFile, JSON.stringify(parsed) + "\n", { mode: 0o600 });
    assert.throws(
      () => loadVisualProfile({ allowedRoots: [workspace] }, workspace),
      /owner-only profile/
    );

    // Ensure profilePathForRoot still resolves under FUTURE_WORKER_HOME
    assert.equal(profilePathForRoot(workspace), profileFile);
  } finally {
    if (prevHome === undefined) delete process.env.FUTURE_WORKER_HOME;
    else process.env.FUTURE_WORKER_HOME = prevHome;
    fs.rmSync(workspace, { recursive: true, force: true });
    fs.rmSync(home, { recursive: true, force: true });
  }
});
