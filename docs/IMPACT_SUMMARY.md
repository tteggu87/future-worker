---
status: Active
source_of_truth: No
last_updated: 2026-12-29
superseded_by: N/A
---

# Impact Summary

## Changed

- **Phase 0 Codex review hardening (`src/gitOps.ts`, `src/gitReview.ts`, `src/tools/git.ts`, `src/extensions/checkpoint.ts`)**:
  - **Fail-closed blocked-path diff filtering**: Removed `--relative` coordinate mismatch in `readGitReviewDiff`, normalized `context.root`-relative paths against `workspace.root` and `PathGuard` with `--no-renames`, failed closed when enumeration truncates or blocked-path filtering exceeds the 16 KiB pathspec cap, and capped individual deferred filenames to 160 chars in `appendDeferredDiffNote`.
  - **Plumbing-based Git log classification & Windows error propagation**: Replaced English stderr matching in `readGitLogStructured` with `git rev-parse --is-inside-work-tree` + `rev-parse --verify --quiet HEAD^{commit}`, propagated `stats.error`/`preview.error` in the Windows `git diff` handler (`src/tools/git.ts`), and explicitly aligned `expected` metadata verification with `bytes_and_mode` in `src/extensions/checkpoint.ts`.
  - **Regression test & plan sync**: Added tracked `.env` exclusion regression coverage in `test/dev-tools.test.mjs` and updated `docs/plans/hardening-cleanup-ux-plan.ko.md` and `wiki/_meta/log.md`.

Changed paths (working tree over base commit `99afe9e734dc2453e24ca0f0b40dc5c389a895a0`):

- `docs/IMPACT_SUMMARY.md`
- `docs/plans/hardening-cleanup-ux-plan.ko.md`
- `docs/repo-map/SYMBOL_GRAPH.md`
- `src/extensions/checkpoint.ts`
- `src/gitOps.ts`
- `src/gitReview.ts`
- `src/tools/git.ts`
- `test/dev-tools.test.mjs`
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

- `npm test` (`npm run build && node --test`) passed **69/69** tests on macOS arm64 (Node.js v24.14.1), including tracked `.env` exclusion in `readGitReviewDiff`, plumbing-based unborn/non-git `readGitLogStructured`, and UTC `Z` Git log regression checks.
- Independent `codex_debate` review findings (coordinate alignment without `--relative`, fail-closed `PathGuard` diff filtering, plumbing-based unborn branch detection, Windows diff error propagation, 160-char deferred filename cap, and `bytes_and_mode` verifier alignment) resolved and verified.
- Repo Docs CLI checks (`repo_docs.py impact`, `repo_docs.py drift`, `repo_docs.py gate --gear full --finalize`, `repo_docs.py gate --verify-finalized`) passed with 0 errors and 0 warnings; receipt recorded in `state/repo_docs_finalize.json`.
