---
title: Repo Memory Log
type: meta
status: active
source_of_truth: false
---

# Repo Memory Log

Chronological maintenance log for durable repo-docs work.
This page preserves working context; it is not canonical runtime truth.

## Entries

### 2027-01-01 - Reverse-proxy HTTP Keep-Alive alignment (`HTTP_SERVER_TIMEOUTS`) and Cloudflare single-ingress operational cutover

- Updated: `src/http.ts`, `bin/future-worker.mjs`, `test/healthz-diagnostics.test.mjs`, [completed plan](../../docs/plans/cloudflare-single-ingress-plan.ko.md), [plans index](../../docs/plans/README.md), [current state](../../docs/CURRENT_STATE.md), [entrypoints](../../docs/repo-map/ENTRYPOINTS.md), and [impact summary](../../docs/IMPACT_SUMMARY.md).
- Summary: Extracted and raised `HTTP_SERVER_TIMEOUTS` (`keepAliveTimeout: 120_000`, `headersTimeout: 125_000`, `requestTimeout: 135_000`) in `src/http.ts` and shared it with `bin/future-worker.mjs` so idle sockets outlive common 90s reverse-proxy keep-alives; synchronized `FutureWorker-Aside/runtime`, switched `~/.cloudflared/config.yml` to `protocol: http2`, cut over `FutureWorker-Aside` to a single Cloudflare LaunchAgent (`local.futureworker.aside.cf` on `:8800`, `https://fw.tteggu.cc/mcp`), and archived legacy Tailscale/duplicate CF files.
- Evidence: `rm -rf dist && TZ=UTC npm test` passed **101/101** on macOS arm64 (Node.js v24.14.1); `manage.mjs status` reported `ok: true, running: true, registered: true, url: "https://fw.tteggu.cc/mcp"`; `repo_docs.py drift` returned 0 items and `repo_docs.py gate --gear full --finalize` / `--verify-finalized` passed with 0 errors and 0 warnings.
- Next check: Monitor long-lived `cloudflared` HTTP/2 stability and confirm GitHub Actions macOS + Windows CI green after push.

### 2026-12-29 - Post-review cleanup: retire dead validationPresets.ts, relocate loadVisualProfile to profileStore.ts, and clean leftovers

- Updated: `src/profileStore.ts`, `src/validationPresets.ts` (removed), `src/visualQa/{runner,driveRclone}.ts`, `src/compat.ts`, `src/guardedRipgrep.ts`, `test/visual-qa-full.test.mjs`, [symbol graph](../../docs/repo-map/SYMBOL_GRAPH.md), and [impact summary](../../docs/IMPACT_SUMMARY.md).
- Summary: Relocated `loadVisualProfile` and its private-file security checks to `src/profileStore.ts`, deleted unreachable `src/validationPresets.ts` and unused `COMPAT_ENV.VALIDATION_PRESETS_FILE` / `nonEmptyEnv` / `codexProHome` / `readWorkspaceProfile`, aligned two stale caller labels in `docs/repo-map/SYMBOL_GRAPH.md`, and added `loadVisualProfile` boundary regression coverage.
- Evidence: Clean build (`rm -rf dist && TZ=UTC npm test`) passed **100/100** tests on macOS arm64 (Node.js v24.14.1); `repo_docs.py drift` returned 0 items and `repo_docs.py gate --gear full --finalize` / `--verify-finalized` passed with 0 errors and 0 warnings.
- Next check: Confirm GitHub Actions macOS + Windows CI green on pushed commit (runtime restart skipped by request since external behavior is unchanged).

### 2026-12-29 - Milestone 4: Final plan closure, docs/wiki sync, and FutureWorker-Aside runtime rollout

