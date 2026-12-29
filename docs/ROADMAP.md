---
status: Active
source_of_truth: No
last_updated: 2026-12-29
superseded_by: N/A
---

# Roadmap

## Current Priorities

> 상세 단계별 실행 계획은 [안정화·구조 정리·진입 UX 구현 계획](plans/hardening-cleanup-ux-plan.ko.md)을 참조하세요.

1. **Failure-recovery unit tests for large extensions (Phase 1)**: Add deterministic unit tests (mocked subprocesses/network) covering timeouts, malformed outputs, and partial-failure recovery in `src/visualQa/drivePublisher.ts`, `src/visualQa/builtinWebAdapter.ts`, `src/extensions/geminiDebateRunner.ts`, `src/extensions/geminiCodexTasks.ts`, and `src/extensions/gitPublishEngine.ts`.
2. **Decompose oversized modules (Phase 2)**: Break down remaining 700+ line modules (`src/tools/workspace.ts`, `src/extensions/skillsCatalog.ts`, `src/extensions/geminiJobQueue.ts`, `src/extensions/geminiJobs.ts`, `src/extensions/geminiDebateRunner.ts`, `src/extensions/checkpoint.ts`, and `src/bashJobs.ts` `submit()`) into focused submodules following the `bashPolicy -> bashEnv -> bashStreamBuffer/bashOps -> bashJobs` pattern.
3. **Align `bashRuntimeStatus` with active execution profile**: Decide whether `bashRuntimeStatus` in `src/bashEnv.ts` should mirror expanded Windows native-only selection (`resolveExpandedWindowsBash`) or remain a general-resolver probe with explicit naming.

## Next Structural Alignments

- **Retire `geminiProfile` dead branches (Phase 3)**: Audit and remove always-true `config.geminiProfile`, unused `geminiMode`/`geminiFileTools`, and unconfigured `geminiSharedRoute` branches (37 sites) across `src/guard.ts`, `src/bashPolicy.ts`, `src/bashEnv.ts`, `src/bashOps.ts`, `src/gitOps.ts`, `src/tools/checkpoint.ts`, and `src/analysis/impact.ts`.
- **Centralize `CODEXPRO_*` compatibility aliases (Phase 3)**: Consolidate legacy `CODEXPRO_*` environment/marker fallbacks (12 sites) into `src/compat.ts`.
- **Setup permission ordering (`bin/setup.mjs`, Phase 4)**: Reorder interactive permission display to least-to-most privilege (`1/read -> 2/edit -> s/safe -> f/full`) with explicit confirmation on legacy `3` input to prevent muscle-memory mistakes.
- **Granular `intelligence/` manifests**: Expand `intelligence/manifests/actions.yaml`, `datasets.yaml`, and `registry/capabilities.yaml` when automated contract checks are introduced.

## Deferred Legacy Work

- **Legacy read actions on mutation tools (`checkpoint`, `visual_qa`, `workspace_job`)**: Intentionally preserved so existing Gemini custom-app prompts and scripts continue to work alongside the read-only `status` hub.
- **Foreign-owner `0755` ancestor directories in `src/guardedRipgrep.ts`**: Intentionally permitted so service- or package-manager-owned read-only POSIX directories remain usable while rejecting group/world-writable directories and foreign-owned executables.

## Risks And Guardrails

- **Security invariant drift**: Leaving always-true `geminiProfile` branches scattered across guard and execution modules obscures which security checks are unconditional; remove them carefully with full regression coverage (`npm test`).
- **Extension regression risk**: Large stateful modules (`geminiJobQueue.ts`, `drivePublisher.ts`, `skillsCatalog.ts`) are harder to change safely without isolated unit tests; prioritize adding tests before structural splits.
- **Runtime snapshot staleness**: Remember to run `npm run build` and sync/restart any external local runtime copies after modifying `src/`.
