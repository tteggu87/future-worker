import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { z } from "zod";
import { DEFAULT_BLOCKED_GLOBS } from "../dist/config.js";
import { workspaceIdForRoot } from "../dist/guard.js";
import {
  GeminiCodexTasks,
  validateGitPublishTarget
} from "../dist/extensions/geminiCodexTasks.js";
import { GeminiJobQueue } from "../dist/extensions/geminiJobQueue.js";
import { publishAppliedGitJob } from "../dist/extensions/gitPublishEngine.js";

function sha256(value) {
  return createHash("sha256").update(value).digest("hex");
}

function makePrivateDir(parent, name) {
  const base = parent ?? fs.realpathSync.native(os.tmpdir());
  const dir = name ? path.join(base, name) : fs.mkdtempSync(path.join(base, "fw-ct-"));
  if (name) fs.mkdirSync(dir, { mode: 0o700, recursive: true });
  if (process.platform !== "win32") fs.chmodSync(dir, 0o700);
  return fs.realpathSync.native(dir);
}

function writePrivateFile(filename, content, mode = 0o600) {
  fs.writeFileSync(filename, content, { mode });
  if (process.platform !== "win32") fs.chmodSync(filename, mode);
}

function makeConfig(workspaceRoot, extra = {}) {
  return {
    defaultRoot: workspaceRoot,
    allowedRoots: [workspaceRoot],
    blockedGlobs: DEFAULT_BLOCKED_GLOBS,
    contextDir: ".ai-bridge",
    exposeAbsolutePaths: false,
    geminiProfile: true,
    geminiWritableRoots: [workspaceRoot],
    writeMode: "workspace",
    bashMode: "off",
    bashRuntime: "native-bash",
    bashTranscript: "full",
    requireBashSession: false,
    inheritEnv: false,
    maxBashTimeoutMs: 30_000,
    maxOutputBytes: 64_000,
    maxReadBytes: 64_000,
    maxWriteBytes: 1_000_000,
    ...extra
  };
}

function makeCodexJobId() {
  return "codex_" + randomBytes(32).toString("base64url");
}

async function waitFor(predicate, timeoutMs = 8_000, intervalMs = 25) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const value = await predicate();
    if (value) return value;
    await delay(intervalMs);
  }
  return predicate();
}

async function startMockWorker(socketPath, handler) {
  const server = net.createServer((conn) => {
    let buffer = "";
    conn.on("data", async (chunk) => {
      buffer += chunk.toString("utf8");
      const nl = buffer.indexOf("\n");
      if (nl < 0) return;
      const raw = buffer.slice(0, nl);
      buffer = buffer.slice(nl + 1);
      try {
        const frame = JSON.parse(raw);
        await handler(frame, conn);
      } catch {
        conn.destroy();
      }
    });
  });
  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(socketPath, () => {
      server.removeListener("error", reject);
      resolve();
    });
  });
  fs.chmodSync(socketPath, 0o600);
  return {
    close: () => new Promise((resolve) => {
      server.close(() => {
        fs.rmSync(socketPath, { force: true });
        resolve();
      });
    })
  };
}

test("validateGitPublishTarget enforces HTTPS and bare repository boundaries cross-platform", (t) => {
  const scratch = makePrivateDir(null);
  const workspaceRoot = makePrivateDir(scratch, "ws");
  t.after(() => {
    fs.rmSync(scratch, { recursive: true, force: true, maxRetries: 3 });
  });

  // Clean HTTPS URL passes
  assert.doesNotThrow(() => validateGitPublishTarget({
    remote: "origin",
    baseBranch: "main",
    url: "https://github.com/example/repo.git",
    allowPush: false
  }, [workspaceRoot]));

  // Credentialed HTTPS URL, query string, relative path, and workspace-contained path rejected
  for (const badUrl of [
    "https://user:pass@github.com/example/repo.git",
    "https://github.com/example/repo.git?token=1",
    "http://github.com/example/repo.git",
    "relative/bare.git",
    path.join(workspaceRoot, "nested.git")
  ]) {
    assert.throws(
      () => validateGitPublishTarget({ remote: "origin", baseBranch: "main", url: badUrl, allowPush: false }, [workspaceRoot]),
      /Invalid private Git publication destination/
    );
  }
});