- Updated: [completed plan](../../docs/plans/hardening-cleanup-ux-plan.ko.md), [plans index](../../docs/plans/README.md), [roadmap](../../docs/ROADMAP.md), [current state](../../docs/CURRENT_STATE.md), [impact summary](../../docs/IMPACT_SUMMARY.md), and [memory index](index.md).
- Summary: Marked `docs/plans/hardening-cleanup-ux-plan.ko.md` `status: Completed`, moved it to the Completed section of `docs/plans/README.md`, reconciled `docs/ROADMAP.md`, `docs/CURRENT_STATE.md`, and `wiki/_meta/index.md` for all completed Phase 1–4 milestones, and verified final `TZ=UTC npm test` and Repo Docs full gate prior to syncing `FutureWorker-Aside/runtime`.
- Evidence: `TZ=UTC npm test` passed **99/99** on macOS arm64 (Node.js v24.14.1); `repo_docs.py drift` returned 0 items and `repo_docs.py gate --gear full --finalize` / `--verify-finalized` passed with 0 errors and 0 warnings.
- Next check: Monitor remaining roadmap priorities (`bashRuntimeStatus` alignment and granular `intelligence/` manifests) in [roadmap](../../docs/ROADMAP.md).

### 2026-12-29 - Milestone 3 Batch B: Phase 2 one-way DAG split for debate runner, job queue, VM runner, and checkpoint

- Updated: `src/extensions/{geminiDebateRunner,geminiDebatePrompt,geminiJobQueue,geminiJobRecovery,geminiJobs,geminiVmProtocol,checkpoint,checkpointMetadata}.ts`, [layers](../../docs/LAYERS.md), [module map](../../docs/repo-map/MODULES.md), [symbol graph](../../docs/repo-map/SYMBOL_GRAPH.md), and [impact summary](../../docs/IMPACT_SUMMARY.md).
- Summary: Completed Phase 2 Batch B with pure structural one-way DAG splits (1 commit per module, 100% public export preservation, 0 external caller/test changes): B1 `geminiDebateRunner.ts` -> `geminiDebatePrompt.ts` (`ce25b53`), B2 `geminiJobQueue.ts` -> `geminiJobRecovery.ts` (`3134c44`), B3 `geminiJobs.ts` -> `geminiVmProtocol.ts` (`2614d61`), and B4 `checkpoint.ts` -> `checkpointMetadata.ts` (`ccc1858`).
- Evidence: Full `npm test` passed **99/99** after each commit (macOS arm64, Node.js v24.14.1); `repo_docs.py gate --gear full --finalize` passed with 0 errors and 0 warnings.
- Next check: Execute Milestone 4 (plan completion, final docs/wiki closure, `TZ=UTC npm test`, CI green check, and `FutureWorker-Aside/runtime` sync + safe `demo443` reload).

### 2026-12-29 - Milestone 3 Batch A: Phase 2 one-way DAG split for workspace, skillsCatalog, and bashJobs

- Updated: `src/tools/{workspace,workspaceOpen,workspaceSearch}.ts`, `src/extensions/{skillsCatalog,skillsFrontmatter,skillsMatcher}.ts`, `src/bashJobs.ts`, [layers](../../docs/LAYERS.md), [module map](../../docs/repo-map/MODULES.md), [symbol graph](../../docs/repo-map/SYMBOL_GRAPH.md), and [impact summary](../../docs/IMPACT_SUMMARY.md).
- Summary: Split `src/tools/workspace.ts` into `workspaceOpen.ts` + `workspaceSearch.ts` (`bb20c7a`), `src/extensions/skillsCatalog.ts` into `skillsFrontmatter.ts` + `skillsMatcher.ts` (`658a0c9`), and `BashJobManager.submit()` into private `prepareBashJobExecution()` + `spawnManagedBashJob()` helpers (`fe04e0f`), preserving 100% public exports with zero caller/test modifications.
- Evidence: Full `npm test` passed **99/99** after each commit (macOS arm64, Node.js v24.14.1); `repo_docs.py gate --gear full --finalize` passed with 0 errors and 0 warnings.
- Next check: Execute Milestone 3 Batch B (B1 `geminiDebateRunner`, B2 `geminiJobQueue`, B3 `geminiJobs`, B4 `checkpoint`).

### 2026-12-29 - Milestone 2: Phase 3 compat/security cleanup + Phase 4 setup UX + Windows EBUSY fix

