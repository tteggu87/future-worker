---
status: Active
source_of_truth: No
last_updated: 2026-12-29
superseded_by: N/A
---

# Impact Summary

## Changed

- **Milestone 2 — Phase 3 (`src/compat.ts` consolidation + `geminiProfile`/dead-field removal) & Phase 4 (`bin/setup.mjs` privilege-ordered UX) + Windows `bash-jobs` EBUSY fix**:
  - **Step 3.1 (`2d6d968`)**: Created `src/compat.ts` centralizing all 12 legacy `CODEXPRO_*` compatibility definitions (env fallbacks, Visual QA dual-emit, VM protocol markers, Git auth env, reserved branch prefixes) across 7 `src/` modules with 100% backwards compatibility.
  - **Step 3.2 (`f569dd5`)**: Removed always-true `geminiProfile` branches and dead fields (`geminiMode`, `geminiFileTools`, `effectiveGeminiFileTools`, `geminiSharedRoute`, `isMacSharedWorkspaceBash`, `geminiBashFullRoots`, `bashFullRoots`, `workspaceAllowsFullGeminiBash`) across 20 `src/` and 4 `test/` files (`rg` count = 0), making security invariants unconditional while preserving fail-closed `enabled()` in `src/validationPresets.ts`.
  - **Step 4.1 (`9b0aac5`)**: Reordered `bin/setup.mjs` permission menu least-to-most privilege (`1/read`, `2/edit`, `s/safe`, `f/full`), mapped legacy `4` to Safe Bash, added uppercase `FULL` confirmation (or `s`/`safe` / Enter re-select) for legacy `3`, and updated `test/setup.test.mjs`, `README.md`, and `README.en.md`.
  - **Windows CI fix (`5906857`)**: Added `maxRetries: 10, retryDelay: 100` to `rm(scratch, ...)` in `test/bash-jobs.test.mjs` to eliminate the Windows `EBUSY` flake.

Changed paths (since Milestone 1 push `2296321`):

- `src/compat.ts`
- `src/config.ts`, `src/http.ts`, `src/mcp.ts`, `src/bashPolicy.ts`, `src/bashOps.ts`, `src/bashJobs.ts`, `src/guardedRipgrep.ts`, `src/profileStore.ts`, `src/validationPresets.ts`, `src/searchOps.ts`, `src/gitOps.ts`
- `src/tools/{bash,checkpoint,files,geminiJobs,git,status,workspace}.ts`
- `src/extensions/{geminiCodexTasks,geminiJobs,gitPublishEngine}.ts`
- `src/visualQa/commandAdapter.ts`
- `bin/setup.mjs`, `README.md`, `README.en.md`
- `test/{bash-jobs,bash-policy,dev-tools,guarded-ripgrep,optin-extensions,setup}.test.mjs`
- `docs/CURRENT_STATE.md`, `docs/LAYERS.md`, `docs/repo-map/MODULES.md`, `docs/repo-map/SYMBOL_GRAPH.md`, `docs/IMPACT_SUMMARY.md`, `wiki/_meta/log.md`

## Checked Not Changed

- `gateway/*`, `package.json`, `package-lock.json`, and `SECURITY.md`: unaffected by the compatibility consolidation, dead-field cleanup, and setup menu reordering.

## Remaining Legacy

- Existing `checkpoint`, `visual_qa`, and `workspace_job` read actions remain supported for compatibility alongside `status`.
- Legacy `CODEXPRO_*` compatibility definitions remain intentionally supported via `src/compat.ts`.

## Remaining Drift

- None blocking; remaining structural follow-ups are tracked in [Roadmap](ROADMAP.md).

## New Terms Or Contracts

- Centralized `src/compat.ts` module for all `CODEXPRO_*` compatibility definitions.
- Least-to-most privilege `bin/setup.mjs` workspace permission menu (`1`/`read`, `2`/`edit`, `s`/`safe`, `f`/`full`) with uppercase `FULL` confirmation for legacy `3`.

## Validator Summary

- Full `npm test` (`npm run build && node --test`) passed **99/99** tests on macOS arm64 (Node.js v24.14.1).
- `rg 'geminiProfile|geminiMode|geminiFileTools|geminiSharedRoute|effectiveGeminiFileTools|isMacSharedWorkspaceBash' src test` returned **0** matches.
- Repo Docs CLI checks (`repo_docs.py impact`, `repo_docs.py drift`, `repo_docs.py gate --gear full --finalize`, `repo_docs.py gate --verify-finalized`) passed with 0 errors and 0 warnings; receipt recorded in `state/repo_docs_finalize.json`.
