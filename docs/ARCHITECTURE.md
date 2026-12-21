---
status: Active
source_of_truth: Yes
last_updated: 2026-12-21
superseded_by: N/A
---

# Architecture

## Purpose

Future Worker exposes operator-approved local project workspaces to Gemini web (and MCP clients) over an OAuth-protected local/Tailscale HTTPS MCP server, with guarded file/search/git/bash operations, rollback checkpoints, published skill pull, and optional Visual QA publishing to Google Drive. It is not a general remote shell daemon or multi-tenant cloud service.

## System Boundaries

- **CLI & Ingress (`bin/`)**: Parses operator flags, validates workspace roots and skills directories, manages Tailscale Funnel ingress, and boots the HTTP server.
- **Auth & Private State (`gateway/`)**: Handles OAuth client registration, consent, token issuance, and SQLite persistence outside registered workspace roots.
- **MCP Core (`src/`)**: Enforces `PathGuard`, path redaction, secret redaction, bounded reads, guarded ripgrep search, bash policy checks, and tool dispatch.
- **Extensions (`src/extensions/`)**: Implements opt-in capabilities (published skills catalog, mutation checkpoints, async job queues, Codex/debate runners, git publication).
- **Visual QA (`src/visualQa/`)**: Runs web/command capture presets, builds WebP overview/diff artifacts, and publishes results to Google Drive.

## Core Components

- **Guard & Redaction**: `src/guard.ts`, `src/pathLabels.ts`, `src/redact.ts`, `src/runtimePolicy.ts`.
- **Workspace & File Operations**: `src/workspaceCatalog.ts`, `src/fsOps.ts`, `src/readBounded.ts`, `src/readPreview.ts`, `src/textEdits.ts`, `src/searchOps.ts`, `src/guardedRipgrep.ts`.
- **Git & Repo Analysis**: `src/gitOps.ts`, `src/gitReview.ts`, `src/largeDiff.ts`, `src/analysis/*`.
- **Published Skills**: `src/extensions/skillsCatalog.ts` (loads `--skills-dir` and `--skills-config` with hot-reload cache signatures).
- **MCP Tool Registration**: `src/mcp.ts` and `src/tools/*.ts`.

## Data And Control Flow

1. Client authenticates via OAuth (`gateway/gemini.mjs`) and sends MCP tool calls to `src/http.ts`.
2. `src/mcp.ts` routes each call to the matching handler in `src/tools/`.
3. Tool handlers resolve `workspace_id` through `workspaceCatalog.ts` and validate paths via `PathGuard`.
4. Read/search/git/bash operations execute within workspace policy bounds; outputs pass through path label redaction and secret redaction before returning.
5. Protected writes record pre-change snapshots in `src/extensions/checkpoint.ts` when checkpointing is configured.

## Legacy And Transitional Paths

- Platform launchers (`Future Worker.command`, `Future Worker.bat`) wrap `bin/future-worker.mjs` for non-CLI operators.

## Known Drift Or Follow-Up

- Keep external runtime copies synced with `npm run build` output when deploying updates.
