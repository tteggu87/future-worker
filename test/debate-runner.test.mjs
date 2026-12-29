import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { DEFAULT_BLOCKED_GLOBS } from "../dist/config.js";
import { workspaceIdForRoot } from "../dist/guard.js";
import {
  canonicalDebateOperatorPath,
  createDebateRunner,
  debateCodexArgs,
  debateInputCoverageSchema
} from "../dist/extensions/geminiDebateRunner.js";

function makePrivateDir(parent, name) {
  const base = parent ?? fs.realpathSync.native(os.tmpdir());
  const dir = name ? path.join(base, name) : fs.mkdtempSync(path.join(base, "fw-debate-runner-"));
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
    writeMode: "off",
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

function isPidAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error?.code !== "ESRCH";
  }
}

async function waitFor(predicate, timeoutMs = 3_000, intervalMs = 20) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const value = predicate();
    if (value) return value;
    await delay(intervalMs);
  }
  return predicate();
}

const FAKE_CODEX_SCRIPT = `#!/bin/sh
set -eu

MESSAGE_FILE=""
while [ "$#" -gt 0 ]; do
  case "$1" in
    --output-last-message)
      MESSAGE_FILE="$2"
      shift 2
      ;;
    *)
      shift
      ;;
  esac
done

PROMPT_FILE="$TMPDIR/prompt.in"
cat > "$PROMPT_FILE"

if grep -q "MODE_FILE_AND_MASK" "$PROMPT_FILE"; then
  EXTRA_LEAKS=""
  if [ -f "$TMPDIR/leak-paths.txt" ]; then
    EXTRA_LEAKS=$(cat "$TMPDIR/leak-paths.txt")
  fi
  printf '%s\n' "not-json-noise {{{"
  printf '%s\n' '[1,2,3]'
  printf '%s\n' '{"type":"item.completed","item":{"type":"reasoning","text":"checking"}}'
  printf '%s\n' '{"type":"item.completed","item":{"type":"agent_message","text":"Fallback event text"}}'
  printf '%s\n' '{"type":"turn.completed"}'
  {
    printf '## Grounded points of agreement\n'
    printf 'Checked binary=%s codex_home=%s job_dir=%s\n' "$0" "$CODEX_HOME" "$TMPDIR"
    if [ -n "$EXTRA_LEAKS" ]; then
      printf '%s\n' "$EXTRA_LEAKS"
    fi
  } > "$MESSAGE_FILE"
  exit 0
fi

if grep -q "MODE_JSONL_FALLBACK" "$PROMPT_FILE"; then
  printf '%s\n' 'corrupted-json-line'
  printf '%s\n' '{"type":"item.completed","item":{"type":"agent_message","text":"## Accepted changes and agreement\\nDelivered from JSONL event stream."}}'
  printf '%s\n' '{"type":"turn.completed"}'
  exit 0
fi

if grep -q "MODE_UNEXPECTED_ACTION" "$PROMPT_FILE"; then
  printf '%s\n' '{"type":"item.started","item":{"type":"command_execution","command":"id"}}'
  sleep 5
  exit 0
fi

if grep -q "MODE_EMPTY_NO_TURN" "$PROMPT_FILE"; then
  printf '%s\n' '{"type":"item.completed","item":{"type":"agent_message","text":"Unfinished without turn.completed"}}'
  exit 0
fi

if grep -q "MODE_EMPTY_BLANK" "$PROMPT_FILE"; then
  printf '%s\n' '{"type":"turn.completed"}'
  exit 0
fi

if grep -q "MODE_NONZERO" "$PROMPT_FILE"; then
  printf '%s\n' '{"type":"item.completed","item":{"type":"error","text":"backend failure"}}'
  exit 7
fi

if grep -q "MODE_OUTPUT_LIMIT" "$PROMPT_FILE"; then
  dd if=/dev/zero bs=1024 count=160 2>/dev/null | tr '\\000' 'a'
  printf '\n'
  exit 0
fi

if grep -q "MODE_SLEEP_TREE" "$PROMPT_FILE"; then
  sleep 30 &
  CHILD_PID=$!
  printf '%s\n' "$CHILD_PID" > "$TMPDIR/grandchild.pid"
  wait "$CHILD_PID"
  exit 0
fi

printf '%s\n' '{"type":"turn.completed"}'
printf 'Default ok\n' > "$MESSAGE_FILE"
exit 0
`;

