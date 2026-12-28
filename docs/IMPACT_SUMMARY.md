---
status: Active
source_of_truth: No
last_updated: 2026-12-29
superseded_by: N/A
---

# Impact Summary

## Changed

- **Tool schema and description UX polish (5 improvements)**:
  - **`apply_patch` (`src/tools/files.ts`)**: Added a 1-line JSON example covering create/replace/edit in `changes` and emphasized explicit `expected_sha256: null (do not omit)` for new files.
  - **`open_workspace` (`src/tools/workspace.ts`)**: Documented that `read_files` returns previews and full-file `sha256` ready for `apply_patch`.
  - **`visual_qa` (`src/tools/visualQa.ts`)**: Added missing descriptions for `preset`, `shots`, `routes`, `force_build`, and `operation_id` (including the 8–128 char idempotency format).
  - **CQRS action-first descriptions (`src/tools/checkpoint.ts`, `src/tools/visualQa.ts`, `src/tools/geminiJobs.ts`)**: Led descriptions and action enums with the primary mutating/run/cancel actions (`restore`, `run`, `cancel`) and steered read-only queries to `status`.
  - **`codex_debate` default wait & `status` boundary (`src/tools/jobWait.ts`, `src/tools/debate.ts`, `src/tools/status.ts`)**: Defaulted omitted `wait_ms` on `codex_debate` and `get_codex_debate` to `debate.waitLimit` (`45_000` ms, with `wait_ms: 0` for immediate return) and noted `get_codex_debate` in `status` when `codex_debate` is enabled.
  - Added schema and behavioral tests in `test/optin-extensions.test.mjs`.

Changed paths (working tree over base commit `277d62a4335f6be4ba3c536804699bfe0f2de204`):

- `docs/IMPACT_SUMMARY.md`
- `docs/repo-map/SYMBOL_GRAPH.md`
- `src/tools/checkpoint.ts`
- `src/tools/debate.ts`
- `src/tools/files.ts`
- `src/tools/geminiJobs.ts`
- `src/tools/jobWait.ts`
- `src/tools/status.ts`
- `src/tools/visualQa.ts`
- `src/tools/workspace.ts`
- `test/optin-extensions.test.mjs`
- `wiki/_meta/log.md`

## Checked Not Changed

- `package.json`, `package-lock.json`, `bin/*`, `gateway/*`, `SECURITY.md`, `src/guard.ts`, and `src/extensions/*`: no runtime security, OAuth, or dependency changes.

## Remaining Legacy

- Existing `checkpoint`, `visual_qa`, and `workspace_job` read actions remain supported for compatibility alongside `status`.
- Always-true `geminiProfile` checks and `CODEXPRO_*` compatibility environment variables remain tracked in [Roadmap](ROADMAP.md).

## Remaining Drift

- None blocking; remaining structural follow-ups are tracked in [Roadmap](ROADMAP.md).

## New Terms Or Contracts

- `codex_debate` / `get_codex_debate` `wait_ms`: defaults to `debate.waitLimit` (`45_000` ms) when omitted; pass `0` to return immediately.

## Validator Summary

- Host verification (2026-12-29, macOS arm64, Node.js v24.14.1): `npm test` (`npm run build && node --test`) passed **64/64** tests (0 failed).
- Repo Docs CLI checks (`repo_docs.py impact`, `repo_docs.py drift`, `repo_docs.py gate --gear full --finalize`, `repo_docs.py gate --verify-finalized`) passed with 0 errors and 0 warnings; receipt recorded in `state/repo_docs_finalize.json`.
