---
status: Active
source_of_truth: No
last_updated: 2026-12-21
superseded_by: N/A
---

# Symbol Graph

This is a high-impact symbol summary, not a complete call graph.
Use codegraph, LSP, AST-aware search, or targeted `rg` results as evidence.

## High-Impact Symbols

| Symbol | Role | Called By | Calls | Change Risk |
| --- | --- | --- | --- | --- |
| `src/tools/status.ts:registerStatusTool` | Registers read-only status kinds for active backends. | `createFutureWorkerServer` | `listCheckpointsResult`, `latestVisualQaResult`, `listVisualQaPresetsResult`, `createWorkspaceJobReaders` | high |
| `src/tools/geminiJobs.ts:createWorkspaceJobReaders` | Shared job list and lookup with workspace permission and wait limits. | `registerStatusTool`, `registerWorkspaceJobTool` | Visual QA, VM job, and Codex task backends | high |
| `src/analysis/classify.ts:isManifestFile` | Recognizes project manifests using the project-type mapping. | `classifyFileRole`, `rankImportantFiles` | `manifestProjectType` | medium |
| `src/analysis/rank.ts:rankImportantFiles` | Ranks configuration and important documentation, prioritizing diversity in the first ten positions and filling unused positions from overflow. | `inspectWorkspace`, `projectAnalysis` | `isManifestFile`, `inDegreeByPath` | medium |
| `src/searchOps.ts:searchWorkspace` | Executes lexical search and attaches optional structured analysis with explicit status. | `registerWorkspaceTools` | `searchWorkspaceStructured` | high |

## Cross-Cutting Dependencies

Workspace resolution and permission checks apply to both the new status hub and legacy read actions. The structured search presentation is selected in `src/tools/workspace.ts` using the analysis status and search filters.

## Risk Notes

Test opt-in registration and workspace access when changing status handlers. Test scoped and cached inspection results when changing ranking, and verify lexical output preservation for partial, filtered, or unavailable structured results.