- Updated: `src/compat.ts`, 20 `src/` and 4 `test/` files, `bin/setup.mjs`, `test/setup.test.mjs`, `test/bash-jobs.test.mjs`, `README.md`, `README.en.md`, [current state](../../docs/CURRENT_STATE.md), [layers](../../docs/LAYERS.md), [module map](../../docs/repo-map/MODULES.md), [symbol graph](../../docs/repo-map/SYMBOL_GRAPH.md), and [impact summary](../../docs/IMPACT_SUMMARY.md).
- Summary: Consolidated all 12 `CODEXPRO_*` compatibility sites into `src/compat.ts` (`2d6d968`), removed always-true `geminiProfile` branches and dead config/Bash fields (`f569dd5`), reordered `bin/setup.mjs` permissions least-to-most privilege (`1/read`, `2/edit`, `s/safe`, `f/full`) with uppercase `FULL` confirmation on legacy `3` (`9b0aac5`), and added retry options to `test/bash-jobs.test.mjs` temp cleanup (`5906857`).
- Evidence: `rg` dead-field check returned 0 matches; full `npm test` passed **99/99** (macOS arm64, Node.js v24.14.1); `repo_docs.py gate --gear full --finalize` passed with 0 errors and 0 warnings.
- Next check: Execute Milestone 3 — Phase 2 (one-way DAG split of 7 >700-line modules across Batch A and Batch B).

### 2026-12-29 - Phase 1 Step 1.4: extract builtinWebServer and add deterministic Visual QA server/proxy/readiness tests

- Updated: `src/visualQa/builtinWebServer.ts`, `src/visualQa/builtinWebAdapter.ts`, `test/builtin-web-adapter.test.mjs`, [impact summary](../../docs/IMPACT_SUMMARY.md).
- Summary: Extracted Playwright-independent static file serving, loopback-restricted proxy, and `waitUntilReady` helpers from `src/visualQa/builtinWebAdapter.ts` into `src/visualQa/builtinWebServer.ts` and added 3 deterministic Playwright-free test suites covering static path/symlink/hardlink/policy isolation, proxy origin/header/CONNECT/upgrade/abort guards, and readiness failure recovery.
- Evidence: Full `npm test` passed **85/85** (macOS arm64, Node.js v24.14.1) and `repo_docs.py gate --gear full --finalize` passed with 0 errors and 0 warnings.
- Next check: Execute Milestone 2 (Phase 3 `src/compat.ts` + `geminiProfile` cleanup, and Phase 4 `bin/setup.mjs` UX).

### 2026-12-29 - Phase 1 Step 1.3: deterministic tests for GeminiCodexTasks, GeminiJobQueue recovery, and publishAppliedGitJob

- Updated: `test/codex-tasks-and-git-publish.test.mjs`, [stabilization & cleanup plan](../../docs/plans/hardening-cleanup-ux-plan.ko.md), [plans index](../../docs/plans/README.md), and [impact summary](../../docs/IMPACT_SUMMARY.md).
- Summary: Added deterministic unit tests (zero production edits) covering `validateGitPublishTarget` boundaries, `GeminiCodexTasks` Unix-socket mock worker failures (`worker_offline`, `worker_verification_failed`, malformed frames, no-op completion, `operation_id` replay/conflict, and `parent_job_id` rework plan/snapshot-path checks), `GeminiJobQueue` cancellation + deferred host recovery retry + restart scratch cleanup, and `publishAppliedGitJob` bare-repo branch commits, `canReplay` idempotency, checked-out/missing-base/`allowPush: false` conflicts, and push replay.
- Evidence: `node --test test/codex-tasks-and-git-publish.test.mjs` passed **4/4**, full `npm test` passed **82/82** (macOS arm64, Node.js v24.14.1), and `repo_docs.py gate --gear full --finalize` passed with 0 errors and 0 warnings.
- Next check: Execute Phase 1 Step 1.4 (`test/builtin-web-adapter.test.mjs`).