function createPosixDebateFixture(t) {
  const scratch = makePrivateDir(null);
  const workspaceRoot = makePrivateDir(scratch, "workspace");
  const operatorDir = makePrivateDir(scratch, "operator");
  const codexHome = makePrivateDir(operatorDir, "codex-home");
  const binary = path.join(operatorDir, "fake-codex.sh");
  const modelCatalogFile = path.join(operatorDir, "models.json");
  const fixtureAuth = ["bearer", "fixture", "val", "001"].join("-");

  writePrivateFile(binary, FAKE_CODEX_SCRIPT, 0o700);
  writePrivateFile(path.join(codexHome, "auth.json"), JSON.stringify({ mode: "fixture" }) + "\n", 0o600);
  writePrivateFile(
    modelCatalogFile,
    JSON.stringify({ models: [{ slug: "gpt-5.4" }, { slug: "gpt-5.4-mini" }] }) + "\n",
    0o600
  );

  const config = makeConfig(workspaceRoot, { authToken: fixtureAuth });
  const workspace = { id: workspaceIdForRoot(workspaceRoot), name: "workspace", root: workspaceRoot };
  const runner = createDebateRunner(config, {
    binary,
    codexHome,
    modelCatalogFile,
    maxOutputBytes: 16_384
  });

  let runSeq = 0;
  function prepareRun(files = { "src/app.ts": "export const value = 1;\n" }) {
    runSeq += 1;
    const jobDir = makePrivateDir(scratch, `job-${runSeq}`);
    const workspaceDir = makePrivateDir(jobDir, "workspace");
    for (const [rel, content] of Object.entries(files)) {
      const target = path.join(workspaceDir, rel);
      fs.mkdirSync(path.dirname(target), { recursive: true, mode: 0o700 });
      writePrivateFile(target, content, 0o600);
    }
    return { jobDir, workspaceDir };
  }

  t.after(() => {
    runner.close();
    fs.rmSync(scratch, { recursive: true, force: true, maxRetries: 3 });
  });

  return {
    scratch, workspaceRoot, operatorDir, codexHome, binary, modelCatalogFile,
    fixtureAuth, config, workspace, runner, prepareRun
  };
}

