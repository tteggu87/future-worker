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

- [Future Worker 안정화·구조 정리·진입 UX 상세 구현 계획 (항목 2·3·4)](hardening-cleanup-ux-plan.ko.md) — **Next Action:** Milestone 1 (CI 타임아웃 분리 커밋 → Step 1.3 `test/codex-tasks-and-git-publish.test.mjs:492` 보정·커밋 → Step 1.4 `test/builtin-web-adapter.test.mjs` 작성·푸시). 최적 실행 순서: Milestone 1(Phase 1 완결) → Milestone 2(Phase 3 레거시 정리 + Phase 4 `bin/setup.mjs` UX) → Milestone 3(Phase 2 7개 대형 모듈 DAG 분할) → Milestone 4(문서 마감 + 운영 `FutureWorker-Aside` 1회 반영).

## Completed Or Superseded Plans

- [Future Worker 최종 아키텍처 리팩터링 상세 구현 계획](sleek-mcp-architecture.ko.md) — `Completed` (2026-12-28): 단일 읽기 전용 `status` 허브, 분류기 일원화 및 다양성 상한, 명시적 구조화 검색 상태 및 단일 뷰 렌더링 구현 및 호스트 `npm test` 전체 통과 확인([Impact Summary](../IMPACT_SUMMARY.md)).
- [Full Bash Codex Plan](full-bash-codex.ko.md) — historical planning reference.
