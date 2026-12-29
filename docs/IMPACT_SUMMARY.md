---
status: Active
source_of_truth: No
last_updated: 2026-12-29
superseded_by: N/A
---

# Impact Summary

## Changed

- **In-memory async background Bash (`src/bashJobs.ts`, `src/bashOps.ts`, `src/http.ts`, `src/mcp.ts`, `src/tools/bash.ts`, `src/tools/geminiJobs.ts`, `src/tools/status.ts`)**:
  - Added `BashJobManager` (`src/bashJobs.ts`) with Wait-Then-Detach (`wait_ms` default 25s, max 45s), up to 10-minute `timeout_ms`, max 3 concurrent jobs, 30-minute/30-job retention, `operation_id` idempotency, `last_output_ms_ago` hang visibility, owned Head 4 KiB + Rolling Tail 28 KiB per-stream ring buffers with raw UTF-8 newline seam snapping and 32 MiB runaway cap, synchronous `cwd` directory validation, pre-spawn abort guard, and live `bash-policy` kill switch (`full -> safe` preserving per-root full workspaces, `any -> off` cancelling all running jobs).
  - Wired `bash` (`background`, `wait_ms`, `operation_id`), read-only `status` (`jobs`/`job` with `bash_*` IDs), `workspace_job` (`cancel` with `bash_*` IDs), and `/healthz` (`jobs.bash`) without adding any new MCP tools.
  - Exported `terminateExpandedWindowsProcessTree` from `src/bashOps.ts` for shared Windows process-tree cleanup.
  - Added end-to-end integration and policy kill-switch tests in `test/bash-jobs.test.mjs` and updated `test/smoke.test.mjs`, READMEs, and Repo Docs surfaces.

Changed paths (working tree over base commit `afa256a2b1b907e67c81ffc968fafaf886c8b8a6`):

- `README.en.md`
- `README.md`
- `docs/CURRENT_STATE.md`
- `docs/IMPACT_SUMMARY.md`
- `docs/LAYERS.md`
- `docs/repo-map/MODULES.md`
- `docs/repo-map/SYMBOL_GRAPH.md`
- `src/bashJobs.ts`
- `src/bashOps.ts`
- `src/http.ts`
- `src/mcp.ts`
- `src/tools/bash.ts`
- `src/tools/geminiJobs.ts`
- `src/tools/status.ts`
- `test/bash-jobs.test.mjs`
- `test/smoke.test.mjs`
- `wiki/_meta/log.md`

## Checked Not Changed

- `package.json`, `package-lock.json`, `bin/*`, `gateway/*`, `SECURITY.md`, and `src/guard.ts`: no new dependencies, OAuth/state boundary changes, or SQLite job persistence added.

## Remaining Legacy

- Existing `checkpoint`, `visual_qa`, and `workspace_job` read actions remain supported for compatibility alongside `status`.
- Always-true `geminiProfile` checks and `CODEXPRO_*` compatibility environment variables remain tracked in [Roadmap](ROADMAP.md).

## Remaining Drift

- None blocking; remaining structural follow-ups are tracked in [Roadmap](ROADMAP.md).

## New Terms Or Contracts

- `bash` (`background: true`, `wait_ms`, `operation_id`): Wait-Then-Detach async execution up to 10 minutes (`bash_*` job IDs).
- `status` (`kind='jobs'` / `kind='job'`) and `workspace_job` (`action='cancel'`): dispatch `bash_*` job IDs to `BashJobManager` with workspace isolation and live `bash-policy` enforcement.

## Validator Summary

- Host verification (2026-12-29, macOS arm64, Node.js v24.14.1): `npm test` (`npm run build && node --test`) passed **66/66** tests (0 failed), including `test/bash-jobs.test.mjs`.
- Repo Docs CLI checks (`repo_docs.py impact`, `repo_docs.py drift`, `repo_docs.py gate --gear full --finalize`, `repo_docs.py gate --verify-finalized`) passed with 0 errors and 0 warnings; receipt recorded in `state/repo_docs_finalize.json`.
