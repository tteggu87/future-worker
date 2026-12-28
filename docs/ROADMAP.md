---
status: Active
source_of_truth: No
last_updated: 2026-12-28
superseded_by: N/A
---

# Roadmap

## Current Priorities

1. **Failure-recovery unit tests for large extensions**: Add deterministic unit tests (mocked subprocesses/network) covering timeouts, malformed outputs, and partial-failure recovery in `src/visualQa/drivePublisher.ts`, `src/visualQa/builtinWebAdapter.ts`, `src/extensions/geminiDebateRunner.ts`, `src/extensions/geminiCodexTasks.ts`, and `src/extensions/gitPublishEngine.ts`.
2. **Decompose oversized extension modules**: Break down remaining 700+ line modules (`src/extensions/skillsCatalog.ts`, `src/extensions/geminiJobQueue.ts`, `src/extensions/geminiJobs.ts`, `src/extensions/geminiDebateRunner.ts`, `src/extensions/checkpoint.ts`) into focused state, I/O, and policy submodules following the `bashPolicy -> bashEnv -> bashOps` pattern.
3. **Align `bashRuntimeStatus` with active execution profile**: Decide whether `bashRuntimeStatus` in `src/bashEnv.ts` should mirror expanded Windows native-only selection (`resolveExpandedWindowsBash`) or remain a general-resolver probe with explicit naming.

## Next Structural Alignments

- **Retire `geminiProfile` dead branches**: Audit and remove always-true `config.geminiProfile` branches across `src/guard.ts`, `src/bashPolicy.ts`, `src/bashEnv.ts`, `src/bashOps.ts`, `src/gitOps.ts`, `src/tools/checkpoint.ts`, and `src/analysis/impact.ts` once no non-Gemini caller remains.
- **Centralize `CODEXPRO_*` compatibility aliases**: Consolidate legacy `CODEXPRO_*` environment/marker fallbacks (`CODEXPRO_GEMINI_RIPGREP`, `CODEXPRO_HOME`, `CODEXPRO_VISUAL_*`, `CODEXPRO_VM_*`, `CODEXPRO_GIT_AUTH_HOME`) into one documented compatibility module.
- **Setup permission ordering (`bin/setup.mjs`)**: Clarify or reorder interactive permission options (`1 -> 2 -> 4 -> 3`) without breaking existing operator muscle memory or docs.
- **Granular `intelligence/` manifests**: Expand `intelligence/manifests/actions.yaml`, `datasets.yaml`, and `registry/capabilities.yaml` when automated contract checks are introduced.

## Deferred Legacy Work

- **Legacy read actions on mutation tools (`checkpoint`, `visual_qa`, `workspace_job`)**: Intentionally preserved so existing Gemini custom-app prompts and scripts continue to work alongside the read-only `status` hub.
- **Foreign-owner `0755` ancestor directories in `src/guardedRipgrep.ts`**: Intentionally permitted so service- or package-manager-owned read-only POSIX directories remain usable while rejecting group/world-writable directories and foreign-owned executables.

## Risks And Guardrails

- **Security invariant drift**: Leaving always-true `geminiProfile` branches scattered across guard and execution modules obscures which security checks are unconditional; remove them carefully with full regression coverage (`npm test`).
- **Extension regression risk**: Large stateful modules (`geminiJobQueue.ts`, `drivePublisher.ts`, `skillsCatalog.ts`) are harder to change safely without isolated unit tests; prioritize adding tests before structural splits.
- **Runtime snapshot staleness**: Remember to run `npm run build` and sync/restart any external local runtime copies after modifying `src/`.