### 2026-12-29 - Phase 1 Step 1.2: deterministic failure-recovery and TOCTOU tests for geminiDebateRunner

- Updated: `test/debate-runner.test.mjs`, [stabilization & cleanup plan](../../docs/plans/hardening-cleanup-ux-plan.ko.md), [plans index](../../docs/plans/README.md), and [impact summary](../../docs/IMPACT_SUMMARY.md).
- Summary: Added deterministic `0700` `fake-codex.sh` subprocess and cross-platform boundary tests (`canonicalDebateOperatorPath`, `debateCodexArgs`) covering JSONL/`--output-last-message` parsing, `input_coverage` ambient exclusion & line ranges, `[snapshot]`/`[job]`/`[codex-home]`/`[codex]` + secret masking, timeout & `AbortSignal` grandchild process-tree cleanup, unexpected action / blank response / non-zero exit / stdout overflow failures, and TOCTOU stamp & `codexHome` tamper detection.
- Evidence: `node --test test/debate-runner.test.mjs` passed **5/5**, full `npm test` passed **78/78** (macOS arm64, Node.js v24.14.1), and `repo_docs.py gate --gear full --finalize` passed with 0 errors and 0 warnings.
- Next check: Execute Phase 1 Step 1.3 (`test/codex-tasks-and-git-publish.test.mjs`).

### 2026-12-29 - Phase 1 Step 1.1: deterministic failure-recovery tests for VisualPublisher

- Updated: `test/drive-publisher.test.mjs`, [stabilization & cleanup plan](../../docs/plans/hardening-cleanup-ux-plan.ko.md), [plans index](../../docs/plans/README.md), and [impact summary](../../docs/IMPACT_SUMMARY.md).
- Summary: Added deterministic in-memory `FakeVisualDrive` unit tests via `VisualPublisherOptions.connect` (no production edits, no network/rclone) covering normal publish + overview/diff/manifest/retention retirement, staging upload failure & `AbortSignal` rollback/`recoverWorkspace()` idempotent cleanup, `committing` journal recovery (pre-write grace window vs. post-write remote pointer detection), and conflict/corruption defenses (`latest.json` tamper, `staging-<runId>` collision, alias hijack, invalid `diffFileName`, duplicate Drive IDs, corrupted `result.json`/`index.json`).
- Evidence: `node --test test/drive-publisher.test.mjs` passed **4/4**, full `npm test` passed **73/73** (macOS arm64, Node.js v24.14.1), and `repo_docs.py gate --gear full --finalize` passed with 0 errors and 0 warnings.
- Next check: Execute Phase 1 Step 1.2 (`test/debate-runner.test.mjs`).

### 2026-12-29 - Phase 0 Codex review hardening (fail-closed blocked-path diff filter, plumbing unborn detection, Windows diff error propagation)