test(
  "GeminiCodexTasks enforces offline rejection, idempotent operation_id replay, failure frames, and rework boundaries",
  { skip: process.platform === "win32" },
  async (t) => {
    const scratch = makePrivateDir(null);
    const workspaceRoot = makePrivateDir(scratch, "ws");
    const cfgDir = makePrivateDir(scratch, "cfg");
    const sockDir = makePrivateDir(scratch, "s");
    const socketPath = path.join(sockDir, "w.sock");
    const settingsPath = path.join(cfgDir, "codex-tasks.json");

    fs.mkdirSync(path.join(workspaceRoot, "src"), { mode: 0o700, recursive: true });
    writePrivateFile(path.join(workspaceRoot, "src", "app.ts"), "export const count = 1;\n", 0o600);
    writePrivateFile(path.join(workspaceRoot, "src", "other.ts"), "export const other = 'a';\n", 0o600);

    writePrivateFile(settingsPath, JSON.stringify({
      version: 1,
      workspaces: [{ root: workspaceRoot, socket: socketPath }],
      defaultModel: "gpt-6.2-sol",
      defaultReasoningEffort: "high"
    }) + "\n", 0o600);

    const config = makeConfig(workspaceRoot);
    const workspace = { id: workspaceIdForRoot(workspaceRoot), name: "ws", root: workspaceRoot };
    const tasks = new GeminiCodexTasks(config, { settingsPath });
    let worker;

    t.after(async () => {
      await tasks.close();
      if (worker) await worker.close();
      fs.rmSync(scratch, { recursive: true, force: true, maxRetries: 3 });
    });

    // 1. Offline worker -> capability unavailable & submit rejects with worker_offline
    const offlineCap = await tasks.capability(workspace);
    assert.equal(offlineCap.enabled, true);
    assert.equal(offlineCap.available, false);
    await assert.rejects(
      () => tasks.submit(workspace, {
        workspace_id: workspace.id,
        operation_id: "op_offline_001",
        plan: "Increment count to 2."
      }),
      err => err?.failureKind === "worker_offline"
    );

    // 2. Start Unix domain socket mock worker
    let mode = "succeed";
    const receivedFrames = [];
    worker = await startMockWorker(socketPath, async (frame, conn) => {
      receivedFrames.push(frame);
      if (mode === "succeed") {
        const target = path.join(frame.candidate, "src", "app.ts");
        const nextText = frame.feedback
          ? "export const count = 3;\n"
          : "export const count = 2;\n";
        fs.writeFileSync(target, nextText, "utf8");
        conn.end(JSON.stringify({
          ok: true,
          summary: frame.feedback ? "Applied rework count=3." : "Updated count=2.",
          sip: "Edited src/app.ts only.",
          validation: "unit check ok"
        }) + "\n");
        return;
      }
      if (mode === "verification_failed") {
        conn.end(JSON.stringify({
          ok: false,
          failure_kind: "worker_verification_failed",
          summary: "Worker verification tests failed.",
          sip: "Checked src/app.ts.",
          validation: "1 test failed"
        }) + "\n");
        return;
      }
      if (mode === "malformed_frame") {
        conn.end("{broken-json\n");
        return;
      }
      if (mode === "no_changes") {
        conn.end(JSON.stringify({
          ok: true,
          summary: "Done without edits.",
          sip: "None",
          validation: "ok"
        }) + "\n");
      }
    });

    assert.equal(await tasks.ready(), true);

    // 3. Normal task execution + idempotent operation_id replay + mismatched replay conflict
    const planText = "Update count in src/app.ts.";
    const submitted = await tasks.submit(workspace, {
      workspace_id: workspace.id,
      operation_id: "op_task_normal_01",
      plan: planText,
      snapshot_paths: ["src/app.ts"]
    });
    assert.match(submitted.job_id, /^codex_/);
    const finished = await tasks.wait(workspace, submitted.job_id, 5_000);
    assert.equal(finished.status, "succeeded", finished.message);
    assert.equal(finished.changes?.length, 1);
    assert.equal(finished.changes[0].path, "src/app.ts");
    assert.equal(finished.changes[0].content, "export const count = 2;\n");
    assert.match(finished.proposal_sha256, /^[a-f0-9]{64}$/);

    // Identical operation_id replay returns duplicate without invoking worker again
    const framesBeforeReplay = receivedFrames.length;
    const replayed = await tasks.submit(workspace, {
      workspace_id: workspace.id,
      operation_id: "op_task_normal_01",
      plan: planText,
      snapshot_paths: ["src/app.ts"]
    });
    assert.equal(replayed.duplicate, true);
    assert.equal(replayed.job_id, submitted.job_id);
    assert.equal(receivedFrames.length, framesBeforeReplay);

    // Reusing operation_id with a different plan throws conflict
    await assert.rejects(
      () => tasks.submit(workspace, {
        workspace_id: workspace.id,
        operation_id: "op_task_normal_01",
        plan: "Different plan for same operation_id.",
        snapshot_paths: ["src/app.ts"]
      }),
      /already used for a different request/
    );

    // 4. Worker failure modes: worker_verification_failed, malformed socket frame, and no-op completion
    mode = "verification_failed";
    const failVerif = await tasks.submit(workspace, {
      workspace_id: workspace.id,
      operation_id: "op_task_fail_verif",
      plan: "Attempt change that fails worker verification."
    });
    const failVerifDone = await tasks.wait(workspace, failVerif.job_id, 5_000);
    assert.equal(failVerifDone.status, "failed");
    assert.equal(failVerifDone.failure_kind, "worker_verification_failed");

    mode = "malformed_frame";
    const badFrame = await tasks.submit(workspace, {
      workspace_id: workspace.id,
      operation_id: "op_task_bad_frame",
      plan: "Trigger malformed worker frame."
    });
    const badFrameDone = await tasks.wait(workspace, badFrame.job_id, 5_000);
    assert.equal(badFrameDone.status, "failed");
    assert.equal(badFrameDone.failure_kind, "artifact_missing");

    mode = "no_changes";
    const noOp = await tasks.submit(workspace, {
      workspace_id: workspace.id,
      operation_id: "op_task_no_changes",
      plan: "Trigger worker reporting ok with zero edits."
    });
    const noOpDone = await tasks.wait(workspace, noOp.job_id, 5_000);
    assert.equal(noOpDone.status, "failed");
    assert.equal(noOpDone.failure_kind, "artifact_missing");

    // 5. Rework boundaries: plan_sha256 mismatch, snapshot_paths mismatch, and valid rework inheriting parent changes
    mode = "succeed";
    await assert.rejects(
      () => tasks.submit(workspace, {
        workspace_id: workspace.id,
        operation_id: "op_rework_bad_plan",
        plan: "Altered plan that does not match parent plan_sha256.",
        parent_job_id: submitted.job_id,
        feedback: "Bump count to 3."
      }),
      /same Gemini plan/
    );

    await assert.rejects(
      () => tasks.submit(workspace, {
        workspace_id: workspace.id,
        operation_id: "op_rework_bad_paths",
        plan: planText,
        parent_job_id: submitted.job_id,
        feedback: "Bump count to 3.",
        snapshot_paths: ["src/other.ts"]
      }),
      /parent proposal's snapshot paths/
    );

    // Valid rework omits snapshot_paths (inherits parent's ["src/app.ts"]) and starts from parent's count=2 candidate
    let parentObservedInCandidate = "";
    const origHandler = worker;
    await origHandler.close();
    worker = await startMockWorker(socketPath, async (frame, conn) => {
      parentObservedInCandidate = fs.readFileSync(path.join(frame.candidate, "src", "app.ts"), "utf8");
      fs.writeFileSync(path.join(frame.candidate, "src", "app.ts"), "export const count = 3;\n", "utf8");
      conn.end(JSON.stringify({
        ok: true,
        summary: "Reworked count to 3.",
        sip: "Applied feedback on parent candidate.",
        validation: "ok"
      }) + "\n");
    });

    const rework = await tasks.submit(workspace, {
      workspace_id: workspace.id,
      operation_id: "op_rework_valid_01",
      plan: planText,
      parent_job_id: submitted.job_id,
      feedback: "Bump count to 3."
    });
    const reworkDone = await tasks.wait(workspace, rework.job_id, 5_000);
    assert.equal(reworkDone.status, "succeeded", reworkDone.message);
    assert.equal(parentObservedInCandidate, "export const count = 2;\n");
    assert.equal(reworkDone.changes[0].content, "export const count = 3;\n");
  }
);

