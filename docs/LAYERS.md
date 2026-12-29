---
status: Active
source_of_truth: Yes
last_updated: 2026-12-29
superseded_by: N/A
---

# Layers

## Layer Inventory

| Layer | Paths | Role |
| --- | --- | --- |
| **CLI & Ingress** | `bin/`, `Future Worker.command`, `Future Worker.bat` | Operator CLI parsing, instance lease/binding, interactive setup, Tailscale Funnel ingress, Visual QA bootstrap. |
| **Gateway & OAuth State** | `gateway/` | OAuth 2.0 / PKCE authorization, consent screen, bearer token validation, private SQLite state outside workspaces. |
| **Policy & Security Core** | `src/config.ts`, `src/compat.ts`, `src/guard.ts`, `src/pathLabels.ts`, `src/redact.ts`, `src/runtimePolicy.ts`, `src/bashPolicy.ts`, `src/guardedRipgrep.ts` | Workspace containment (`PathGuard`), path/secret redaction, centralized `CODEXPRO_*` compatibility definitions (`src/compat.ts`), dynamic fail-closed bash policy, safe bash allowlist, and trusted ripgrep resolution. |
| **Operations & Analysis** | `src/fsOps.ts`, `src/readBounded.ts`, `src/readPreview.ts`, `src/textEdits.ts`, `src/searchOps.ts`, `src/gitOps.ts`, `src/gitReview.ts`, `src/largeDiff.ts`, `src/bashEnv.ts`, `src/bashStreamBuffer.ts`, `src/bashOps.ts`, `src/bashJobs.ts`, `src/analysis/*` | Bounded file reads/edits, ripgrep/Node search, Git inspection, Bash environment resolution, UTF-8/secret-safe stream buffering, sync/async process execution (`BashJobManager`), and repository/symbol analysis. |
| **Extensions & Visual QA** | `src/extensions/*`, `src/visualQa/*` | Opt-in published skills catalog (`skillsCatalog`/`skillsFrontmatter`/`skillsMatcher`), mutation checkpoints (`checkpoint`/`checkpointMetadata`), async VM/Codex/debate job queues (`geminiJobQueue`/`geminiJobRecovery`, `geminiJobs`/`geminiVmProtocol`, `geminiDebateRunner`/`geminiDebatePrompt`), Git publication, browser capture, WebP diffing, and Google Drive upload. |
| **MCP Tool & HTTP Surface** | `src/http.ts`, `src/mcp.ts`, `src/tools/*` | Loopback Express 5 transport, bearer auth, global `sanitizeResult()`, and CQRS MCP tool schemas/handlers (`status`, `workspace`/`workspaceOpen`/`workspaceSearch`, `files`, `bash`, `git`, `checkpoint`, `visualQa`, `geminiJobs`, `codexTasks`, `debate`). |
| **Derived Memory & Build Output** | `dist/`, `state/repo_docs_index.sqlite`, `wiki/` | Compiled JavaScript runtime output, disposable SQLite repo-docs search index, and non-canonical session memory. |

## Layer Responsibilities

- **CLI & Ingress (`bin/`)**:
  - Computes operator-approved root lists, permission flags, and private directory boundaries; holds `serve-lock.sqlite` and commits `instance.json` atomically.
  - Canonical artifacts: `bin/future-worker.mjs`, `bin/instance.mjs`, `bin/tailscale.mjs`, `bin/setup.mjs`.
  - Sidecar/derived: external `--state-dir` files (`instance.json`, `serve-lock.sqlite`).
- **Gateway & OAuth State (`gateway/`)**:
  - Stores OAuth clients, setup keys, and revocable grants in operator-owned `0600` SQLite storage (`oauth.sqlite`).
  - Canonical artifacts: `gateway/gemini.mjs`, `gateway/state.mjs`, `gateway/windows-state.mjs`.
- **Policy & Security Core (`src/`)**:
  - Enforces path containment, single-link file checks, secret detection/masking, `0600` runtime bash policy reads, safe command allowlisting, and component-by-component ripgrep trust validation.
  - Canonical artifacts: `src/guard.ts`, `src/redact.ts`, `src/runtimePolicy.ts`, `src/bashPolicy.ts`, `src/guardedRipgrep.ts`.
- **Operations & Analysis (`src/`, `src/analysis/`)**:
  - Executes workspace I/O, search, Git, Bash, and static repository mapping within the limits set by Policy & Security Core.
  - Sidecar/derived: in-memory repository analysis caches (`src/analysis/cache.ts`).
- **Extensions & Visual QA (`src/extensions/`, `src/visualQa/`)**:
  - Stores opt-in rollback snapshots (`--checkpoint-dir`), job state, published skill snapshots, and Drive-published WebP artifacts outside registered workspace roots.
- **MCP Tool & HTTP Surface (`src/http.ts`, `src/mcp.ts`, `src/tools/`)**:
  - Registers tools based on operator flags, binds read-only `status` kinds to active backends, and enforces `sanitizeResult()` on all text and `structuredContent` outputs.
- **Derived Memory & Build Output (`dist/`, `state/`, `wiki/`)**:
  - `dist/` is compiled from `src/` by `npm run build` (gitignored); `state/repo_docs_index.sqlite` and `wiki/` are non-canonical discovery aids.

## Cross-Layer Rules

1. **Private state isolation**: OAuth state, checkpoints, diagnostics logs, bash policy files, rclone/Drive bindings, and skills directories must never overlap registered workspace roots.
2. **Mandatory sanitization boundary**: Every MCP tool output (including errors) must pass through `sanitizeResult()` in `src/mcp.ts` so absolute host paths and secrets are redacted before leaving the loopback server.
3. **Strict Bash module DAG**: Dependencies must flow strictly one way: `src/bashPolicy.ts` <- `src/bashEnv.ts` <- `src/bashStreamBuffer.ts` & `src/bashOps.ts` <- `src/bashJobs.ts`. Lower layers must never import higher layers.
4. **CQRS read/write separation**: Read-only status queries belong in `src/tools/status.ts` with `READ_ONLY_ANNOTATIONS`, sharing underlying readers with legacy action handlers while keeping mutations/executions on separate write/action tools.
5. **Derived outputs are non-canonical**: `dist/`, `state/repo_docs_index.sqlite`, and `wiki/` never override `src/`, `gateway/`, `bin/`, or `docs/` source-of-truth documents.

## Transitional Layer Exceptions

- **`CODEXPRO_*` compatibility layer (`src/compat.ts`)**: Legacy `CODEXPRO_*` environment aliases (e.g., `CODEXPRO_GEMINI_RIPGREP`, `CODEXPRO_HOME`, `CODEXPRO_VISUAL_*`), VM protocol markers, and reserved branch prefixes are centralized in `src/compat.ts` for backwards compatibility with existing operator setups while keeping `geminiProfile` invariants unconditional.
- **Legacy read actions**: `checkpoint`, `visual_qa`, and `workspace_job` retain read actions (`list`/`get`/`latest`) alongside the read-only `status` hub for existing MCP clients.
- **External deployed runtimes**: Local aside/manager runtimes execute compiled `dist/` snapshots and must be rebuilt/redeployed after `src/` edits.
