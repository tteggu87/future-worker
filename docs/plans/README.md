---
status: Active
source_of_truth: No
last_updated: 2026-12-29
superseded_by: N/A
---

# Plans And Designs

PRDs, detailed designs, specifications, implementation plans, and migration
plans live here. Plans coordinate work but do not prove that implementation
shipped.

Use `IMPLEMENTATION_PLAN.template.md` for multi-stage work. An active plan has
one current next action; completed, superseded, or deferred plans do not.

## Active Plans

- [Future Worker 안정화·구조 정리·진입 UX 상세 구현 계획 (항목 2·3·4)](hardening-cleanup-ux-plan.ko.md) — **Next Action:** Phase 1 Step 1.3 (`test/codex-tasks-and-git-publish.test.mjs` 실패·복구 단위 테스트 작성). Phase 0(CI 복구) + Phase 1 Step 1.1(`test/drive-publisher.test.mjs`) + Step 1.2(`test/debate-runner.test.mjs`) 완료 → 나머지 대형 확장 테스트 보강 → 700줄+ 모듈 DAG 분할 → `geminiProfile`/`CODEXPRO_*` 정리 → `bin/setup.mjs` 권한 선택 UX 정비.

## Completed Or Superseded Plans

- [Future Worker 최종 아키텍처 리팩터링 상세 구현 계획](sleek-mcp-architecture.ko.md) — `Completed` (2026-12-28): 단일 읽기 전용 `status` 허브, 분류기 일원화 및 다양성 상한, 명시적 구조화 검색 상태 및 단일 뷰 렌더링 구현 및 호스트 `npm test` 전체 통과 확인([Impact Summary](../IMPACT_SUMMARY.md)).
- [Full Bash Codex Plan](full-bash-codex.ko.md) — historical planning reference.