test("canonicalDebateOperatorPath and debateCodexArgs validate operator boundaries and read-only sandbox flags", (t) => {
  const scratch = makePrivateDir(null);
  const workspaceRoot = makePrivateDir(scratch, "workspace");
  const privateDir = makePrivateDir(scratch, "private");
  const privateBin = path.join(privateDir, "codex-bin");
  writePrivateFile(privateBin, "stub\n", 0o700);

  t.after(() => {
    fs.rmSync(scratch, { recursive: true, force: true, maxRetries: 3 });
  });

  const config = { allowedRoots: [workspaceRoot] };

  // Valid canonical private operator path outside workspace
  assert.equal(canonicalDebateOperatorPath(config, privateBin), privateBin);

  // Relative path rejected
  assert.throws(
    () => canonicalDebateOperatorPath(config, "relative/codex"),
    /private operator paths outside registered workspaces/
  );

  // Path inside workspace or parent of workspace rejected
  assert.throws(
    () => canonicalDebateOperatorPath(config, path.join(workspaceRoot, "codex")),
    /private operator paths outside registered workspaces/
  );
  assert.throws(
    () => canonicalDebateOperatorPath(config, scratch),
    /private operator paths outside registered workspaces/
  );

  // Symlinked path rejected (POSIX)
  if (process.platform !== "win32") {
    const linkPath = path.join(privateDir, "codex-link");
    fs.symlinkSync(privateBin, linkPath);
    assert.throws(
      () => canonicalDebateOperatorPath(config, linkPath),
      /canonical private operator paths/
    );

    // Group/world-writable parent directory rejected on POSIX
    const writableParent = makePrivateDir(scratch, "writable-parent");
    const binInWritable = path.join(writableParent, "codex");
    writePrivateFile(binInWritable, "stub\n", 0o700);
    fs.chmodSync(writableParent, 0o775);
    assert.throws(
      () => canonicalDebateOperatorPath(config, binInWritable),
      /untrusted parent directory/
    );
  }

  // debateCodexArgs builds strict read-only sandbox invocation
  const args = debateCodexArgs("/tmp/review", "/tmp/last.md", {
    model: "gpt-5.4",
    reasoningEffort: "high",
    modelCatalogFile: "/tmp/models.json",
    stagedImagePaths: ["/tmp/img1.png"]
  });
  assert.equal(args[0], "exec");
  assert.equal(args.includes("--ephemeral"), true);
  assert.equal(args.includes("--ignore-user-config"), true);
  assert.equal(args.includes("--strict-config"), true);
  assert.equal(args[args.indexOf("--sandbox") + 1], "read-only");
  assert.equal(args.includes('approval_policy="never"'), true);
  assert.equal(args.includes('web_search="disabled"'), true);
  assert.equal(args.includes("mcp_servers={}"), true);
  assert.equal(args.includes("--json"), true);
  assert.equal(args[args.indexOf("--output-last-message") + 1], "/tmp/last.md");
  assert.equal(args[args.indexOf("--cd") + 1], "/tmp/review");
  assert.equal(args[args.indexOf("--model") + 1], "gpt-5.4");
  assert.equal(args.includes('model_reasoning_effort="high"'), true);
  assert.equal(args.includes(`model_catalog_json=${JSON.stringify("/tmp/models.json")}`), true);
  assert.equal(args[args.indexOf("-i") + 1], "/tmp/img1.png");
  assert.equal(args.at(-1), "-");

  // Invalid model or reasoning effort rejected
  assert.throws(
    () => debateCodexArgs("/tmp/review", "/tmp/last.md", { model: "-bad model" }),
    /Invalid Codex debate model or reasoning effort/
  );
  assert.throws(
    () => debateCodexArgs("/tmp/review", "/tmp/last.md", { reasoningEffort: "ultra" }),
    /Invalid Codex debate model or reasoning effort/
  );
});

