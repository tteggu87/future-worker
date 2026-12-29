---
status: Active
source_of_truth: No
last_updated: 2026-12-29
superseded_by: N/A
---

# Impact Summary

## Changed

- **Post-review dead-code cleanup & symbol-map alignment**:
  - Moved `loadVisualProfile` and its private-file security checks (`readPrivateProfileFile`) from `src/validationPresets.ts` into `src/profileStore.ts`, preserving `O_NOFOLLOW`/`O_NONBLOCK`, `nlink === 1`, `0o077` POSIX permission, 64 KiB cap, and `allowedRoots` containment checks.
  - Deleted unreachable `src/validationPresets.ts` (`enabled()` was unconditionally `false`) and removed unused `COMPAT_ENV.VALIDATION_PRESETS_FILE` from `src/compat.ts`.
  - Removed unused `nonEmptyEnv` from `src/guardedRipgrep.ts`, replaced `codexProHome` imports in `src/visualQa/runner.ts` and `src/visualQa/driveRclone.ts` with `futureWorkerHome`, and removed unused `codexProHome`/`readWorkspaceProfile` from `src/profileStore.ts`.
  - Fixed two stale caller references (open-workspace and search modules) in `docs/repo-map/SYMBOL_GRAPH.md` and added `loadVisualProfile` security boundary regression tests in `test/visual-qa-full.test.mjs`.

Changed paths (working tree over base commit `b77b74b`):

- `docs/IMPACT_SUMMARY.md`
- `docs/repo-map/SYMBOL_GRAPH.md`
- `src/compat.ts`
- `src/guardedRipgrep.ts`
- `src/profileStore.ts`
- `src/validationPresets.ts`
- `src/visualQa/driveRclone.ts`
- `src/visualQa/runner.ts`
- `test/visual-qa-full.test.mjs`
- `wiki/_meta/log.md`

## Checked Not Changed

- `bin/*`, `gateway/*`, `package.json`, `package-lock.json`, and `SECURITY.md`: no CLI, OAuth, dependency, or policy changes.

## Remaining Legacy

- Existing `checkpoint`, `visual_qa`, and `workspace_job` read actions remain supported for compatibility alongside `status`.
- Legacy `CODEXPRO_*` compatibility definitions remain intentionally supported via `src/compat.ts`.

## Remaining Drift

- None blocking; remaining structural follow-ups are tracked in [Roadmap](ROADMAP.md).

## New Terms Or Contracts

- None (internal dead-code cleanup; `loadVisualProfile` relocated to `src/profileStore.ts` with identical external behavior).

## Validator Summary

- Clean build and full `TZ=UTC npm test` (`rm -rf dist && TZ=UTC npm test`) passed **100/100** tests on macOS arm64 (Node.js v24.14.1), including new `loadVisualProfile` boundary regression checks.
- Repo Docs CLI checks (`repo_docs.py impact`, `repo_docs.py drift`, `repo_docs.py gate --gear full --finalize`, `repo_docs.py gate --verify-finalized`) passed with 0 errors and 0 warnings; receipt recorded in `state/repo_docs_finalize.json`.
