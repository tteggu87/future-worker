---
status: Active
source_of_truth: No
last_updated: 2026-12-29
superseded_by: N/A
---

# Impact Summary

## Changed

- **Phase 0 cross-platform CI stabilization (`macOS UTC` & `Windows`) + stabilization plan update (`docs/plans/hardening-cleanup-ux-plan.ko.md`)**:
  - **UTC `Z` Git log fix**: Moved `GIT_LOG_DATE` (accepting trailing `Z` as well as `[+-]HH:MM`) plus `isLowPriorityDiffPath` and `appendDeferredDiffNote` into `src/gitReview.ts`, updating `src/extensions/geminiWorkspace.ts` so UTC CI runners no longer fail `git log` / `open_workspace` history checks.
  - **Windows `apply_patch` & checkpoint restore fix**: Omitted `metadata: "current"` on `win32` in `src/extensions/geminiPatch.ts` and `src/extensions/checkpoint.ts` (reporting `bytes_and_mode` in Windows restore previews) so existing-file edits and restores no longer hit Linux-only `/bin/cp` metadata copy errors.
  - **Windows Git parity**: Added `readGitLogStructured` (`LC_ALL=C`, 20s timeout, POSIX-matching `{ available, commits, reason? }` schema) and `--relative` + `PathGuard`-filtered low-priority lockfile deferral in `src/gitOps.ts`, wired into `src/tools/git.ts` and `src/tools/workspace.ts`.
  - **Tests & Docs**: Fixed Windows `LocalAppData` state directory in `test/bash-policy.test.mjs`, added UTC `Z` + empty/non-git + shared `gitOps` regression tests in `test/dev-tools.test.mjs`, updated the 4-phase plan with completed Phase 0 and review guardrails, and synced the repository docs and wiki indexes.

Changed paths (working tree over base commit `90401a0bd6ee6984588c220cf9d894c22482115b`):

- `docs/CURRENT_STATE.md`
- `docs/IMPACT_SUMMARY.md`
- `docs/ROADMAP.md`
- `docs/plans/README.md`
- `docs/plans/hardening-cleanup-ux-plan.ko.md`
- `docs/repo-map/MODULES.md`
- `docs/repo-map/SYMBOL_GRAPH.md`
- `src/extensions/checkpoint.ts`
- `src/extensions/geminiPatch.ts`
- `src/extensions/geminiWorkspace.ts`
- `src/gitOps.ts`
- `src/gitReview.ts`
- `src/tools/git.ts`
- `src/tools/workspace.ts`
- `test/bash-policy.test.mjs`
- `test/dev-tools.test.mjs`
- `wiki/_meta/index.md`
- `wiki/_meta/log.md`

## Checked Not Changed

- `bin/*`, `gateway/*`, `package.json`, `package-lock.json`, and `SECURITY.md`: no CLI/OAuth/dependency changes in Phase 0.

## Remaining Legacy

- Existing `checkpoint`, `visual_qa`, and `workspace_job` read actions remain supported for compatibility alongside `status`.
- Always-true `geminiProfile` checks and `CODEXPRO_*` compatibility environment variables remain tracked in [Roadmap](ROADMAP.md).

## Remaining Drift

- None blocking; remaining structural follow-ups are tracked in [Roadmap](ROADMAP.md).

## New Terms Or Contracts

- `src/gitOps.ts:readGitLogStructured` (`StructuredGitLog`) aligns Windows Git log payloads with the POSIX `{ available, commits, reason? }` contract.

## Validator Summary

- `npm test` (`npm run build && node --test`) passed **69/69** tests on macOS arm64 (Node.js v24.14.1), including new UTC `Z` Git log, empty/non-git repo, and shared `gitOps` diff-deferral regression tests.
- Independent `codex_debate` review feedback (`--relative` + `PathGuard` filtering in `readGitReviewDiff`, `LC_ALL=C` + 20s timeout in `readGitLogStructured`) incorporated and verified.
- Repo Docs CLI checks (`repo_docs.py impact`, `repo_docs.py drift`, `repo_docs.py gate --gear full --finalize`, `repo_docs.py gate --verify-finalized`) passed with 0 errors and 0 warnings; receipt recorded in `state/repo_docs_finalize.json`.
