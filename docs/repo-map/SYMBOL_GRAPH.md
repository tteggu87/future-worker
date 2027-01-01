---
status: Active
source_of_truth: No
last_updated: 2027-01-01
superseded_by: N/A
---

# Symbol Graph

This is a high-impact symbol summary, not a complete call graph.
Use codegraph, LSP, AST-aware search, or targeted `rg` results as evidence.

## High-Impact Symbols

| Symbol | Role | Called By | Calls | Change Risk |
| --- | --- | --- | --- | --- |
| `src/http.ts:HTTP_SERVER_TIMEOUTS` | Single reverse-proxy-safe HTTP listener timeout contract (`keepAliveTimeout: 120_000`, `headersTimeout: 125_000`, `requestTimeout: 135_000`). | `src/http.ts:startBackend`, `bin/future-worker.mjs:startRuntime` | `node:http.createServer` | medium |
| `src/tools/status.ts:registerStatusTool` | Registers read-only status kinds for active backends and notes the `get_codex_debate` boundary when Codex debate is enabled. | `createFutureWorkerServer` | `listCheckpointsResult`, `latestVisualQaResult`, `listVisualQaPresetsResult`, `createWorkspaceJobReaders` | high |
| `src/tools/debate.ts:registerGeminiDebateTools` | Registers `codex_debate`, `get_codex_debate`, and `cancel_codex_debate` with default `wait_ms` up to `debate.waitLimit` (45s) unless `wait_ms=0`. | `createFutureWorkerServer` | `waitMilliseconds`, `GeminiCodexDebate.submit`, `GeminiCodexDebate.wait`, `GeminiCodexDebate.get`, `GeminiCodexDebate.cancel` | medium |
| `src/tools/geminiJobs.ts:createWorkspaceJobReaders` | Shared job list and lookup with workspace permission and wait limits across Visual QA, VM, Codex task, and async Bash backends. | `registerStatusTool`, `registerWorkspaceJobTool` | Visual QA, VM job, Codex task, and `BashJobManager` backends | high |
| `src/guardedRipgrep.ts:withGuardedRipgrep` | Resolves a trusted operator `rg` binary with component/symlink-chain checks and provisions a private snapshot directory. | `src/searchOps.ts:searchWorkspace` | `operatorRipgrep`, `resolveTrustedRipgrepCandidate`, `isTrustedRipgrepDirectory`, `isTrustedRipgrepExecutable` | high |
| `src/bashPolicy.ts:assertSafeCommand` | Enforces `off`/`safe`/`full` Bash command policy, blocked patterns, and package-script allowlist. | `src/bashOps.ts:validateBashBatch`, `src/bashOps.ts:runBash` | `startsWithAllowedPrefix` | high |
| `src/bashEnv.ts:resolveBashInvocation` | Resolves general Bash runtime and executable across POSIX and Windows (`bashRuntimeStatus` probes this resolver). | `src/bashOps.ts:runBash`, `src/gitOps.ts`, `src/bashEnv.ts:bashRuntimeStatus` | `windowsGitBashCandidates`, `commandPathCandidates`, `isWslLauncher` | high |
| `src/bashOps.ts:runBash` | Executes bounded workspace Bash commands/batches, enforces timeouts/output budgets, and re-exports policy/env helpers. | `src/tools/bash.ts` | `assertSafeCommand`, `assertBashSession`, `resolveBashInvocation`, `resolveExpandedWindowsBash`, `makeRestrictedBashEnv`, `decodeBashOutput`, `terminateProcessTree` | high |
| `src/bashStreamBuffer.ts:HeadTailStreamBuffer` | Bounded Head (4 KiB) + Tail (28 KiB) stream buffer with POSIX/Windows UTF-8 seam snapping and long-line split-secret defense. | `src/bashJobs.ts:BashJobManager` | `decodeBashOutput`, `trimTrailingIncompleteUtf8` | medium |
| `src/bashJobs.ts:BashJobManager` | Manages in-memory async background Bash jobs (max 3 concurrent, 10 min timeout, Wait-Then-Detach, monotonic timing, bounded waiters, `operation_id`, and live `bash-policy` kill switch). | `src/http.ts:startBackend`, `src/tools/bash.ts`, `src/tools/geminiJobs.ts` | `HeadTailStreamBuffer`, `assertBashSession`, `assertSafeCommand`, `resolveBashInvocation`, `resolveExpandedWindowsBash`, `makeRestrictedBashEnv`, `terminateProcessTree`, `terminateExpandedWindowsProcessTree` | high |
| `src/analysis/classify.ts:isManifestFile` | Recognizes project manifests using the project-type mapping. | `classifyFileRole`, `rankImportantFiles` | `manifestProjectType` | medium |
| `src/analysis/rank.ts:rankImportantFiles` | Ranks configuration and important documentation, prioritizing diversity in the first ten positions and filling unused positions from overflow. | `inspectWorkspace`, `projectAnalysis` | `isManifestFile`, `inDegreeByPath` | medium |
| `src/extensions/geminiPatch.ts:applyGeminiEdits` | Applies mixed atomic file creations (`expected_sha256: null` + `content`), full replacements (`content`), and partial `edits` across up to 32 files under one checkpoint (`bytes_and_mode` on Windows). | `src/tools/files.ts:registerFileMutationTools` | `guardedPath`, `withFileWriteLocks`, `applyTextEdits`, `findSecretMatch`, `finishPatch` | high |
| `src/gitOps.ts:readGitLogStructured` | Returns POSIX-parity `{ available, commits, reason? }` Git history using `rev-parse` plumbing for unborn/non-git detection, `LC_ALL=C`, UTC `Z` timestamp support, and 20s timeout for Windows `git`/`open_workspace`. | `src/tools/git.ts`, `src/tools/workspaceOpen.ts` | `gitExecutable`, `gitArgs`, `gitEnv`, `GIT_LOG_DATE`, `redactSensitiveText` | medium |
| `src/gitOps.ts:readGitReviewDiff` | Captures bounded Git diffs with `--no-renames`, `context.root`-aligned fail-closed `PathGuard` filtering, low-priority lockfile deferral (160-char note cap), and 16 KiB pathspec cap on Windows. | `src/tools/git.ts` | `nearestGitContext`, `runReviewGit`, `isLowPriorityDiffPath`, `appendDeferredDiffNote`, `formatReviewDiff` | medium |
| `src/extensions/geminiJobQueue.ts:GeminiJobQueue` | Persists and schedules async VM, Codex, debate, and Visual QA jobs, delegating scratch cleanup and host-job recovery to `GeminiJobRecovery` (`geminiJobRecovery.ts`). | `GeminiJobs`, `GeminiCodexTasks`, `GeminiCodexDebate`, `VisualQa` | `GeminiJobState`, `GeminiJobRecovery`, `takeGeminiSnapshot` | high |
| `src/extensions/checkpoint.ts:CheckpointStore` | Records and restores atomic multi-file checkpoints using schemas, macOS metadata helpers, and fsync primitives from `checkpointMetadata.ts`. | `WorkspaceCheckpoints`, `src/tools/checkpoint.ts` | `checkpointMetadata.ts`, `fileImages.ts`, `filePublish.ts`, `withFileWriteLocks` | high |
| `src/tools/workspace.ts:registerWorkspaceTools` | Facade registering `list_workspaces`, `open_workspace` (`workspaceOpen.ts`), `inspect_workspace`, `tree`, `search` (`workspaceSearch.ts`), and `load_skill`. | `createFutureWorkerServer` | `registerOpenWorkspaceTool`, `runWorkspaceInspection`, `registerSearchTool` | high |
| `src/searchOps.ts:searchWorkspace` | Executes lexical search (via guarded ripgrep for shared-Gemini regex) and attaches optional structured analysis with explicit status. | `registerSearchTool` | `withGuardedRipgrep`, `searchWorkspaceStructured` | high |

## Cross-Cutting Dependencies

Workspace resolution and permission checks apply to both the new status hub and legacy read actions. The structured search presentation is selected in `src/tools/workspaceSearch.ts` using the analysis status and search filters. Bash modules follow a strict DAG (`src/bashPolicy.ts` <- `src/bashEnv.ts` <- `src/bashStreamBuffer.ts` & `src/bashOps.ts` <- `src/bashJobs.ts`), with `src/bashOps.ts` preserving all historical exports for existing callers.

## Risk Notes

Test opt-in registration and workspace access when changing status handlers. Test POSIX permission and symlink-chain edge cases in `test/guarded-ripgrep.test.mjs` when modifying `src/guardedRipgrep.ts`. Preserve all `src/bashOps.ts` re-exports and test `test/bash-policy.test.mjs` and `test/dev-tools.test.mjs` when touching Bash policy or environment modules.