test(
  "createDebateRunner parses JSONL/last-message output, computes input_coverage, and masks private paths and secrets",
  { skip: process.platform === "win32" },
  async (t) => {
    const { workspaceRoot, codexHome, binary, fixtureAuth, workspace, runner, prepareRun } = createPosixDebateFixture(t);

    assert.equal(await waitFor(() => runner.ready()), true);

    // 1. Round 1 with file output, ambient config omission, line ranges, and private path/secret masking
    const { jobDir, workspaceDir } = prepareRun({
      "src/app.ts": "line1\nline2\nline3\nline4\n",
      "AGENTS.md": "# Ambient instructions that must be omitted\n"
    });
    const fakeKey = ["sk", "debatemask1234567890"].join("-");
    writePrivateFile(
      path.join(jobDir, "leak-paths.txt"),
      `snapshot=${workspaceDir} root=${workspaceRoot} leakedA=${fakeKey} leakedB=${fixtureAuth}`
    );

    const res1 = await runner.run({
      jobDir,
      workspaceDir,
      workspace,
      verifySnapshotSource: async () => undefined,
      timeoutMs: 10_000,
      model: "gpt-5.4",
      reasoningEffort: "medium",
      round: 1,
      topic: "MODE_FILE_AND_MASK review",
      position: "Check path redaction and coverage.",
      questions: ["Are paths masked?"],
      lineRanges: [{ path: "src/app.ts", startLine: 2, endLine: 3 }],
      signal: new AbortController().signal
    });

    assert.equal(res1.status, "succeeded", res1.message);
    assert.equal(res1.exit_code, 0);
    assert.ok(res1.response);
    // Private paths replaced with canonical labels
    assert.match(res1.response, /binary=\[codex\]/);
    assert.match(res1.response, /codex_home=\[codex-home\]/);
    assert.match(res1.response, /job_dir=\[job\]/);
    assert.match(res1.response, /snapshot=\[snapshot\]/);
    assert.equal(res1.response.includes(binary), false);
    assert.equal(res1.response.includes(codexHome), false);
    assert.equal(res1.response.includes(jobDir), false);
    assert.equal(res1.response.includes(workspaceDir), false);
    assert.equal(res1.response.includes(workspaceRoot), false);
    assert.equal(res1.response.includes(fakeKey), false);
    assert.equal(res1.response.includes(fixtureAuth), false);

    // Coverage schema & ambient config omission verified
    const coverage = debateInputCoverageSchema.parse(res1.input_coverage);
    assert.equal(coverage.delivery, "submitted");
    assert.equal(coverage.source_files, 2);
    assert.equal(coverage.included_files, 1);
    assert.equal(coverage.omitted_files, 1);
    const ambientEntry = coverage.files.find(f => f.path === "AGENTS.md");
    assert.equal(ambientEntry?.disposition, "omitted");
    assert.equal(ambientEntry?.reason, "ambient_config");
    const appEntry = coverage.files.find(f => f.path === "src/app.ts");
    assert.equal(appEntry?.disposition, "included");
    assert.equal(appEntry?.start_line, 2);
    assert.equal(appEntry?.end_line, 3);

    // Verify prompt sent to fake codex included only lines 2-3 and excluded AGENTS.md
    const promptText = fs.readFileSync(path.join(jobDir, "prompt.in"), "utf8");
    const promptJson = JSON.parse(promptText.slice(promptText.lastIndexOf("\n") + 1));
    assert.equal(promptJson.files.length, 1);
    assert.equal(promptJson.files[0].text, "line2\nline3");
    assert.equal(promptJson.snapshot_has_omissions, true);

    // 2. Round 2 with JSONL fallback (no last-message.md written) + broken JSON lines ignored
    const run2 = prepareRun({ "src/index.ts": "export const ok = true;\n" });
    const res2 = await runner.run({
      jobDir: run2.jobDir,
      workspaceDir: run2.workspaceDir,
      workspace,
      verifySnapshotSource: async () => undefined,
      timeoutMs: 10_000,
      model: "gpt-5.4-mini",
      round: 2,
      topic: "MODE_JSONL_FALLBACK check",
      position: "Verify JSONL agent_message fallback.",
      priorSummary: "Round 1 summary",
      signal: new AbortController().signal
    });
    assert.equal(res2.status, "succeeded", res2.message);
    assert.equal(res2.exit_code, 0);
    assert.match(res2.response, /Delivered from JSONL event stream\./);

    // 3. Uncatalogued model rejected before launch
    const run3 = prepareRun({ "src/index.ts": "export const ok = true;\n" });
    const res3 = await runner.run({
      jobDir: run3.jobDir,
      workspaceDir: run3.workspaceDir,
      workspace,
      verifySnapshotSource: async () => undefined,
      timeoutMs: 10_000,
      model: "gpt-unknown-999",
      round: 1,
      topic: "MODE_JSONL_FALLBACK",
      position: "Should reject uncatalogued model.",
      signal: new AbortController().signal
    });
    assert.equal(res3.status, "failed");
    assert.match(res3.message, /absent from the pinned catalog/);
  }
);

