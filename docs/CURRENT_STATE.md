---
status: Active
source_of_truth: Yes
last_updated: 2026-12-21
superseded_by: N/A
---

# Current State

## Active Entrypoints

- `bin/future-worker.mjs` (`npm start` / `node bin/future-worker.mjs`): primary CLI supporting `setup`, `serve`, and launcher management.
- `Future Worker.command` / `Future Worker.bat`: OS launcher wrappers for macOS and Windows.
- `src/http.ts` -> `dist/http.js`: local HTTP + MCP transport server behind OAuth gateway and optional Tailscale Funnel ingress.
- `src/mcp.ts` -> `dist/mcp.js`: MCP server wiring workspace tools, published skills, checkpoints, and visual QA.

## Runtime Shape

- `bin/`: CLI parsing, instance settings (`bin/instance.mjs`), interactive setup (`bin/setup.mjs`), Tailscale ingress (`bin/tailscale.mjs`), and visual QA init (`bin/visualQaInit.mjs`).
- `gateway/`: OAuth 2.0 / PKCE authorization and SQLite token/client state (`gateway/gemini.mjs`, `gateway/state.mjs`, `gateway/windows-state.mjs`).
- `src/`: TypeScript core compiled to `dist/` via `npm run build` (`tsc -p tsconfig.json`):
  - `src/tools/`: MCP tool handlers (`workspace`, `files`, `batchRead`, `readViews`, `bash`, `git`, `gitImpact`, `status`, `checkpoint`, `visualQa`, `geminiJobs`, `codexTasks`, `debate`).
  - `src/extensions/`: stateful extensions including published skills catalog (`skillsCatalog.ts`), protected mutation checkpoints (`checkpoint.ts`), async job queue (`geminiJobQueue.ts`, `geminiJobs.ts`), and git publication (`gitPublication.ts`).
  - `src/analysis/`: repository structure, symbol extraction, dependency graph, and impact analysis.
  - `src/visualQa/`: screenshot capture adapters, WebP overview/diff generation, and Google Drive publisher.
- `test/` and `gateway/*.test.mjs`: Node built-in test runner (`npm test` -> `npm run build && node --test`).

## Current Truth

- TypeScript ESM project (`"type": "module"`, Node `>=24.0.0`, `future-worker@0.3.0`, MIT license).
- Workspace isolation and path redaction are enforced by `src/guard.ts` (`PathGuard`) and `src/pathLabels.ts`.
- Published skills are loaded via `--skills-dir` and/or `--skills-config` in `src/extensions/skillsCatalog.ts` with hot-reload signature caching, secret scanning (`src/redact.ts`), and path segment validation (`SAFE_SEGMENT` permits leading `_` such as `_meta`).
- Protected file mutations record rollback checkpoints when `--checkpoint-dir` is enabled. The read-only `status` tool exposes the kinds supported by the enabled checkpoint, Visual QA, VM job, and Codex task backends. Existing read actions remain available for compatibility.

## Transitional Facts

- Deployed local runtimes (for example external aside/manager copies) run compiled `dist/` snapshots and must be updated/restarted after source changes to pick up new behavior.
- Optional visual QA dependencies (`playwright`, `sharp`) are declared under `optionalDependencies` and may be unavailable on minimal installs.

## Known Drift Or Follow-Up

- `intelligence/manifests/actions.yaml`, `intelligence/manifests/datasets.yaml`, and `intelligence/registry/capabilities.yaml` remain minimal scaffolds until granular action/dataset contracts are needed.
- `src/redact.ts` secret heuristics can false-positive on code identifiers like `*_TOKEN = re.compile(...)` in published skill scripts; monitor when adding new global skills.

## Source Of Truth

- Package & scripts: `package.json`
- CLI flags & runtime startup: `bin/future-worker.mjs`, `src/config.ts`
- Security & permission model: `SECURITY.md`, `src/guard.ts`, `src/runtimePolicy.ts`
- Skill catalog loading: `src/extensions/skillsCatalog.ts`
- Verification command: `npm test`
