---
title: CI 자동 복구 워크플로우 단계별 진화 사고 실험 (Level 1~3)
type: analysis
status: draft
source_of_truth: false
as_of_commit: 0728d1a
evidence_confidence: medium
canonical_sources:
  - .github/workflows/test.yml
  - docs/ci-auto-fix-workflow.ko.md
  - src/guard.ts
  - src/bashPolicy.ts
  - src/extensions/checkpoint.ts
assumptions:
  - "GitHub Actions Test 워크플로우는 macos-latest 및 windows-latest 매트릭스로 동작하며, 러너 큐 지연/미할당 노이즈가 주기적으로 발생한다."
unresolved_conflicts: []
---

# CI 자동 복구 워크플로우 단계별 진화 사고 실험 (Level 1~3)

## Question

[Future Worker CI 자동 복구 워크플로우](../../docs/ci-auto-fix-workflow.ko.md)를 운영할 때, 인간의 주의력과 에이전트 리소스를 낭비하지 않으면서 보안·무결성 경계를 훼손하지 않는 최적의 자동화 수준은 어디인가?

## Answer

핵심 통찰은 **노이즈를 앞단에서 걸러내어 인간의 주의력과 에이전트 노력을 오직 실제 코드 회귀(real code regression)에만 집중시키는 것**이다.

| 단계 | 구조 | 장점 | 한계 / 리스크 | 판단 |
| :--- | :--- | :--- | :--- | :--- |
| **Level 1 (현재)** | Gmail `GitHub/CI` 라벨 + 하루 2회 폴링 + 수동 승인 | 추가 서버 불필요, 도입이 빠르고 안전함 | 알림 기반이라 폴링 지연 발생, 매번 실패 유형(코드 vs 러너 용량)을 파싱해야 함 | 과도기 기준선 |
| **Level 2 (최적 균형점)** | **3-way 실패 분류기 + 격리된 Draft PR** | 인프라 노이즈 완전 차단, 일시 오류 자동 재시도, 인간은 트리아지 대신 10초 병합 판단만 수행 | 분류기/Draft PR 자동화 파이프라인 초기 구성 필요 | **권장 목표** |
| **Level 3 (과잉 설계 함정)** | `main` 완전 자율 병합(autonomous merge) | 사람 개입 시간 최소화 | CI green이 곧 안전을 보장하지 못하는 저장소에서 치명적 회귀 위험 | **비권장(기각)** |

### Level 2: 3-way 실패 분류기 상세

실패·취소 이벤트를 다음 세 갈래로 자동 분류한다.

1. **인프라/큐 지연 (`0 steps`, `The job was not acquired by Runner`, 용량 제약)**
   - 조용히 로그에만 기록하고, 인간이나 에이전트를 절대 깨우지 않는다.
2. **Flaky / 단일 OS 불일치**
   - 에스컬레이션하기 전 **1회 자동 재실행(rerun)**을 수행한다.
3. **실제 코드 회귀 (반복 실패 또는 동일 테스트 실패)**
   - 실패 로그 상위 약 30줄만 추출한다.
   - 격리된 브랜치/워크트리에서 최소 패치를 작성해 **Draft PR**을 연다.
   - 독립 `codex_debate` 리뷰를 첨부하여 인간이 트리아지 대신 **10초 병합 결정**만 내릴 수 있게 한다.

### 결론

GitHub 알림 메일은 **아카이브/저널** 용도로 격하하고, 실제 운영 액션은 **실패 분류 → 검증된 Draft PR → 빠른 인간 승인(sign-off)** 흐름으로 구동한다.

## Evidence Register

- Source: [Test workflow](../../.github/workflows/test.yml)
  - Use: `macos-latest`·`windows-latest` 매트릭스 및 job/step별 `timeout-minutes` 상한 확인
  - Confidence: high
- Source: [CI 자동 복구 워크플로우](../../docs/ci-auto-fix-workflow.ko.md)
  - Use: 현재 Stage 1~4 운영 절차(Gmail `GitHub/CI` 필터, 러너 미할당 제외 기준, `codex_debate` 리뷰, 사용자 승인 게이트) 확인
  - Confidence: high
- Source: [PathGuard](../../src/guard.ts), [BashPolicy](../../src/bashPolicy.ts), [Checkpoint](../../src/extensions/checkpoint.ts)
  - Use: CI green만으로 보안·무결성 안전이 보장되지 않는 핵심 경계 근거
  - Confidence: high

## Assumption Register

- Assumption: 러너 미할당 및 단일 OS 일시 실패는 코드 회귀가 아닌 환경 요인이 대부분이다.
  - Impact if wrong: 일시적 회귀를 놓치거나 에스컬레이션이 1회 재실행만큼 지연될 수 있다.

## Rejected Alternatives

- Alternative: Level 3 — `main` 브랜치에 대한 완전 자율 병합
  - Reason rejected: `PathGuard`(`src/guard.ts`), `bashPolicy`(`src/bashPolicy.ts`), `checkpoint.ts`(`src/extensions/checkpoint.ts`) 무결성처럼 **CI green ≠ safety**인 저장소에서는 테스트를 통과하더라도 보안·데이터 안전 가드레일이 약화될 수 있어 안전하지 않다.

## Unresolved Conflicts

- None recorded

## Next Checks

- [Test workflow](../../.github/workflows/test.yml)와 [CI 자동 복구 워크플로우](../../docs/ci-auto-fix-workflow.ko.md)의 운영 로그가 충분히 쌓이면 Level 2(3-way 분류기 + 격리 Draft PR) 전환 시점을 재검토한다.
