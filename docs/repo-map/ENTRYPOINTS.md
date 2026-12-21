---
status: Active
source_of_truth: No
last_updated: 2026-12-21
superseded_by: N/A
---

# Entrypoints

## Canonical Entrypoints

| Surface | Path Or Registration | Owner | Notes |
| --- | --- | --- | --- |
| Primary CLI | `package.json` (`start`) -> `bin/future-worker.mjs` | `bin/` | Supports `setup`, `serve`, and visual QA initialization. |
| HTTP + MCP Server | `src/http.ts` (`dist/http.js`) | `src/` | Express 5 server mounting OAuth gateway and MCP transport. |
| MCP Tool Wiring | `src/mcp.ts` (`dist/mcp.js`) | `src/` | Registers workspace, file, git, bash, status, checkpoint, skills, and visual QA tools. |
| OAuth Gateway | `gateway/gemini.mjs` | `gateway/` | Handles OAuth flows and token/client validation with `gateway/state.mjs`. |
| Test Suite | `package.json` (`test`) -> `npm run build && node --test` | `test/`, `gateway/` | Compiles TypeScript and runs all `.test.mjs` suites. |

## Secondary Wrappers

- `Future Worker.command`: macOS double-click launcher.
- `Future Worker.bat`: Windows launcher.
- `scripts/repo_docs_query.sh` / `scripts/repo_docs_query.ps1`: local repo-docs SQLite query helpers.

## Verification Notes

Confirmed from `package.json`, `bin/future-worker.mjs`, `src/http.ts`, `src/mcp.ts`, and `test/*.test.mjs`.
