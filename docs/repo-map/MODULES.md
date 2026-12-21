---
status: Active
source_of_truth: No
last_updated: 2026-12-21
superseded_by: N/A
---

# Modules

## Module Inventory

| Module Or Directory | Responsibility | Key Files | Change Risk |
| --- | --- | --- | --- |
| `bin/` | CLI commands, setup wizard, Tailscale Funnel ingress, instance config | `bin/future-worker.mjs`, `bin/setup.mjs`, `bin/tailscale.mjs`, `bin/instance.mjs` | high |
| `gateway/` | OAuth 2.0 / PKCE gateway and private SQLite state | `gateway/gemini.mjs`, `gateway/state.mjs`, `gateway/windows-state.mjs` | high |
| `src/` (core) | Guardrails, config, HTTP/MCP transport, file/git/search/bash ops | `src/http.ts`, `src/mcp.ts`, `src/guard.ts`, `src/redact.ts`, `src/bashOps.ts`, `src/fsOps.ts` | high |
| `src/tools/` | MCP tool schemas, shared read-only status handlers, and mutation handlers | `src/tools/workspace.ts`, `src/tools/files.ts`, `src/tools/bash.ts`, `src/tools/git.ts`, `src/tools/status.ts`, `src/tools/visualQa.ts` | medium |
| `src/extensions/` | Skills catalog, checkpoints, job queues, Codex/debate runners | `src/extensions/skillsCatalog.ts`, `src/extensions/checkpoint.ts`, `src/extensions/geminiJobQueue.ts` | medium |
| `src/analysis/` | Repository map, manifest classification, ranking, symbol graph, impact analysis | `src/analysis/index.ts`, `src/analysis/classify.ts`, `src/analysis/rank.ts`, `src/analysis/graph.ts`, `src/analysis/impact.ts` | medium |
| `src/visualQa/` | Browser/command screenshot capture, diffing, Drive publishing | `src/visualQa/runner.ts`, `src/visualQa/drivePublisher.ts`, `src/visualQa/diff.ts` | medium |
| `scripts/` | Repository helper scripts and repo-docs SQLite retrieval tooling | `scripts/guest-source-check.py`, `scripts/repo_docs_retrieval.py`, `scripts/repo_docs_query.sh` | low |
| `test/` | Automated integration and policy test suites | `test/smoke.test.mjs`, `test/bash-policy.test.mjs`, `test/skills-pull.test.mjs`, `test/redact.test.mjs` | low |

## Ownership Boundaries

- `gateway/` owns OAuth and private state isolation (must remain outside registered workspaces).
- `src/guard.ts` and `src/redact.ts` own path containment and secret redaction across all tools and skill loading.
- `src/extensions/skillsCatalog.ts` owns global (`--skills-dir`) and workspace (`--skills-config`) skill discovery and hot-reload caching.
- `dist/` is generated TypeScript build output (gitignored).

## Transitional Or Legacy Modules

- `examples/visual-qa/` provides a reference capture project used for manual and automated Visual QA verification.