- Updated: `src/gitOps.ts`, `src/gitReview.ts`, `src/tools/git.ts`, `src/extensions/checkpoint.ts`, `test/dev-tools.test.mjs`, [stabilization & cleanup plan](../../docs/plans/hardening-cleanup-ux-plan.ko.md), and [impact summary](../../docs/IMPACT_SUMMARY.md).
- Summary: Addressed independent `codex_debate` findings over `99afe9e` (which already passed GitHub Actions Run #52481504665 on macOS + Windows): removed `--relative` mismatch and enforced fail-closed `PathGuard` blocked-path filtering with `--no-renames` in `readGitReviewDiff`, capped deferred filenames to 160 chars in `appendDeferredDiffNote`, switched `readGitLogStructured` unborn detection from English stderr matching to `rev-parse` plumbing, propagated Windows diff errors in `src/tools/git.ts`, and aligned `checkpoint.ts` verifier with `bytes_and_mode`.
- Evidence: Host `npm test` passed **69/69** tests (macOS arm64, Node.js v24.14.1) and `repo_docs.py gate --gear full --finalize` passed with 0 errors and 0 warnings.
- Next check: Confirm GitHub Actions macOS + Windows CI green on pushed commit, sync & restart `FutureWorker-Aside/runtime`, then start Phase 1 Step 1.1 (`test/drive-publisher.test.mjs`).

### 2026-12-29 - Phase 0 cross-platform CI stabilization (macOS UTC Git log + Windows apply_patch/checkpoint/git parity) & plan refinement

- Updated: `src/gitReview.ts`, `src/gitOps.ts`, `src/extensions/{geminiWorkspace,geminiPatch,checkpoint}.ts`, `src/tools/{git,workspace}.ts`, `test/{bash-policy,dev-tools}.test.mjs`, [current state](../../docs/CURRENT_STATE.md), [module map](../../docs/repo-map/MODULES.md), [symbol graph](../../docs/repo-map/SYMBOL_GRAPH.md), [stabilization & cleanup plan](../../docs/plans/hardening-cleanup-ux-plan.ko.md), [plans index](../../docs/plans/README.md), [impact summary](../../docs/IMPACT_SUMMARY.md), and [memory index](index.md).
- Summary: Resolved all 8 CI failures identified in GitHub Actions Run #52430408068 (macOS UTC `Z` `git log` rejection, Windows `apply_patch`/checkpoint Linux-only `/bin/cp` metadata error, Windows `git diff` lockfile deferral & `open_workspace`/`git` log schema parity, and Windows `--bash-policy` CLI `LocalAppData` stateDir), incorporated `codex_debate` hardening (`--relative` + `PathGuard` filtering, `LC_ALL=C` + 20s timeout), and refined the 4-phase plan with completed Phase 0 and review guardrails.
- Evidence: Host `npm test` passed **69/69** tests (macOS arm64, Node.js v24.14.1) and `repo_docs.py gate --gear full --finalize` passed with 0 errors and 0 warnings.
- Next check: Verify GitHub Actions macOS + Windows CI green, deploy runtime snapshot to `FutureWorker-Aside`, then begin Phase 1 Step 1.1 (`test/drive-publisher.test.mjs`).

### 2026-12-29 - Authored stabilization, module cleanup, and setup UX implementation plan

- Updated: [stabilization & cleanup plan](../../docs/plans/hardening-cleanup-ux-plan.ko.md), [plans index](../../docs/plans/README.md), [roadmap](../../docs/ROADMAP.md), [impact summary](../../docs/IMPACT_SUMMARY.md), and [memory index](index.md).
- Summary: Created a 4-phase plan covering (1) failure-recovery unit tests for `drivePublisher`, `geminiDebateRunner`, `geminiCodexTasks`, `gitPublishEngine`, and `builtinWebAdapter`, (2) one-way DAG decomposition of 7 remaining 700+ line modules, (3) `src/compat.ts` consolidation for 12 `CODEXPRO_*` sites and removal of 37 `geminiProfile`/`geminiMode`/`geminiFileTools`/`geminiSharedRoute` branches, and (4) least-to-most-privilege `bin/setup.mjs` permission UX with safe legacy `3` confirmation.
- Evidence: Verified exact line counts and symbol/grep inventories against `HEAD` (`90401a0`); `repo_docs.py gate --gear full --finalize` passed with 0 errors and 0 warnings.
- Next check: Execute Phase 1 Step 1.1 (`test/drive-publisher.test.mjs`).

### 2026-12-29 - Async Bash review hardening (bashStreamBuffer extraction, Windows UTF-8/secret seam defense, monotonic timing, waiter cap, and edge tests)

- Updated: [current state](../../docs/CURRENT_STATE.md), [layers](../../docs/LAYERS.md), [module map](../../docs/repo-map/MODULES.md), [symbol graph](../../docs/repo-map/SYMBOL_GRAPH.md), [impact summary](../../docs/IMPACT_SUMMARY.md), `src/bashStreamBuffer.ts`, `src/bashJobs.ts`, `src/tools/{bash,geminiJobs,status}.ts`, and `test/bash-jobs.test.mjs`.
- Summary: Extracted `HeadTailStreamBuffer` to `src/bashStreamBuffer.ts` with Windows UTF-8 seam snapping and long-line split-secret protection, switched `BashJobManager` durations to monotonic `performance.now()`, enforced `MAX_WAITERS_PER_JOB`/`MAX_WAIT_GROUPS` and `assertBashSession`, aligned `status`/`bash` `wait_ms` guidance, and added HTTP disconnect survival, idle `policyTimer`, `backend.close()`, waiter-cap, and Korean UTF-8 seam regression tests.
- Evidence: Host `npm test` passed **68/68** tests (macOS arm64, Node.js v24.14.1) and `repo_docs.py gate --gear full --finalize` passed with 0 errors and 0 warnings.
- Next check: Continue [roadmap](../../docs/ROADMAP.md) priorities.

### 2026-12-29 - In-memory async background Bash (BashJobManager) with Wait-Then-Detach and policy kill switch

- Updated: [current state](../../docs/CURRENT_STATE.md), [layers](../../docs/LAYERS.md), [module map](../../docs/repo-map/MODULES.md), [symbol graph](../../docs/repo-map/SYMBOL_GRAPH.md), [impact summary](../../docs/IMPACT_SUMMARY.md), [README](../../README.md), [English README](../../README.en.md), `src/bashJobs.ts`, `src/bashOps.ts`, `src/http.ts`, `src/mcp.ts`, `src/tools/{bash,geminiJobs,status}.ts`, and `test/{bash-jobs,smoke}.test.mjs`.
- Summary: Implemented in-memory `BashJobManager` (`src/bashJobs.ts`) integrated into existing `bash`, `status`, and `workspace_job` tools (0 new tools), incorporating `codex_debate` review hardening (per-root full-Bash `allowedUnderSafe` policy alignment, owned Head+Tail buffers with raw UTF-8 newline seam snapping, synchronous `cwd` directory validation, pre-spawn abort guard, and fault-isolated telemetry reporting).
- Evidence: Host `npm test` passed **66/66** tests (macOS arm64, Node.js v24.14.1) and `repo_docs.py gate --gear full --finalize` passed with 0 errors and 0 warnings.
- Next check: Continue [roadmap](../../docs/ROADMAP.md) priorities.

### 2026-12-29 - MCP tool description, schema UX polish, and codex_debate default wait

- Updated: [impact summary](../../docs/IMPACT_SUMMARY.md), `src/tools/{files,workspace,visualQa,checkpoint,geminiJobs,jobWait,debate,status}.ts`, and `test/optin-extensions.test.mjs`.
- Summary: Added 1-line `apply_patch.changes` create/replace/edit examples and explicit `null` guidance, documented `open_workspace.read_files` SHA-256 output, filled missing `visual_qa` parameter descriptions, reordered `checkpoint`/`visual_qa`/`workspace_job` descriptions & enums action-first, defaulted `codex_debate`/`get_codex_debate` `wait_ms` to `debate.waitLimit` (45s), and noted `get_codex_debate` boundary on `status`.
- Evidence: Host `npm test` passed **64/64** tests (macOS arm64, Node.js v24.14.1) and `repo_docs.py gate --gear full --finalize` passed with 0 errors and 0 warnings.
- Next check: Continue [roadmap](../../docs/ROADMAP.md) priorities.

### 2026-12-29 - Guarded lstat precondition check for apply_patch file creation

- Updated: [impact summary](../../docs/IMPACT_SUMMARY.md) and `src/extensions/geminiPatch.ts`.
- Summary: Updated `applyGeminiEdits` so `isCreate` (`expected_sha256: null`) checks existing path occupancy via `fsp.lstat` before reading file contents, immediately rejecting pre-existing files, directories, symlinks, or binary/oversized files without unnecessary reads.
- Evidence: Host `npm test` passed **64/64** tests (macOS arm64, Node.js v24.14.1) and `repo_docs.py gate --gear full --finalize` passed with 0 errors and 0 warnings.
- Next check: Continue [roadmap](../../docs/ROADMAP.md) priorities.

### 2026-12-29 - Core 1 & Core 2 turn-budget optimization (unified apply_patch, Full Bash batch, 45s debate wait, compound open_workspace & search)

- Updated: [current state](../../docs/CURRENT_STATE.md), [module map](../../docs/repo-map/MODULES.md), [symbol graph](../../docs/repo-map/SYMBOL_GRAPH.md), [impact summary](../../docs/IMPACT_SUMMARY.md), [README](../../README.md), and [English README](../../README.en.md).
- Summary: Retired standalone `write` by unifying file creation (`expected_sha256: null` + `content`), full replacement (`content`), and partial `edits` into `apply_patch.changes[]`; opened `bash.commands[]` (up to 8 commands) to Full Bash; raised `codex_debate` `wait_ms` cap to 45s; added `include_inspect`/`include_git_log`/`read_files` to `open_workspace` and `queries[]`/`include_sha256` to `search`.
- Evidence: Host `npm test` (`npm run build && node --test`) passed **64/64** tests on macOS arm64 (Node.js v24.14.1), including new compound `open_workspace` and multi-query `search` + direct `apply_patch` regressions.
- Next check: Monitor live web Gemini sessions for turn-call reduction and continue [roadmap](../../docs/ROADMAP.md) priorities.

### 2026-12-28 - Guarded ripgrep hardening, Bash module split, and repo-docs alignment

- Updated: [current state](../../docs/CURRENT_STATE.md), [layers](../../docs/LAYERS.md), [roadmap](../../docs/ROADMAP.md), [module map](../../docs/repo-map/MODULES.md), [symbol graph](../../docs/repo-map/SYMBOL_GRAPH.md), [completed MCP plan](../../docs/plans/sleek-mcp-architecture.ko.md), [plans index](../../docs/plans/README.md), [impact summary](../../docs/IMPACT_SUMMARY.md), and [memory index](index.md).
- Summary: Fixed macOS Homebrew `0775` admin-group directory rejection in `src/guardedRipgrep.ts` while keeping executable file checks strict (`0o022 === 0`), added component-by-component directory and symlink-chain validation plus non-empty override precedence, split `src/bashOps.ts` into a one-way DAG (`bashPolicy.ts` <- `bashEnv.ts` <- `bashOps.ts`) with full re-exports, and filled empty Repo Docs/Wiki scaffolds.
- Evidence: Host `npm test` (`npm run build && node --test`) passed **63/63** tests on macOS arm64 (Node.js v24), including live MCP regex search and symlink-chain regressions in `test/guarded-ripgrep.test.mjs`.
- Next check: Prioritize failure-recovery unit tests for large extensions and track `geminiProfile` / `CODEXPRO_*` cleanup in [roadmap](../../docs/ROADMAP.md).

### 2026-12-21 - MCP status and analysis refactor

- Updated: [current state](../../docs/CURRENT_STATE.md), [module map](../../docs/repo-map/MODULES.md), [symbol graph](../../docs/repo-map/SYMBOL_GRAPH.md), and [impact summary](../../docs/IMPACT_SUMMARY.md).
- Summary: Implemented the read-only status hub, shared legacy readers, centralized manifest classification, diverse important-file ranking, and structured search status and presentation.
- Evidence: TypeScript build and new regression tests passed. The full `npm test` run passed 35 of 61 tests. The other 26 failed when the execution sandbox denied localhost listeners. All 11 developer tool tests also passed in an in-memory MCP diagnostic run.
- Next check: rerun `npm test` with localhost listeners permitted to complete the [active plan](../../docs/plans/sleek-mcp-architecture.ko.md).

### 2026-12-21 - Initial Bootstrap

- Updated: [repository rules](../../AGENTS.md), [current docs](../../docs/README.md), and [repo memory](index.md)
- Optional contracts: when `intelligence/` exists, link the relevant manifest or registry file here; do not emit a link before the target exists.
- Summary: Created the lightweight repo memory profile.
- Reading path: [memory index](index.md) -> [current state](../../docs/CURRENT_STATE.md) -> linked canonical implementation
- Evidence confidence: medium
- Remaining drift: none recorded
- Next check: keep this log current after substantial analysis, plan, review, or drift resolution work.
