---
status: Active
source_of_truth: No
last_updated: 2026-12-29
superseded_by: N/A
---

# Impact Summary

## Changed

- **Async Bash review hardening (`src/bashStreamBuffer.ts`, `src/bashJobs.ts`, `src/tools/bash.ts`, `src/tools/status.ts`, `src/tools/geminiJobs.ts`)**:
  - Extracted `HeadTailStreamBuffer` and `trimTrailingIncompleteUtf8` into standalone `src/bashStreamBuffer.ts`, extending UTF-8 seam snapping to Windows UTF-8 streams (skipping only UTF-16 BOM/NUL streams) and defending long unbroken lines against secrets split across the Head/Tail omission seam.
  - Switched `BashJobManager` elapsed and `last_output_ms_ago` timing to monotonic `performance.now()`, added `MAX_WAITERS_PER_JOB` (4) and `MAX_WAIT_GROUPS` (8) caps to `wait()`, and enforced `assertBashSession` on submission/spawn.
  - Unified `wait_ms` guidance across `bashJobResult` (dynamic `waitLimit`) and `status` (`Try 45000 ms` when `bashJobs` is active).
- **Regression tests and Repo Docs alignment**:
  - Added unit and end-to-end tests in `test/bash-jobs.test.mjs` covering POSIX/Windows Korean UTF-8 seams, split-secret seam redaction, HTTP disconnect job survival, autonomous idle `policyTimer` revocation, `MAX_WAITERS_PER_JOB` immediate return, and `backend.close()` orphan cleanup.
  - Updated `docs/CURRENT_STATE.md`, `docs/LAYERS.md`, `docs/repo-map/MODULES.md`, `docs/repo-map/SYMBOL_GRAPH.md`, `docs/IMPACT_SUMMARY.md`, and `wiki/_meta/log.md`.

Changed paths (working tree over base commit `f7d4830691d5c1ca0c24d5a7be27693ea3033a1a`):

- `docs/CURRENT_STATE.md`
- `docs/IMPACT_SUMMARY.md`
- `docs/LAYERS.md`
- `docs/repo-map/MODULES.md`
- `docs/repo-map/SYMBOL_GRAPH.md`
- `src/bashJobs.ts`
- `src/bashStreamBuffer.ts`
- `src/tools/bash.ts`
- `src/tools/geminiJobs.ts`
- `src/tools/status.ts`
- `test/bash-jobs.test.mjs`
- `wiki/_meta/log.md`

## Checked Not Changed

- `package.json`, `package-lock.json`, `bin/*`, `gateway/*`, `SECURITY.md`, and `src/guard.ts`: no dependency, OAuth, or PathGuard changes.

## Remaining Legacy

- Existing `checkpoint`, `visual_qa`, and `workspace_job` read actions remain supported for compatibility alongside `status`.
- Always-true `geminiProfile` checks and `CODEXPRO_*` compatibility environment variables remain tracked in [Roadmap](ROADMAP.md).

## Remaining Drift

- None blocking; remaining structural follow-ups are tracked in [Roadmap](ROADMAP.md).

## New Terms Or Contracts

- `src/bashStreamBuffer.ts:HeadTailStreamBuffer`: reusable Head+Tail ring buffer with POSIX/Windows UTF-8 seam snapping and split-secret redaction.

## Validator Summary

- Host verification (2026-12-29, macOS arm64, Node.js v24.14.1): `npm test` (`npm run build && node --test`) passed **68/68** tests (0 failed), including new seam-buffer, HTTP disconnect, idle `policyTimer`, waiter cap, and `backend.close()` cleanup tests.
- Repo Docs CLI checks (`repo_docs.py impact`, `repo_docs.py drift`, `repo_docs.py gate --gear full --finalize`, `repo_docs.py gate --verify-finalized`) passed with 0 errors and 0 warnings; receipt recorded in `state/repo_docs_finalize.json`.
