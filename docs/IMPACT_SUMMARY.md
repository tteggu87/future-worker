---
status: Active
source_of_truth: No
last_updated: 2026-12-29
superseded_by: N/A
---

# Impact Summary

## Changed

- **Milestone 3 — Phase 2 Batch A (Core hub one-way DAG decomposition, zero behavior change)**:
  - **A1 (`bb20c7a`)**: Split `src/tools/workspace.ts` (853 -> 265 lines) into `src/tools/workspaceOpen.ts` (366 lines) and `src/tools/workspaceSearch.ts` (291 lines), preserving 100% public exports (`WorkspaceToolOptions`, `registerWorkspaceTools`).
  - **A2 (`658a0c9`)**: Split `src/extensions/skillsCatalog.ts` (844 -> 422 lines) into `src/extensions/skillsFrontmatter.ts` (335 lines) and `src/extensions/skillsMatcher.ts` (119 lines), preserving all public exports (`SkillScope`, `SkillManifestEntry`, `SkillCatalogWarning`, `SkillResource`, `LoadedPublishedSkill`, `resolveSkillsDir`, `PublishedSkills`, `loadPublishedSkills`).
  - **A3 (`fe04e0f`)**: Decomposed `BashJobManager.submit()` in `src/bashJobs.ts` into private `prepareBashJobExecution()` and `spawnManagedBashJob()` helpers (no new files, zero behavior change).

Changed paths (since Milestone 2 push `0b74874`):

- `src/tools/workspace.ts`, `src/tools/workspaceOpen.ts`, `src/tools/workspaceSearch.ts`
- `src/extensions/skillsCatalog.ts`, `src/extensions/skillsFrontmatter.ts`, `src/extensions/skillsMatcher.ts`
- `src/bashJobs.ts`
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