test("GeminiJobQueue handles queued/running cancellation, scratch cleanup, and deferred host recovery retry", async (t) => {
  const scratch = makePrivateDir(null);
  const workspaceRoot = makePrivateDir(scratch, "ws");
  const statePath = path.join(scratch, "queue-state");
  const config = makeConfig(workspaceRoot);
  const workspace = { id: workspaceIdForRoot(workspaceRoot), name: "ws", root: workspaceRoot };
  const outputSchema = z.strictObject({ note: z.string().optional() });
  const errors = [];

  t.after(() => {
    fs.rmSync(scratch, { recursive: true, force: true, maxRetries: 3 });
  });

  // 1. Queued and running cancellation transitions + scratch directory cleanup
  {
    let releaseRunning;
    let runningStarted;
    const runningReady = new Promise((resolve) => { runningStarted = resolve; });
    const queue = new GeminiJobQueue(config, {
      name: "Cancel Test Queue",
      statePath,
      allowedWorkspaces: [workspaceRoot],
      maxQueueWaitMs: 30_000,
      runnerTimeoutMs: () => 30_000,
      outputSchema,
      recordError: (reason, jobId) => errors.push({ reason, jobId }),
      ready: () => true,
      runHost: async (_req, _jobDir, signal) => {
        runningStarted();
        await new Promise((resolve) => {
          releaseRunning = resolve;
          signal.addEventListener("abort", () => resolve(), { once: true });
        });
        return { status: "cancelled" };
      }
    });
    t.after(() => queue.close());

    const jobA = queue.submit(workspace, "op_cancel_run_01", { kind: "a" }, {});
    const jobB = queue.submit(workspace, "op_cancel_que_02", { kind: "b" }, {});
    await runningReady;

    // Cancel queued job B immediately
    const cancelledB = queue.cancel(workspace, jobB.job_id);
    assert.equal(cancelledB.status, "cancelled");

    // Cancel running job A and verify cancellation_requested -> cancelled + scratch removed
    const cancelledA = queue.cancel(workspace, jobA.job_id);
    assert.equal(cancelledA.cancellation_requested, true);
    const doneA = await queue.wait(workspace, jobA.job_id, 5_000);
    assert.equal(doneA.status, "cancelled");
    assert.equal(
      await waitFor(() => !fs.existsSync(path.join(queue.directory, "job-" + jobA.job_id)), 3_000),
      true,
      "expected scratch directory to be removed after cancellation"
    );
    if (releaseRunning) releaseRunning();
    await queue.close();
  }

  // 2. Deferred host recovery: first recovery attempt fails -> schedules retry & blocks workspace -> retry succeeds & removes scratch
  {
    const hostStatePath = path.join(scratch, "host-recovery-state");
    class PendingPublicationError extends Error {}

    // Queue 1 triggers deferCompletion so the job stays persisted as running with a live scratch dir on disk
    const queue1 = new GeminiJobQueue(config, {
      name: "Host Recovery Queue",
      statePath: hostStatePath,
      allowedWorkspaces: [workspaceRoot],
      maxQueueWaitMs: 30_000,
      outputSchema,
      recordError: (reason, jobId) => errors.push({ reason, jobId }),
      ready: () => true,
      deferCompletion: (err) => err instanceof PendingPublicationError,
      recoverHost: async () => {
        throw new Error("still unavailable during queue1");
      },
      runHost: async (_req, jobDir) => {
        writePrivateFile(path.join(jobDir, "marker.txt"), "pending-artifact\n", 0o600);
        throw new PendingPublicationError("awaiting drive reconciliation");
      }
    });

    const submitted = queue1.submit(workspace, "op_host_defer_01", { kind: "publish" }, {});
    // Wait until deferHostCompletion saves the pending message and records activity
    await waitFor(() => queue1.get(workspace, submitted.job_id).message?.includes("pending journal reconciliation"));
    const scratchDir = path.join(queue1.directory, "job-" + submitted.job_id);
    assert.equal(fs.existsSync(scratchDir), true);

    // While pending host recovery exists for this workspace, new submissions are blocked
    assert.throws(
      () => queue1.submit(workspace, "op_host_blocked_02", { kind: "next" }, {}),
      /awaiting journal reconciliation/
    );
    await queue1.close();

    // Queue 2 restarts over the same statePath:
    // Attempt 1 (startup recoverHost) throws -> schedules retry (5s); Attempt 2 returns succeeded!
    let recoverAttempts = 0;
    const queue2 = new GeminiJobQueue(config, {
      name: "Host Recovery Queue",
      statePath: hostStatePath,
      allowedWorkspaces: [workspaceRoot],
      maxQueueWaitMs: 30_000,
      outputSchema,
      recordError: (reason, jobId) => errors.push({ reason, jobId }),
      ready: () => true,
      deferCompletion: (err) => err instanceof PendingPublicationError,
      recoverHost: async (record) => {
        recoverAttempts += 1;
        if (recoverAttempts === 1) throw new Error("transient remote failure on startup");
        return { status: "succeeded", note: `recovered-${record.result.job_id.slice(0, 6)}` };
      },
      runHost: async () => ({ status: "succeeded", note: "fresh-run" })
    });
    t.after(() => queue2.close());

    // After startup attempt 1 fails, queue2 finishes startup recovery and schedules retry while blocking workspace
    await waitFor(() => !queue2.isClosed());
    assert.equal(recoverAttempts, 1);
    assert.throws(
      () => queue2.submit(workspace, "op_host_still_blocked", { kind: "next" }, {}),
      /awaiting journal reconciliation/
    );

    // Wait for scheduled retry (HOST_RECOVERY_DELAYS_MS[0] = 5s) to complete recovery and clean scratch
    const recovered = await waitFor(
      () => {
        const current = queue2.get(workspace, submitted.job_id);
        return current.status === "succeeded" ? current : null;
      },
      8_000,
      100
    );
    assert.ok(recovered, "expected deferred host recovery retry to mark job succeeded");
    assert.equal(recoverAttempts, 2);
    assert.match(recovered.note, /^recovered-/);
    const scratchCleaned = await waitFor(
      () => !fs.existsSync(scratchDir) && queue2.activity().running === 0,
      3_000
    );
    assert.ok(scratchCleaned, "expected scratch directory to be cleaned after recovery");

    // Workspace is unblocked for new submissions
    const nextJob = queue2.submit(workspace, "op_host_unblocked_03", { kind: "after" }, {});
    const nextDone = await queue2.wait(workspace, nextJob.job_id, 5_000);
    assert.equal(nextDone.status, "succeeded");
    assert.equal(nextDone.note, "fresh-run");
    await queue2.close();
  }

  // 3. Startup scratch recovery: cleans leftover scratch of a completed job, and fails closed on interrupted job scratch
  {
    // 3a. Completed job with leftover scratch directory -> startup recoverScratch() removes it cleanly
    const cleanStatePath = path.join(scratch, "clean-scratch-state");
    const qDone1 = new GeminiJobQueue(config, {
      name: "Clean Scratch Queue",
      statePath: cleanStatePath,
      allowedWorkspaces: [workspaceRoot],
      maxQueueWaitMs: 30_000,
      outputSchema,
      ready: () => true,
      runHost: async () => ({ status: "succeeded", note: "done" })
    });
    const completed = qDone1.submit(workspace, "op_clean_scratch_01", { kind: "ok" }, {});
    const completedDone = await qDone1.wait(workspace, completed.job_id, 5_000);
    assert.equal(completedDone.status, "succeeded");
    const dir = qDone1.directory;
    await qDone1.close();

    // Simulate crash leaving behind job-<id> scratch after terminal record was saved
    const leftoverScratch = makePrivateDir(dir, "job-" + completed.job_id);
    writePrivateFile(path.join(leftoverScratch, "tmp.txt"), "leftover\n", 0o600);
    assert.equal(fs.existsSync(leftoverScratch), true);

    const qDone2 = new GeminiJobQueue(config, {
      name: "Clean Scratch Queue",
      statePath: cleanStatePath,
      allowedWorkspaces: [workspaceRoot],
      maxQueueWaitMs: 30_000,
      outputSchema,
      ready: () => true,
      runHost: async () => ({ status: "succeeded", note: "after-clean" })
    });
    t.after(() => qDone2.close());

    await waitFor(() => !qDone2.isClosed());
    assert.equal(fs.existsSync(leftoverScratch), false, "expected startup scratch recovery to remove completed job scratch");
    await qDone2.close();

    // 3b. Interrupted job with leftover scratch fails closed (marks interrupted + cleanup_failed, blocks new submits)
    const interruptStatePath = path.join(scratch, "interrupt-state");
    const interruptErrors = [];
    class PendingErr extends Error {}
    const q1 = new GeminiJobQueue(config, {
      name: "Interrupt Queue",
      statePath: interruptStatePath,
      allowedWorkspaces: [workspaceRoot],
      maxQueueWaitMs: 30_000,
      outputSchema,
      ready: () => true,
      deferCompletion: (err) => err instanceof PendingErr,
      recoverHost: async () => { throw new Error("stay pending"); },
      runHost: async (_req, jobDir) => {
        writePrivateFile(path.join(jobDir, "leftover.txt"), "stale\n", 0o600);
        throw new PendingErr("stop before finish");
      }
    });
    const stuck = q1.submit(workspace, "op_interrupt_01", { kind: "x" }, {});
    await waitFor(() => q1.get(workspace, stuck.job_id).message?.includes("pending journal reconciliation"));
    const staleScratch = path.join(q1.directory, "job-" + stuck.job_id);
    assert.equal(fs.existsSync(staleScratch), true);
    await q1.close();

    const q2 = new GeminiJobQueue(config, {
      name: "Interrupt Queue",
      statePath: interruptStatePath,
      allowedWorkspaces: [workspaceRoot],
      maxQueueWaitMs: 30_000,
      outputSchema,
      recordError: (reason, jobId) => interruptErrors.push({ reason, jobId }),
      ready: () => true,
      selection: () => ({ paths: ["."] }),
      run: async () => ({ status: "succeeded" })
    });
    t.after(() => q2.close());

    await waitFor(() => interruptErrors.some(e => e.reason === "cleanup_failed" && e.jobId === stuck.job_id), 3_000);
    const interrupted = q2.get(workspace, stuck.job_id);
    assert.equal(interrupted.status, "failed");
    assert.equal(interrupted.reason, "interrupted");
    assert.equal(interrupted.cleanup_failed, true);
    assert.equal(interruptErrors.some(e => e.reason === "interrupted" && e.jobId === stuck.job_id), true);
    assert.equal(fs.existsSync(staleScratch), true, "interrupted scratch must be retained fail-closed");
    assert.equal(q2.isClosed(), true, "queue must stay blocked after unconfirmed cleanup failure");
    await q2.close();
  }
});

