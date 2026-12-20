---
name: codegraph-rg
description: Explore and trace codebases using CodeGraph CLI for call graphs and symbol context, paired with search/ripgrep for exact text or regex matches and guarded Future Worker tools for edits.
allowed-tools: list_workspaces open_workspace bash search read edit apply_patch inspect_workspace
metadata:
  category: exploration
---

# CodeGraph + Ripgrep Workflow

Use this workflow to map unfamiliar areas, trace callers/callees, and assess change impact before editing files.

1. **Check index readiness**
   - Identify the workspace with `list_workspaces`.
   - Run `codegraph status` via `bash` (allowed in Safe Bash). If no `.codegraph/` index exists, fall back to `inspect_workspace` and `search`. If the index is stale after recent edits, run `codegraph sync`.

2. **Trace structure and call paths with `codegraph`**
   - Broad area discovery: `codegraph explore "<query>"` or `codegraph context "<task>"`.
   - Single symbol or file trail: `codegraph node <symbol_or_file>`.
   - Dependency and blast-radius checks before refactoring:
     - `codegraph callers <symbol>` / `codegraph callees <symbol>`
     - `codegraph impact <symbol>`
     - `codegraph implementations <symbol>`
     - `codegraph affected <changed_files...>`
     - `codegraph cycles`

3. **Pinpoint exact lines with `search` (ripgrep)**
   - Use Future Worker's `search` tool (`regex=false` for literals, `regex=true` when `rg` is configured via `PATH` or `FUTURE_WORKER_RIPGREP`) for exact string, error message, config key, or regex matches.
   - Avoid using raw `cat`, `grep`, or `rg` in Safe Bash; `search` and `read` enforce workspace path guards and secret redaction.

4. **Read and edit through guarded tools**
   - Read exact line ranges with `read` (`around_line`, `ranges`, or `outline`) to obtain the current full-file `sha256`.
   - Apply modifications with `edit` or `apply_patch` (never mutate source files via `bash`) so SHA-256 preimage checks and restorable checkpoints stay intact.
