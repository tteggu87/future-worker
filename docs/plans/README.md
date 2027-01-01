---
status: Active
source_of_truth: No
last_updated: 2027-01-01
superseded_by: N/A
---

# Plans And Designs

PRDs, detailed designs, specifications, implementation plans, and migration
plans live here. Plans coordinate work but do not prove that implementation
shipped.

Use `IMPLEMENTATION_PLAN.template.md` for multi-stage work. An active plan has
one current next action; completed, superseded, or deferred plans do not.

## Active Plans

- None currently active. See [Roadmap](../ROADMAP.md) for remaining future priorities.

## Completed Or Superseded Plans

- [Future Worker Cloudflare 단일 인그레스 통합 및 Keep-Alive 정합화 상세 구현 계획](cloudflare-single-ingress-plan.ko.md) — `Completed` (2027-01-01): Phase 1–4 완료 — `HTTP_SERVER_TIMEOUTS` (`120_000`/`125_000`/`135_000` ms) 단일 상수 정합화(`src/http.ts`, `bin/future-worker.mjs`, `test/healthz-diagnostics.test.mjs`), `cloudflared` `protocol: http2` 전환, `FutureWorker-Aside` 단일 Cloudflare LaunchAgent(`https://fw.tteggu.cc/mcp`) 컷오버·레거시 아카이브 완료, `TZ=UTC npm test` 101/101 및 Repo Docs 풀 게이트 통과([Impact Summary](../IMPACT_SUMMARY.md)).

- [Future Worker 안정화·구조 정리·진입 UX 상세 구현 계획 (항목 2·3·4)](hardening-cleanup-ux-plan.ko.md) — `Completed` (2026-12-29): Milestone 1–4 완료 — Phase 1 대형 확장 실패·복구 테스트 완결(`builtinWebServer` 분리 포함), Phase 3 `src/compat.ts` 일원화 및 `geminiProfile`/데드 필드 제거, Phase 4 `bin/setup.mjs` 최소→최대 권한 UX 개편, Phase 2 700줄 초과 모듈 7개 단방향 DAG 분할, `TZ=UTC npm test` 99/99 통과 및 Repo Docs 풀 게이트(0 errors, 0 warnings) 통과([Impact Summary](../IMPACT_SUMMARY.md)).
- [Future Worker 최종 아키텍처 리팩터링 상세 구현 계획](sleek-mcp-architecture.ko.md) — `Completed` (2026-12-28): 단일 읽기 전용 `status` 허브, 분류기 일원화 및 다양성 상한, 명시적 구조화 검색 상태 및 단일 뷰 렌더링 구현 및 호스트 `npm test` 전체 통과 확인([Impact Summary](../IMPACT_SUMMARY.md)).
- [Full Bash Codex Plan](full-bash-codex.ko.md) — historical planning reference.
