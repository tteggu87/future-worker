---
status: Active
source_of_truth: Yes
last_updated: 2027-01-01
superseded_by: N/A
---

# Current State

## Active Entrypoints

- `bin/future-worker.mjs` (`npm start` / `node bin/future-worker.mjs`): primary CLI supporting `setup`, `serve`, `enroll`, and `visual-qa-init`.
- `Future Worker.command` / `Future Worker.bat`: OS launcher wrappers for macOS and Windows.
- `src/http.ts` -> `dist/http.js`: local HTTP + MCP transport server behind OAuth gateway and optional Tailscale Funnel or reverse-proxy ingress (`HTTP_SERVER_TIMEOUTS`: `keepAliveTimeout: 120_000`, `headersTimeout: 125_000`, `requestTimeout: 135_000`, shared with `bin/future-worker.mjs`).
- `src/mcp.ts` -> `dist/mcp.js`: MCP server wiring workspace tools, published skills, checkpoints, and visual QA.

## Runtime Shape

- `bin/`: CLI parsing, instance settings (`bin/instance.mjs`), interactive setup (`bin/setup.mjs`), Tailscale ingress (`bin/tailscale.mjs`), and visual QA init (`bin/visualQaInit.mjs`).
- `gateway/`: OAuth 2.0 / PKCE authorization and SQLite token/client state (`gateway/gemini.mjs`, `gateway/state.mjs`, `gateway/windows-state.mjs`).
- `src/`: TypeScript core compiled to `dist/` via `npm run build` (`tsc -p tsconfig.json`):
  - Core guard, compat, search, and Bash modules: `compat.ts`, `guard.ts`, `redact.ts`, `runtimePolicy.ts`, `guardedRipgrep.ts`, `searchOps.ts`, `bashPolicy.ts`, `bashEnv.ts`, `bashStreamBuffer.ts`, `bashOps.ts`, `bashJobs.ts` (strict DAG `bashPolicy` <- `bashEnv` <- `bashStreamBuffer`/`bashOps` <- `bashJobs`, with `bashOps.ts` re-exporting public policy/env helpers).
  - `src/tools/`: MCP tool handlers (`workspace`/`workspaceOpen`/`workspaceSearch`, `files`, `batchRead`, `readViews`, `bash`, `git`, `gitImpact`, `status`, `checkpoint`, `visualQa`, `geminiJobs`, `codexTasks`, `debate`).
  - `src/extensions/`: stateful extensions decomposed into one-way DAGs, including published skills catalog (`skillsCatalog.ts`/`skillsFrontmatter.ts`/`skillsMatcher.ts`), protected mutation checkpoints (`checkpoint.ts`/`checkpointMetadata.ts`), async job queue (`geminiJobQueue.ts`/`geminiJobRecovery.ts`), VM runner (`geminiJobs.ts`/`geminiVmProtocol.ts`), Codex debate runner (`geminiDebateRunner.ts`/`geminiDebatePrompt.ts`), and git publication (`gitPublication.ts`).
  - `src/analysis/`: repository structure, manifest classification (`classify.ts`), importance ranking (`rank.ts`), symbol extraction, dependency graph, and impact analysis.
  - `src/visualQa/`: screenshot capture adapters (`builtinWebAdapter.ts`/`builtinWebServer.ts`), WebP overview/diff generation, and Google Drive publisher (`drivePublisher.ts`).
- `test/` and `gateway/*.test.mjs`: Node built-in test runner (`npm test` -> `npm run build && node --test`, 101 tests), including `test/guarded-ripgrep.test.mjs`, `test/bash-jobs.test.mjs`, `test/builtin-web-adapter.test.mjs`, `test/codex-tasks-and-git-publish.test.mjs`, `test/debate-runner.test.mjs`, `test/drive-publisher.test.mjs`, `test/healthz-diagnostics.test.mjs`, and `test/setup.test.mjs`.

## Current Truth

- TypeScript ESM project (`"type": "module"`, Node `>=24.0.0`, `future-worker@0.3.0`, MIT license).
- Workspace isolation and path redaction are enforced by `src/guard.ts` (`PathGuard`) and `src/pathLabels.ts`.
- **Guarded ripgrep resolution (`src/guardedRipgrep.ts`)**:
  - Override order: first non-empty trimmed `FUTURE_WORKER_RIPGREP`, then `CODEXPRO_GEMINI_RIPGREP`, otherwise absolute `PATH` entries. A non-empty invalid override stops resolution instead of falling back to `PATH`.
  - Resolution walks every directory component and symlink hop (bounded to 40 hops) against canonical workspace roots so intermediate directory or executable symlinks cannot pass through workspaces or untrusted directories.
  - On POSIX, executable files must be owned by root or the operator and free of group/world write (`0o022`). Ancestor directories allow non-group/world-writable modes (`0o022 === 0`, including service-owned `0755`), root sticky directories (`1777`), and on macOS (`darwin`) operator- or root-owned `0775` directories in group `wheel` (`0`) or `admin` (`80`) (covering Homebrew layouts).
  - Path-free diagnostics distinguish relative overrides, workspace-contained paths, untrusted permissions, and missing binaries.
