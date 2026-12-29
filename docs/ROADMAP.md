---
status: Active
source_of_truth: No
last_updated: 2026-12-29
superseded_by: N/A
---

# Roadmap

## Current Priorities

> 완료된 안정화·구조 정리·진입 UX 작업(Phase 1–4)은 [안정화·구조 정리·진입 UX 구현 계획](plans/hardening-cleanup-ux-plan.ko.md) (`Completed`, 2026-12-29)을 참조하세요.

1. **Align `bashRuntimeStatus` with active execution profile**: Decide whether `bashRuntimeStatus` in `src/bashEnv.ts` should mirror expanded Windows native-only selection (`resolveExpandedWindowsBash`) or remain a general-resolver probe with explicit naming.
2. **Granular `intelligence/` manifests**: Expand `intelligence/manifests/actions.yaml`, `datasets.yaml`, and `registry/capabilities.yaml` when automated contract checks are introduced.

## Completed Milestones (2026-12-29)

- **Failure-recovery unit tests for large extensions (Phase 1)**: Completed deterministic unit tests covering timeouts, malformed outputs, and partial-failure recovery across `drivePublisher.ts`, `builtinWebAdapter.ts`/`builtinWebServer.ts`, `geminiDebateRunner.ts`, `geminiCodexTasks.ts`, and `gitPublishEngine.ts`.
- **Retire `geminiProfile` dead branches & centralize `CODEXPRO_*` aliases (Phase 3)**: Consolidated all 12 `CODEXPRO_*` compatibility sites into `src/compat.ts` and removed always-true `geminiProfile` branches and dead config/Bash fields (`geminiMode`, `geminiFileTools`, `effectiveGeminiFileTools`, `geminiSharedRoute`, `isMacSharedWorkspaceBash`, `geminiBashFullRoots`, `bashFullRoots`).
- **Setup permission ordering (`bin/setup.mjs`, Phase 4)**: Reordered interactive permission display to least-to-most privilege (`1/read -> 2/edit -> s/safe -> f/full`), mapped legacy `4` to Safe Bash, and added uppercase `FULL` confirmation on legacy `3`.
- **Decompose oversized modules (Phase 2)**: Split `workspace.ts` (`workspaceOpen.ts`, `workspaceSearch.ts`), `skillsCatalog.ts` (`skillsFrontmatter.ts`, `skillsMatcher.ts`), `geminiDebateRunner.ts` (`geminiDebatePrompt.ts`), `geminiJobQueue.ts` (`geminiJobRecovery.ts`), `geminiJobs.ts` (`geminiVmProtocol.ts`), and `checkpoint.ts` (`checkpointMetadata.ts`) into strict one-way DAGs, and decomposed `BashJobManager.submit()` in `src/bashJobs.ts`.

## Deferred Legacy Work

- **Legacy read actions on mutation tools (`checkpoint`, `visual_qa`, `workspace_job`)**: Intentionally preserved so existing Gemini custom-app prompts and scripts continue to work alongside the read-only `status` hub.
- **Foreign-owner `0755` ancestor directories in `src/guardedRipgrep.ts`**: Intentionally permitted so service- or package-manager-owned read-only POSIX directories remain usable while rejecting group/world-writable directories and foreign-owned executables.

## Risks And Guardrails

- **One-way DAG discipline**: Keep extracted helper modules strictly acyclic (`workspaceOpen`/`workspaceSearch` -> `workspace`, `skillsFrontmatter`/`skillsMatcher` -> `skillsCatalog`, `geminiDebatePrompt` -> `geminiDebateRunner`, `geminiJobRecovery` -> `geminiJobQueue`, `geminiVmProtocol` -> `geminiJobs`, `checkpointMetadata` -> `checkpoint`) and preserve facade re-exports.
- **Runtime snapshot staleness**: Remember to run `npm run build` and sync/restart any external local runtime copies after modifying `src/`.