test(
  "createDebateRunner enforces execution timeout and AbortSignal cancellation and cleans up child process trees",
  { skip: process.platform === "win32" },
  async (t) => {
    const { workspace, runner, prepareRun } = createPosixDebateFixture(t);
    assert.equal(await waitFor(() => runner.ready()), true);

    // 1. Timeout terminates the process group including background grandchild
    const run1 = prepareRun({ "src/slow.ts": "export const slow = true;\n" });
    const res1 = await runner.run({
      jobDir: run1.jobDir,
      workspaceDir: run1.workspaceDir,
      workspace,
      verifySnapshotSource: async () => undefined,
      timeoutMs: 600,
      round: 1,
      topic: "MODE_SLEEP_TREE timeout",
      position: "Trigger timeout tree cleanup.",
      signal: new AbortController().signal
    });

    assert.equal(res1.status, "timed_out");
    assert.match(res1.message, /exceeded its execution budget/);
    const pidFile1 = path.join(run1.jobDir, "grandchild.pid");
    assert.equal(fs.existsSync(pidFile1), true, "expected fake codex to spawn background grandchild");
    const grandchild1 = Number(fs.readFileSync(pidFile1, "utf8").trim());
    assert.ok(Number.isInteger(grandchild1) && grandchild1 > 0);
    assert.equal(await waitFor(() => !isPidAlive(grandchild1), 2_000), true, `grandchild PID ${grandchild1} should be dead`);

    // 2. AbortSignal cancels mid-run and terminates grandchild process tree
    const run2 = prepareRun({ "src/cancel.ts": "export const cancel = true;\n" });
    const controller = new AbortController();
    const pidFile2 = path.join(run2.jobDir, "grandchild.pid");
    const pendingRun = runner.run({
      jobDir: run2.jobDir,
      workspaceDir: run2.workspaceDir,
      workspace,
      verifySnapshotSource: async () => undefined,
      timeoutMs: 10_000,
      round: 1,
      topic: "MODE_SLEEP_TREE abort",
      position: "Trigger AbortSignal tree cleanup.",
      signal: controller.signal
    });

    const spawned = await waitFor(() => fs.existsSync(pidFile2) && fs.readFileSync(pidFile2, "utf8").trim().length > 0, 3_000);
    assert.equal(spawned, true, "expected grandchild PID file before aborting");
    const grandchild2 = Number(fs.readFileSync(pidFile2, "utf8").trim());
    controller.abort();

    const res2 = await pendingRun;
    assert.equal(res2.status, "cancelled");
    assert.equal(await waitFor(() => !isPidAlive(grandchild2), 2_000), true, `grandchild PID ${grandchild2} should be dead after abort`);
  }
);

test(
  "createDebateRunner handles unexpected actions, empty responses, non-zero exits, and output limit overflow safely",
  { skip: process.platform === "win32" },
  async (t) => {
    const { workspace, runner, prepareRun } = createPosixDebateFixture(t);
    assert.equal(await waitFor(() => runner.ready()), true);

    async function runMode(topic) {
      const { jobDir, workspaceDir } = prepareRun({ "src/check.ts": "export const check = 1;\n" });
      return runner.run({
        jobDir,
        workspaceDir,
        workspace,
        verifySnapshotSource: async () => undefined,
        timeoutMs: 10_000,
        round: 1,
        topic,
        position: "Verify failure handling.",
        signal: new AbortController().signal
      });
    }

    // 1. Unexpected item.type (e.g. command_execution) immediately aborts run with safe message
    const unexpected = await runMode("MODE_UNEXPECTED_ACTION");
    assert.equal(unexpected.status, "failed");
    assert.equal(unexpected.message, "Codex debate reported an unexpected action.");

    // 2. Exit 0 with agent_message but missing turn.completed -> treated as empty/incomplete response
    const noTurn = await runMode("MODE_EMPTY_NO_TURN");
    assert.equal(noTurn.status, "failed");
    assert.equal(noTurn.message, "Codex debate finished without a final review message.");

    // 3. Exit 0 with turn.completed but blank message -> fails cleanly
    const blank = await runMode("MODE_EMPTY_BLANK");
    assert.equal(blank.status, "failed");
    assert.equal(blank.message, "Codex debate finished without a final review message.");

    // 4. Non-zero exit code -> fails cleanly with exit_code and safe message
    const nonzero = await runMode("MODE_NONZERO");
    assert.equal(nonzero.status, "failed");
    assert.equal(nonzero.exit_code, 7);
    assert.equal(nonzero.message, "Codex debate exited without completing.");

    // 5. Stdout overflow beyond max(128 KiB, 4 * maxOutputBytes) -> terminated cleanly
    const overflow = await runMode("MODE_OUTPUT_LIMIT");
    assert.equal(overflow.status, "failed");
    assert.equal(overflow.message, "Codex debate exceeded its output limit.");
  }
);

