---
title: Repo Memory Index
type: meta
status: active
source_of_truth: false
---

# Repo Memory Index

This page is a derived reading map for future sessions.
It does not replace `AGENTS.md`, current docs, intelligence manifests, or live code.

## Start Here

- [Repository operating rules](../../AGENTS.md)
- [Documentation portal](../../docs/README.md)
- [Current repository state](../../docs/CURRENT_STATE.md)
- [Current architecture](../../docs/ARCHITECTURE.md)
- [Layer boundaries](../../docs/LAYERS.md)
- [Roadmap](../../docs/ROADMAP.md)
- [Impact summary](../../docs/IMPACT_SUMMARY.md)
- [Recent repo-memory activity](log.md)

## Code Reading Routes

- [Repository map](../../docs/repo-map/README.md)
- [Entrypoints](../../docs/repo-map/ENTRYPOINTS.md)
- [Modules](../../docs/repo-map/MODULES.md)
- [Symbol graph](../../docs/repo-map/SYMBOL_GRAPH.md)
- [Data flow](../../docs/repo-map/DATA_FLOW.md)
- [Glossary](../../intelligence/glossary.yaml)
- [Entity manifest](../../intelligence/manifests/entities.yaml)

## High-Signal Analyses

- [Skills integration guide](../../docs/SKILLS_INTEGRATION.md)
- [Security model](../../SECURITY.md)

## Source Notes

- No standalone external source notes recorded under `wiki/sources/` yet.

## Concepts And Projects

- [Active stabilization, cleanup & setup UX plan](../../docs/plans/hardening-cleanup-ux-plan.ko.md)
- [Completed MCP architecture refactor plan](../../docs/plans/sleek-mcp-architecture.ko.md)
- [Visual QA example workspace](../../examples/visual-qa/README.md)

## Open Questions

- Should `bashRuntimeStatus` in `src/bashEnv.ts` mirror expanded Windows native-only Bash selection or remain a general-resolver probe? (See [Roadmap](../../docs/ROADMAP.md) and [Current state](../../docs/CURRENT_STATE.md).)
- When should always-true `geminiProfile` branches and `CODEXPRO_*` legacy env aliases be retired or consolidated? (See [Layers](../../docs/LAYERS.md) and [Roadmap](../../docs/ROADMAP.md).)