- **Bash module split & status behavior (`src/bashPolicy.ts`, `src/bashEnv.ts`, `src/bashOps.ts`)**:
  - `bashRuntimeStatus` probes general Bash availability via `resolveBashInvocation`; expanded Windows Bash execution (`runBash`) separately requires native Git Bash via `resolveExpandedWindowsBash` and rejects WSL.
- **Turn-efficient batch tool surface (`src/tools/files.ts`, `src/tools/workspace.ts`, `src/tools/bash.ts`, `src/tools/debate.ts`, `src/tools/git.ts`)**:
  - Standalone `write` is retired in favor of unified atomic `apply_patch` (`changes[]` mixes file creation with `expected_sha256: null` + `content`, full replacement with `expected_sha256` + `content`, and partial edits with `expected_sha256` + `edits` across up to 32 files under one checkpoint; on Windows, existing-file edits and checkpoint restores use `bytes_and_mode` publication rather than POSIX native-metadata copying).
  - Cross-platform Git log & diff parity (`src/gitReview.ts`, `src/gitOps.ts`, `src/extensions/geminiWorkspace.ts`): `GIT_LOG_DATE` accepts both UTC `Z` and `[+-]HH:MM` ISO-8601 timestamps; Windows `git` and `open_workspace` log paths return the same structured `{ available, commits, reason? }` payload via `readGitLogStructured` (`LC_ALL=C`, 20s timeout), and unscoped `readGitReviewDiff` defers low-priority lockfiles (`--relative`, `PathGuard`-filtered, 16 KiB pathspec cap).
  - `open_workspace` supports one-shot compound bootstrap via `include_inspect` (`summary`/`full`), `include_git_status`, `include_git_log` (`1..10`), and `read_files` (up to 16 files).
  - `search` supports multi-query batches (`queries[]`, 1..5 queries) and optional `include_sha256: true` (full-file SHA-256 and line endings for up to 8 matched files).
  - `bash` supports ordered `commands[]` batches (up to 8 commands, stopping on first failure) and in-memory async background execution (`background: true`, Wait-Then-Detach with default 25s `wait_ms` up to 45s, max 10 min `timeout_ms`, Head 4 KiB + Tail 28 KiB per-stream ring buffer, 32 MiB observed cap, `last_output_ms_ago`, `operation_id` idempotency, max 3 concurrent jobs, and dynamic `bash-policy` kill switch) in both Safe Bash and Full Bash modes; background `bash_*` jobs are queried via read-only `status` (`jobs`/`job`) and cancelled via `workspace_job` (`cancel`).
  - `codex_debate` / `get_codex_debate` raise `wait_ms` up to `45_000` ms (`CODEX_DEBATE_WAIT_MAX_MS`, `GEMINI_MAX_WAIT_MS = 45_000`) to cut polling turns while staying within the gateway request timeout.
- Published skills are loaded via `--skills-dir` and/or `--skills-config` in `src/extensions/skillsCatalog.ts` with hot-reload signature caching, secret scanning (`src/redact.ts`), and path segment validation (`SAFE_SEGMENT` permits leading `_` such as `_meta`).
- Protected file mutations record rollback checkpoints when `--checkpoint-dir` is enabled. The read-only `status` tool exposes the kinds supported by the enabled checkpoint, Visual QA, VM job, and Codex task backends. Existing read actions remain available for compatibility.

## Transitional Facts

- Deployed local runtimes (for example external aside/manager copies) run compiled `dist/` snapshots and must be updated/restarted after source changes to pick up new behavior.
- Optional visual QA dependencies (`playwright`, `sharp`) are declared under `optionalDependencies` and may be unavailable on minimal installs.

## Known Drift Or Follow-Up

- `intelligence/manifests/actions.yaml`, `intelligence/manifests/datasets.yaml`, and `intelligence/registry/capabilities.yaml` remain minimal scaffolds until granular action/dataset contracts are needed.
- `src/redact.ts` secret heuristics can false-positive on code identifiers like `*_TOKEN = re.compile(...)` in published skill scripts; monitor when adding new global skills.
- Legacy `CODEXPRO_*` compatibility variables, protocol markers, and branch prefixes are centralized in `src/compat.ts`; always-true `geminiProfile` branches and dead config/Bash fields (`geminiMode`, `geminiFileTools`, `effectiveGeminiFileTools`, `geminiSharedRoute`, `isMacSharedWorkspaceBash`, `geminiBashFullRoots`, `bashFullRoots`) have been removed so security invariants are unconditional.
- Interactive setup (`bin/setup.mjs`) orders workspace permissions from least to most privilege (`1`/`read`, `2`/`edit`, `s`/`safe`, `f`/`full`), maps legacy `4` to Safe Bash, and guards legacy `3` behind an uppercase `FULL` confirmation (or `s`/`safe` switch, or Enter to re-select).

## Source Of Truth

- Package & scripts: `package.json`
- CLI flags & runtime startup: `bin/future-worker.mjs`, `src/config.ts`
- Security & permission model: `SECURITY.md`, `src/guard.ts`, `src/runtimePolicy.ts`, `src/guardedRipgrep.ts`, `src/bashPolicy.ts`
- Skill catalog loading: `src/extensions/skillsCatalog.ts`
- Verification command: `npm test`
