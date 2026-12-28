---
status: Active
source_of_truth: No
last_updated: 2026-12-28
superseded_by: N/A
---

# Impact Summary

## Changed

- **Guarded ripgrep resolution (`src/guardedRipgrep.ts`, `test/guarded-ripgrep.test.mjs`)**:
  - Allowed macOS (`darwin`) operator- or root-owned `0775` ancestor directories in group `wheel` (`0`) or `admin` (`80`) (covering default Apple Silicon Homebrew layouts) while keeping executable file trust strict (`0o022 === 0`).
  - Added component-by-component directory and symlink-chain traversal (up to 40 hops) against canonicalized workspace roots so intermediate directory or executable symlinks cannot cross into workspaces or untrusted directories.
  - Enforced non-empty override precedence (`FUTURE_WORKER_RIPGREP`, then `CODEXPRO_GEMINI_RIPGREP`, then absolute `PATH`), stopping on invalid non-empty overrides and returning path-free diagnostics for relative overrides, workspace containment, untrusted permissions, and missing binaries.
  - Added unit, filesystem-fixture, and end-to-end MCP regex search tests in `test/guarded-ripgrep.test.mjs`.
- **Bash module split (`src/bashPolicy.ts`, `src/bashEnv.ts`, `src/bashOps.ts`)**:
  - Split `src/bashOps.ts` (944 lines) into a strict one-way DAG: `src/bashPolicy.ts` (allowlists, session/workspace eligibility) <- `src/bashEnv.ts` (environment construction, Bash invocation/status probing, Windows output decoding) <- `src/bashOps.ts` (process execution, batch validation/execution, process-tree termination, and 100% re-exports of existing public symbols).
- **Repo docs and memory alignment**:
  - Replaced scaffold placeholders in `docs/LAYERS.md`, `docs/ROADMAP.md`, and `wiki/_meta/index.md`.
  - Updated `docs/CURRENT_STATE.md`, `docs/repo-map/MODULES.md`, `docs/repo-map/SYMBOL_GRAPH.md`, `docs/plans/sleek-mcp-architecture.ko.md` (`Completed`), `docs/plans/README.md`, and `wiki/_meta/log.md`.

Changed paths (working tree over base commit `041a26179f3f131309eab4a9b1227947b8aa4dae`):

- `src/guardedRipgrep.ts`
- `src/bashPolicy.ts`
- `src/bashEnv.ts`
- `src/bashOps.ts`
- `test/guarded-ripgrep.test.mjs`
- `docs/CURRENT_STATE.md`
- `docs/IMPACT_SUMMARY.md`
- `docs/LAYERS.md`
- `docs/ROADMAP.md`
- `docs/plans/README.md`
- `docs/plans/sleek-mcp-architecture.ko.md`
- `docs/repo-map/MODULES.md`
- `docs/repo-map/SYMBOL_GRAPH.md`
- `wiki/_meta/index.md`
- `wiki/_meta/log.md`

## Checked Not Changed

- `package.json` and `package-lock.json`: no dependency or script changes.
- `SECURITY.md`, `src/guard.ts`, and `src/tools/*`: existing callers continue importing from `src/bashOps.ts` without breaking API changes.

## Remaining Legacy

- Existing `checkpoint`, `visual_qa`, and `workspace_job` read actions remain supported for compatibility alongside `status`.
- Always-true `geminiProfile` checks and `CODEXPRO_*` compatibility environment variables remain tracked in [Roadmap](ROADMAP.md).

## Remaining Drift

- None blocking; remaining structural follow-ups are tracked in [Roadmap](ROADMAP.md).

## New Terms Or Contracts

- `isTrustedRipgrepExecutable` / `isTrustedRipgrepDirectory`: POSIX trust predicates exported from `src/guardedRipgrep.ts` (Darwin GID 0/80 `0775` exception scoped to directories only; executables require `(mode & 0o022) === 0`).
- Bash DAG boundary: `src/bashPolicy.ts` <- `src/bashEnv.ts` <- `src/bashOps.ts` (with `src/bashOps.ts` preserving all historical exports).

## Validator Summary

- Base commit `041a261` host verification (2026-12-28, macOS arm64, Node.js v24): `npm test` passed **61/61** tests (closing the sandbox `listen EPERM` verification gap from 2026-12-21).
- Current working tree verification (2026-12-28, macOS arm64, Node.js v24): `npm test` (`npm run build && node --test`) passed **63/63** tests (0 failed, 3.69s), including all new guarded ripgrep unit, symlink-chain, Homebrew layout, and live MCP regex search tests.
- Repo Docs CLI checks (`repo_docs.py impact`, `repo_docs.py gate --gear full --finalize`, `repo_docs.py gate --verify-finalized`) are run immediately after documentation updates; receipt stored in `state/repo_docs_finalize.json`.