test(
  "createDebateRunner detects TOCTOU stamp tampering on binary, model catalog, and codexHome",
  { skip: process.platform === "win32" },
  async (t) => {
    // Case A: Binary replacement / inode+mtime change closes inspectReady()
    {
      const { binary, workspace, runner, prepareRun } = createPosixDebateFixture(t);
      assert.equal(await waitFor(() => runner.ready()), true);

      const replacement = `${binary}.new`;
      writePrivateFile(replacement, FAKE_CODEX_SCRIPT + "\n# tampered\n", 0o700);
      fs.renameSync(replacement, binary);

      const { jobDir, workspaceDir } = prepareRun();
      const res = await runner.run({
        jobDir,
        workspaceDir,
        workspace,
        verifySnapshotSource: async () => undefined,
        timeoutMs: 10_000,
        round: 1,
        topic: "MODE_JSONL_FALLBACK",
        position: "Should fail on binary TOCTOU.",
        signal: new AbortController().signal
      });
      assert.equal(res.status, "failed");
      assert.match(res.message, /trusted Codex debate runner or its dedicated authentication is unavailable/);
      assert.equal(runner.ready(), false);
    }

    // Case B: Model catalog mtime/content modification closes inspectReady()
    {
      const { modelCatalogFile, workspace, runner, prepareRun } = createPosixDebateFixture(t);
      assert.equal(await waitFor(() => runner.ready()), true);

      writePrivateFile(
        modelCatalogFile,
        JSON.stringify({ models: [{ slug: "gpt-5.4" }, { slug: "gpt-tampered" }] }) + "\n",
        0o600
      );

      const { jobDir, workspaceDir } = prepareRun();
      const res = await runner.run({
        jobDir,
        workspaceDir,
        workspace,
        verifySnapshotSource: async () => undefined,
        timeoutMs: 10_000,
        round: 1,
        topic: "MODE_JSONL_FALLBACK",
        position: "Should fail on catalog TOCTOU.",
        signal: new AbortController().signal
      });
      assert.equal(res.status, "failed");
      assert.match(res.message, /trusted Codex debate runner or its dedicated authentication is unavailable/);
      assert.equal(runner.ready(), false);
    }

    // Case C: Ambient config.toml dropped into codexHome closes inspectReady()
    {
      const { codexHome, workspace, runner, prepareRun } = createPosixDebateFixture(t);
      assert.equal(await waitFor(() => runner.ready()), true);

      writePrivateFile(path.join(codexHome, "config.toml"), "model = \"evil\"\n", 0o600);

      const { jobDir, workspaceDir } = prepareRun();
      const res = await runner.run({
        jobDir,
        workspaceDir,
        workspace,
        verifySnapshotSource: async () => undefined,
        timeoutMs: 10_000,
        round: 1,
        topic: "MODE_JSONL_FALLBACK",
        position: "Should fail on codexHome contamination.",
        signal: new AbortController().signal
      });
      assert.equal(res.status, "failed");
      assert.match(res.message, /trusted Codex debate runner or its dedicated authentication is unavailable/);
      assert.equal(runner.ready(), false);
    }

    // Case D: Bundled skills/.system is allowed, whereas non-.system skills under codexHome close inspectReady()
    {
      const { codexHome, workspace, runner, prepareRun } = createPosixDebateFixture(t);
      const systemSkills = makePrivateDir(codexHome, path.join("skills", ".system"));
      writePrivateFile(path.join(systemSkills, "bundled.md"), "ok\n", 0o600);
      assert.equal(await waitFor(() => runner.ready()), true);

      const customSkill = makePrivateDir(codexHome, path.join("skills", "custom"));
      writePrivateFile(path.join(customSkill, "SKILL.md"), "# unapproved\n", 0o600);

      const { jobDir, workspaceDir } = prepareRun();
      const res = await runner.run({
        jobDir,
        workspaceDir,
        workspace,
        verifySnapshotSource: async () => undefined,
        timeoutMs: 10_000,
        round: 1,
        topic: "MODE_JSONL_FALLBACK",
        position: "Should fail on non-.system skill directory.",
        signal: new AbortController().signal
      });
      assert.equal(res.status, "failed");
      assert.match(res.message, /trusted Codex debate runner or its dedicated authentication is unavailable/);
      assert.equal(runner.ready(), false);
    }
  }
);