test(
  "publishAppliedGitJob creates branch commits, replays idempotently, and enforces conflict and push guards",
  { skip: process.platform === "win32" },
  async (t) => {
    const scratch = makePrivateDir(null);
    const bareRemote = makePrivateDir(scratch, "origin.git");
    const workspaceRoot = makePrivateDir(scratch, "repo");
    const privateDir = makePrivateDir(scratch, "private");

    t.after(() => {
      fs.rmSync(scratch, { recursive: true, force: true, maxRetries: 3 });
    });

    const gitEnv = {
      ...process.env,
      GIT_AUTHOR_NAME: "Test",
      GIT_AUTHOR_EMAIL: "test@example.com",
      GIT_COMMITTER_NAME: "Test",
      GIT_COMMITTER_EMAIL: "test@example.com"
    };
    const git = (cwd, args) => execFileSync("git", args, { cwd, env: gitEnv, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();

    git(bareRemote, ["init", "--bare", "-b", "main"]);
    git(workspaceRoot, ["init", "-b", "main"]);
    git(workspaceRoot, ["remote", "add", "origin", bareRemote]);
    fs.mkdirSync(path.join(workspaceRoot, "src"), { mode: 0o700, recursive: true });
    const beforeContent = "export const version = 1;\n";
    const afterContent = "export const version = 2;\n";
    writePrivateFile(path.join(workspaceRoot, "src", "version.ts"), beforeContent, 0o644);
    git(workspaceRoot, ["add", "."]);
    git(workspaceRoot, ["commit", "-m", "Initial commit"]);
    git(workspaceRoot, ["push", "-u", "origin", "main"]);

    // Apply reviewed change to working tree
    writePrivateFile(path.join(workspaceRoot, "src", "version.ts"), afterContent, 0o644);
    const changes = [{
      path: "src/version.ts",
      expected_sha256: sha256(beforeContent),
      sha256: sha256(afterContent),
      content: afterContent
    }];
    const workspace = { id: workspaceIdForRoot(workspaceRoot), name: "repo", root: workspaceRoot };
    const timestamp = 1_798_500_000;

    // 1. allowPush: false rejects push: true
    const jobDeniedPush = makeCodexJobId();
    await assert.rejects(
      () => publishAppliedGitJob({
        workspace,
        allowedRoots: [workspaceRoot],
        privateDir,
        jobId: jobDeniedPush,
        target: { remote: "origin", baseBranch: "main", url: bareRemote, allowPush: false },
        changes,
        message: "Should reject push when allowPush is false",
        timestamp,
        push: true,
        onPrepared: () => undefined,
        onCommitted: () => undefined
      }),
      err => err?.failureKind === "git_repository_error"
    );

    // 2. Missing remote-tracking base branch rejects with git_publish_conflict
    await assert.rejects(
      () => publishAppliedGitJob({
        workspace,
        allowedRoots: [workspaceRoot],
        privateDir,
        jobId: makeCodexJobId(),
        target: { remote: "origin", baseBranch: "missing-branch", url: bareRemote, allowPush: false },
        changes,
        message: "Missing tracking base",
        timestamp,
        push: false,
        onPrepared: () => undefined,
        onCommitted: () => undefined
      }),
      err => err?.failureKind === "git_publish_conflict" && /remote-tracking base is missing/.test(err.message)
    );

    // 3. Normal local branch commit creates future-worker/<jobId> without pushing
    const job1 = makeCodexJobId();
    let preparedIntent;
    let committedCalls = 0;
    const published1 = await publishAppliedGitJob({
      workspace,
      allowedRoots: [workspaceRoot],
      privateDir,
      jobId: job1,
      target: { remote: "origin", baseBranch: "main", url: bareRemote, allowPush: false },
      changes,
      message: "Bump version to 2",
      timestamp,
      push: false,
      onPrepared: (intent) => { preparedIntent = intent; },
      onCommitted: () => { committedCalls += 1; }
    });

    assert.equal(published1.branch, `future-worker/${job1}`);
    assert.equal(published1.pushed, false);
    assert.deepEqual(preparedIntent, {
      base_oid: published1.base_oid,
      commit_oid: published1.commit_oid,
      branch: published1.branch
    });
    assert.equal(committedCalls, 1);
    assert.equal(git(workspaceRoot, ["rev-parse", `refs/heads/future-worker/${job1}`]), published1.commit_oid);
    assert.equal(git(workspaceRoot, ["show", `${published1.commit_oid}:src/version.ts`]) + "\n", afterContent);

    // 4. Idempotent replay with previous intent succeeds via canReplay without failing or re-preparing
    let replayPrepared = false;
    const replayed1 = await publishAppliedGitJob({
      workspace,
      allowedRoots: [workspaceRoot],
      privateDir,
      jobId: job1,
      target: { remote: "origin", baseBranch: "main", url: bareRemote, allowPush: false },
      changes,
      message: "Bump version to 2",
      timestamp,
      push: false,
      previous: { ...preparedIntent, committed: true },
      onPrepared: () => { replayPrepared = true; },
      onCommitted: () => { committedCalls += 1; }
    });
    assert.equal(replayPrepared, false);
    assert.equal(committedCalls, 2);
    assert.deepEqual(replayed1, published1);

    // 5. Re-running same jobId without previous intent fails with git_publish_conflict (branch already points elsewhere/exists)
    await assert.rejects(
      () => publishAppliedGitJob({
        workspace,
        allowedRoots: [workspaceRoot],
        privateDir,
        jobId: job1,
        target: { remote: "origin", baseBranch: "main", url: bareRemote, allowPush: false },
        changes,
        message: "Duplicate branch attempt",
        timestamp,
        push: false,
        onPrepared: () => undefined,
        onCommitted: () => undefined
      }),
      err => err?.failureKind === "git_publish_conflict" && /local job branch already points/.test(err.message)
    );

    // 6. Target branch already checked out (unborn ref checked out via symbolic-ref) rejects with git_publish_conflict
    const jobCheckedOut = makeCodexJobId();
    git(workspaceRoot, ["symbolic-ref", "HEAD", `refs/heads/future-worker/${jobCheckedOut}`]);
    try {
      await assert.rejects(
        () => publishAppliedGitJob({
          workspace,
          allowedRoots: [workspaceRoot],
          privateDir,
          jobId: jobCheckedOut,
          target: { remote: "origin", baseBranch: "main", url: bareRemote, allowPush: false },
          changes,
          message: "Checked-out branch collision",
          timestamp,
          push: false,
          onPrepared: () => undefined,
          onCommitted: () => undefined
        }),
        err => err?.failureKind === "git_publish_conflict" && /job branch is checked out/.test(err.message)
      );
    } finally {
      git(workspaceRoot, ["symbolic-ref", "HEAD", "refs/heads/main"]);
    }

    // 7. Push to local bare remote succeeds when allowPush: true, and replays idempotently
    const jobPush = makeCodexJobId();
    let pushIntent;
    const pushed = await publishAppliedGitJob({
      workspace,
      allowedRoots: [workspaceRoot],
      privateDir,
      jobId: jobPush,
      target: { remote: "origin", baseBranch: "main", url: bareRemote, allowPush: true },
      changes,
      message: "Push version bump",
      timestamp,
      push: true,
      onPrepared: (intent) => { pushIntent = intent; },
      onCommitted: () => undefined
    });
    assert.equal(pushed.pushed, true);
    assert.equal(git(bareRemote, ["rev-parse", `refs/heads/future-worker/${jobPush}`]), pushed.commit_oid);

    const replayedPush = await publishAppliedGitJob({
      workspace,
      allowedRoots: [workspaceRoot],
      privateDir,
      jobId: jobPush,
      target: { remote: "origin", baseBranch: "main", url: bareRemote, allowPush: true },
      changes,
      message: "Push version bump",
      timestamp,
      push: true,
      previous: { ...pushIntent, committed: true },
      onPrepared: () => { throw new Error("should not re-prepare on push replay"); },
      onCommitted: () => undefined
    });
    assert.deepEqual(replayedPush, pushed);
  }
);
