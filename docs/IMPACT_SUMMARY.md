---
status: Active
source_of_truth: No
last_updated: 2026-12-29
superseded_by: N/A
---

# Impact Summary

## Changed

- **Milestone 4 — Plan Closure & Final Docs/Wiki Sync (All Milestones 1–4 Complete)**:
  - Transitioned [hardening-cleanup-ux-plan.ko.md](plans/hardening-cleanup-ux-plan.ko.md) to `status: Completed` and moved it to Completed Or Superseded Plans in [plans/README.md](plans/README.md).
  - Updated [ROADMAP.md](ROADMAP.md), [CURRENT_STATE.md](CURRENT_STATE.md), [wiki/_meta/index.md](../wiki/_meta/index.md), and [wiki/_meta/log.md](../wiki/_meta/log.md) to reflect completed Phases 1–4:
    - **Milestone 1 (Phase 1)**: CI timeout guard (`7021cfd`), `test/codex-tasks-and-git-publish.test.mjs` (`0374897`), `src/visualQa/builtinWebServer.ts` + `test/builtin-web-adapter.test.mjs` (`2296321`).
    - **Milestone 2 (Phases 3 & 4)**: `src/compat.ts` (`2d6d968`), `geminiProfile`/dead-field removal (`f569dd5`), `bin/setup.mjs` least-to-most privilege UX (`9b0aac5`), Windows EBUSY cleanup fix (`5906857`).
    - **Milestone 3 (Phase 2)**: 7 oversized modules decomposed into strict one-way DAGs (`bb20c7a`, `658a0c9`, `fe04e0f`, `ce25b53`, `3134c44`, `2614d61`, `ccc1858`).

Changed paths (Milestone 4 final closure):

- `docs/plans/hardening-cleanup-ux-plan.ko.md`, `docs/plans/README.md`
- `docs/ROADMAP.md`, `docs/CURRENT_STATE.md`, `docs/IMPACT_SUMMARY.md`
- `wiki/_meta/index.md`, `wiki/_meta/log.md`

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

- Full `TZ=UTC npm test` (`npm run build && node --test`) passed **99/99** tests on macOS arm64 (Node.js v24.14.1).
- `rg 'geminiProfile|geminiMode|geminiFileTools|geminiSharedRoute|effectiveGeminiFileTools|isMacSharedWorkspaceBash' src test` returned **0** matches.
- Repo Docs CLI checks (`repo_docs.py drift`, `repo_docs.py gate --gear full --finalize`, `repo_docs.py gate --verify-finalized`) passed with 0 errors and 0 warnings; receipt recorded in `state/repo_docs_finalize.json`.
