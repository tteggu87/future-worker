---
status: Active
source_of_truth: No
last_updated: 2026-12-29
superseded_by: N/A
---

# Impact Summary

## Changed

- **Core 1 — Unified atomic `apply_patch`, Full Bash batching, and 45s debate wait**:
  - Extended `applyGeminiEdits` (`src/extensions/geminiPatch.ts`) and `apply_patch` (`src/tools/files.ts`) so a single `changes[]` batch (1..32 files, single checkpoint) mixes file creation (`expected_sha256: null` + `content`, creating missing parent dirs), full replacement (`expected_sha256` + `content`), and ordered partial `edits`. Retired the standalone `write` tool and updated `workspaceCapabilities` (`hasTool("apply_patch")`) and server instructions (`src/mcp.ts`).
  - Enabled ordered `commands[]` batches (up to 8 commands, stopping on first failure) for both Safe Bash and Full Bash (`src/tools/bash.ts`), guarding the macOS `stat -f` batch prelude to `darwin` (`src/bashOps.ts`).
  - Raised `GEMINI_MAX_WAIT_MS` and `CODEX_DEBATE_WAIT_MAX_MS` to `45_000` ms (`src/extensions/geminiJobQueue.ts`, `src/extensions/geminiCodexDebate.ts`, `src/tools/debate.ts`) to minimize polling calls in turn-capped web Gemini chats.
- **Core 2 — Compound `open_workspace` bootstrap and multi-query `search`**:
  - Extended `open_workspace` (`src/tools/workspace.ts`, exporting `batchReadFile` from `src/tools/batchRead.ts`) with parallel `include_inspect` (`summary`/`full`), `include_git_log` (`1..10`), `read_files` (up to 16 files), and `read_max_bytes`.
  - Extended `search` (`src/tools/workspace.ts`) with sequential `queries[]` (1..5 queries) and `include_sha256: true` (full-file SHA-256 and line endings for up to 8 distinct matched files).
- **Tests and documentation**:
  - Updated existing suites (`test/smoke.test.mjs`, `test/bash-policy.test.mjs`, `test/dev-tools.test.mjs`, `test/large-search-edit.test.mjs`, `test/optin-extensions.test.mjs`, `test/workspace-update.test.mjs`) and added Core 2 compound `open_workspace` and `search(queries[], include_sha256)` -> direct `apply_patch` regression tests in `test/dev-tools.test.mjs`.
  - Updated `README.md`, `README.en.md`, `docs/CURRENT_STATE.md`, `docs/IMPACT_SUMMARY.md`, `docs/repo-map/MODULES.md`, `docs/repo-map/SYMBOL_GRAPH.md`, and `wiki/_meta/log.md`.

Changed paths (working tree over base commit `fceef9ba574e47966a44052c4a2e3d8fc59c39d9`):

- `README.en.md`
- `README.md`
- `docs/CURRENT_STATE.md`
- `docs/IMPACT_SUMMARY.md`
- `docs/repo-map/MODULES.md`
- `docs/repo-map/SYMBOL_GRAPH.md`
- `src/bashOps.ts`
- `src/extensions/geminiCodexDebate.ts`
- `src/extensions/geminiJobQueue.ts`
- `src/extensions/geminiPatch.ts`
- `src/mcp.ts`
- `src/tools/bash.ts`
- `src/tools/batchRead.ts`
- `src/tools/debate.ts`
- `src/tools/files.ts`
- `src/tools/workspace.ts`
- `test/bash-policy.test.mjs`
- `test/dev-tools.test.mjs`
- `test/large-search-edit.test.mjs`
- `test/optin-extensions.test.mjs`
- `test/smoke.test.mjs`
- `test/workspace-update.test.mjs`
- `wiki/_meta/log.md`

## Checked Not Changed

- `package.json`, `package-lock.json`, `bin/*`, `gateway/*`, `SECURITY.md`, and `src/guard.ts`: no dependency, OAuth/state boundary, or PathGuard changes.

## Remaining Legacy

- Existing `checkpoint`, `visual_qa`, and `workspace_job` read actions remain supported for compatibility alongside `status`.
- Always-true `geminiProfile` checks and `CODEXPRO_*` compatibility environment variables remain tracked in [Roadmap](ROADMAP.md).

## Remaining Drift

- None blocking; remaining structural follow-ups are tracked in [Roadmap](ROADMAP.md).

## New Terms Or Contracts

- `apply_patch.changes[]`: accepts `{ path, expected_sha256: null, content }` (create), `{ path, expected_sha256, content }` (full replace), or `{ path, expected_sha256, edits }` (partial edit). Standalone `write` tool removed.
- `open_workspace`: optional `include_inspect`, `include_git_log`, `read_files`, `read_max_bytes`.
- `search`: optional `queries[]` (1..5) and `include_sha256` (up to 8 files).
- `bash.commands[]`: up to 8 ordered commands in both Safe Bash and Full Bash.
- `CODEX_DEBATE_WAIT_MAX_MS` / `GEMINI_MAX_WAIT_MS`: `45_000` ms.

## Validator Summary

- Host verification (2026-12-29, macOS arm64, Node.js v24.14.1): `npm test` (`npm run build && node --test`) passed **64/64** tests (0 failed), including mixed atomic `apply_patch`, Full/Safe Bash batching, 45s debate wait cap, compound `open_workspace`, and multi-query `search` + `include_sha256`.
- Repo Docs CLI checks (`repo_docs.py impact`, `repo_docs.py drift`, `repo_docs.py gate --gear full --finalize`, `repo_docs.py gate --verify-finalized`) run after documentation sync; receipt recorded in `state/repo_docs_finalize.json`.
