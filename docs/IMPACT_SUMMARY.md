---
status: Active
source_of_truth: No
last_updated: 2026-12-29
superseded_by: N/A
---

# Impact Summary

## Changed

- **Milestone 3 — Phase 2 Batch B (Extensions one-way DAG decomposition, zero behavior change)**:
  - **B1 (`ce25b53`)**: Split `src/extensions/geminiDebateRunner.ts` (739 -> 388 lines) into `src/extensions/geminiDebatePrompt.ts` (372 lines), preserving 100% public exports.
  - **B2 (`3134c44`)**: Split `src/extensions/geminiJobQueue.ts` (805 -> 656 lines) into `src/extensions/geminiJobRecovery.ts` (215 lines), preserving 100% public exports.
  - **B3 (`2614d61`)**: Split `src/extensions/geminiJobs.ts` (760 -> 506 lines) into `src/extensions/geminiVmProtocol.ts` (279 lines), preserving 100% public exports.
  - **B4 (`ccc1858`)**: Split `src/extensions/checkpoint.ts` (708 -> 548 lines) into `src/extensions/checkpointMetadata.ts` (179 lines), preserving 100% public exports.

Changed paths (since Milestone 3 Batch A push `97509ca`):

- `src/extensions/geminiDebateRunner.ts`, `src/extensions/geminiDebatePrompt.ts`
- `src/extensions/geminiJobQueue.ts`, `src/extensions/geminiJobRecovery.ts`
- `src/extensions/geminiJobs.ts`, `src/extensions/geminiVmProtocol.ts`
- `src/extensions/checkpoint.ts`, `src/extensions/checkpointMetadata.ts`
- `docs/LAYERS.md`, `docs/repo-map/MODULES.md`, `docs/repo-map/SYMBOL_GRAPH.md`, `docs/IMPACT_SUMMARY.md`, `wiki/_meta/log.md`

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
