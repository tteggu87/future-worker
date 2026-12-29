---
status: Active
source_of_truth: No
last_updated: 2026-12-29
superseded_by: N/A
---

# Modules

## Module Inventory

| Module Or Directory | Responsibility | Key Files | Change Risk |
| --- | --- | --- | --- |
| `bin/` | CLI commands, setup wizard, Tailscale Funnel ingress, instance config | `bin/future-worker.mjs`, `bin/setup.mjs`, `bin/tailscale.mjs`, `bin/instance.mjs` | high |
| `gateway/` | OAuth 2.0 / PKCE gateway and private SQLite state | `gateway/gemini.mjs`, `gateway/state.mjs`, `gateway/windows-state.mjs` | high |
| `src/` (core) | Guardrails, config, centralized `CODEXPRO_*` compat (`src/compat.ts`), HTTP/MCP transport, file/git (`gitOps`, `gitReview` shared UTC log/diff-deferral helpers)/search/guarded ripgrep, and layered Bash policy/env/stream-buffer/execution/async jobs | `src/http.ts`, `src/mcp.ts`, `src/compat.ts`, `src/guard.ts`, `src/redact.ts`, `src/guardedRipgrep.ts`, `src/gitOps.ts`, `src/gitReview.ts`, `src/bashPolicy.ts`, `src/bashEnv.ts`, `src/bashStreamBuffer.ts`, `src/bashOps.ts`, `src/bashJobs.ts`, `src/fsOps.ts` | high |
| `src/tools/` | MCP tool schemas, compound bootstrap/search/batch-bash handlers, unified atomic `apply_patch`, shared read-only `status` hub | `src/tools/workspace.ts`, `src/tools/workspaceOpen.ts`, `src/tools/workspaceSearch.ts`, `src/tools/files.ts`, `src/tools/batchRead.ts`, `src/tools/bash.ts`, `src/tools/debate.ts`, `src/tools/git.ts`, `src/tools/status.ts`, `src/tools/visualQa.ts` | medium |
| `src/extensions/` | Skills catalog (`skillsCatalog`/`skillsFrontmatter`/`skillsMatcher`), checkpoints (`checkpoint`/`checkpointMetadata`), unified atomic patch engine, job queues (`geminiJobQueue`/`geminiJobRecovery`), VM runner (`geminiJobs`/`geminiVmProtocol`), Codex/debate runners (`geminiDebateRunner`/`geminiDebatePrompt`) | `src/extensions/skillsCatalog.ts`, `src/extensions/skillsFrontmatter.ts`, `src/extensions/skillsMatcher.ts`, `src/extensions/checkpoint.ts`, `src/extensions/checkpointMetadata.ts`, `src/extensions/geminiPatch.ts`, `src/extensions/geminiJobQueue.ts`, `src/extensions/geminiJobRecovery.ts`, `src/extensions/geminiJobs.ts`, `src/extensions/geminiVmProtocol.ts`, `src/extensions/geminiDebateRunner.ts`, `src/extensions/geminiDebatePrompt.ts` | medium |
| `src/analysis/` | Repository map, manifest classification, ranking, symbol graph, impact analysis | `src/analysis/index.ts`, `src/analysis/classify.ts`, `src/analysis/rank.ts`, `src/analysis/graph.ts`, `src/analysis/impact.ts` | medium |
| `src/visualQa/` | Browser/command screenshot capture, loopback static/proxy server (`builtinWebServer`), diffing, Drive publishing | `src/visualQa/runner.ts`, `src/visualQa/builtinWebAdapter.ts`, `src/visualQa/builtinWebServer.ts`, `src/visualQa/drivePublisher.ts`, `src/visualQa/diff.ts` | medium |
| `scripts/` | Repository helper scripts and repo-docs SQLite retrieval tooling | `scripts/guest-source-check.py`, `scripts/repo_docs_retrieval.py`, `scripts/repo_docs_query.sh` | low |
| `test/` | Automated integration and policy test suites | `test/smoke.test.mjs`, `test/bash-policy.test.mjs`, `test/bash-jobs.test.mjs`, `test/guarded-ripgrep.test.mjs`, `test/skills-pull.test.mjs`, `test/redact.test.mjs` | low |

## Ownership Boundaries

- `gateway/` owns OAuth and private state isolation (must remain outside registered workspaces).
- `src/guard.ts`, `src/redact.ts`, and `src/guardedRipgrep.ts` own path containment, secret redaction, and executable trust validation across tools and skill loading.
- `src/bashPolicy.ts` owns safe-command allowlists and workspace Bash eligibility; `src/bashEnv.ts` owns environment construction, executable resolution, and Windows output decoding; `src/bashStreamBuffer.ts` owns Head+Tail ring buffering with UTF-8 and seam-secret protection; `src/bashOps.ts` owns synchronous process execution, batch enforcement, process-tree termination, and public re-exports; `src/bashJobs.ts` owns in-memory async background Bash lifecycle, monotonic timing, bounded waiters, and live policy kill switches.
- `src/extensions/skillsCatalog.ts` owns global (`--skills-dir`) and workspace (`--skills-config`) skill discovery and hot-reload caching.
- `dist/` is generated TypeScript build output (gitignored).

## Transitional Or Legacy Modules

- `examples/visual-qa/` provides a reference capture project used for manual and automated Visual QA verification.
