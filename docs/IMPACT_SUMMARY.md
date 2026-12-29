---
status: Active
source_of_truth: No
last_updated: 2026-12-29
superseded_by: N/A
---

# Impact Summary

## Changed

- **Phase 1 Step 1.4 — Playwright-free `builtinWebServer` extraction & deterministic tests (`src/visualQa/builtinWebServer.ts`, `src/visualQa/builtinWebAdapter.ts`, `test/builtin-web-adapter.test.mjs`)**:
  - Extracted the Playwright-independent loopback server, static file serving, restricted proxy, and readiness waiting layer from `src/visualQa/builtinWebAdapter.ts` into `src/visualQa/builtinWebServer.ts`, keeping `captureBuiltinWeb` behavior and exports unchanged.
  - Added 3 deterministic unit test suites in `test/builtin-web-adapter.test.mjs` (no Playwright or network required):
    1. Static file serving isolation: normal `GET`/`HEAD` headers (`Cache-Control: no-store`, `X-Content-Type-Options: nosniff`), `405` on non-GET/HEAD, SPA `sec-fetch-mode: navigate` fallback, path traversal / dotfile / backslash / colon / NUL / `assertStaticPath` / external symlink / POSIX hardlink (`nlink > 1`) blocking.
    2. Loopback restricted proxy: allowed origin forwarding, hop-by-hop header stripping (`proxy-authorization`, `keep-alive`, `connection`-listed headers), non-loopback / mismatched port / credentialed URL / relative URL / `CONNECT` / WebSocket `upgrade` / `AbortSignal` blocking.
    3. Readiness waiting (`waitUntilReady`): remote origin escape rejection, early child exit with log surfacing, `ownsPort()` timeout deadline, `AbortSignal` cancellation, and `503 -> 200` transition.

Changed paths (working tree over base commit `0374897`):

- `docs/IMPACT_SUMMARY.md`
- `docs/repo-map/MODULES.md`
- `src/visualQa/builtinWebAdapter.ts`
- `src/visualQa/builtinWebServer.ts`
- `test/builtin-web-adapter.test.mjs`
- `wiki/_meta/log.md`

## Checked Not Changed

- `bin/*`, `gateway/*`, `package.json`, `package-lock.json`, and `SECURITY.md`: unaffected by the Visual QA internal server layer extraction.

## Remaining Legacy

- Existing `checkpoint`, `visual_qa`, and `workspace_job` read actions remain supported for compatibility alongside `status`.
- Always-true `geminiProfile` checks and `CODEXPRO_*` compatibility environment variables remain tracked in [Roadmap](ROADMAP.md) (next: Milestone 2).

## Remaining Drift

- None blocking; remaining structural follow-ups are tracked in [Roadmap](ROADMAP.md).

## New Terms Or Contracts

- Internal module `src/visualQa/builtinWebServer.ts` holds the Playwright-independent HTTP/static/proxy/readiness primitives imported by `src/visualQa/builtinWebAdapter.ts`.

## Validator Summary

- Full `npm test` (`npm run build && node --test`) passed **85/85** tests on macOS arm64 (Node.js v24.14.1).
- Repo Docs CLI checks (`repo_docs.py impact`, `repo_docs.py drift`, `repo_docs.py gate --gear full --finalize`, `repo_docs.py gate --verify-finalized`) passed with 0 errors and 0 warnings; receipt recorded in `state/repo_docs_finalize.json`.
