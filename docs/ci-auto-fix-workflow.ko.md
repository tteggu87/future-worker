---
status: Active
source_of_truth: No
last_updated: 2026-12-29
superseded_by: N/A
---

# Future Worker CI 자동 복구 워크플로우 (4단계)

GitHub Actions `Test` 워크플로우(`.github/workflows/test.yml`, `macos-latest`·`windows-latest` 매트릭스)의 실패·타임아웃을 노이즈 없이 감지하고, **로그 기반 진단 → 격리된 최소 수정 → 독립 리뷰 및 사용자 승인** 순서로 안전하게 처리하기 위한 운영 절차입니다.

---

## 한눈에 보기

| 단계 | 이름 | 핵심 원칙 | 완료 조건 |
| :--- | :--- | :--- | :--- |
| **Stage 1** | Detection & Cleanup (감지·정리) | 연속 `main` 실패만 알림 | Run ID·커밋 SHA·실패 OS 확보 |
| **Stage 2** | Log-first Diagnosis (로그 우선 진단) | 코드 수정 전 raw 로그 확인 | 실패/취소 step·테스트·원인 분류 확정 |
| **Stage 3** | Isolated Safe Fix (격리된 안전 수정) | 최소 패치, 보안 가드·테스트 약화 금지 | 로컬 `npm test` 통과 및 `git diff` 확인 |
| **Stage 4** | Review & Approval (리뷰·승인·정리) | 독립 리뷰 + 사용자 승인 전 `main` 반영 금지 | 한국어 보고, 승인 후 병합/푸시, 메일 정리 |

---

## Stage 1. Detection & Cleanup (감지 및 메일 정리)

### 1.1 Gmail 자동 필터
- GitHub Actions CI 알림 메일은 `GitHub/CI` 라벨로 자동 분류합니다.
- 기본 받은편지함 노이즈를 줄이기 위해 자동 라벨링과 함께 건너뛰기(보관 처리) 규칙을 적용합니다.

### 1.2 알림 기준 (연속 `main` 실패만)
- 단일 일시 실패나 PR/작업 브랜치 실패는 즉시 에스컬레이션하지 않습니다.
- 주기 점검(담당 에이전트/스케줄러)에서 **`main` 브랜치의 서로 다른 워크플로우 실행이 연속 2회 이상 실패·타임아웃**한 경우에만 Stage 2로 진입합니다.
  - **집계 단위**: 개별 OS 매트릭스 leg이나 동일 SHA의 재실행(rerun) 중복 알림이 아니라 **`main`의 `workflow run` 단위**로 셉니다.
  - **초기화(reset)**: 이후 `main` 실행에서 `macos-latest`·`windows-latest`가 모두 성공(`success`)하면 연속 카운트를 초기화합니다.
  - **취소 처리**: 새 커밋으로 인한 superseded 취소는 실패 카운트에서 제외하고, 타임아웃으로 인한 취소(`timed_out`)는 실패로 취급합니다.
  - **러너 미할당 제외**: step 0개 실행 + `The job was not acquired by Runner` 등 러너 미할당/용량 부족 어노테이션은 코드 회귀가 아닌 인프라 지연으로 분류하며, 코드 수정이나 연속 실패 트리거에서 제외합니다.
- 진입 시 기록할 항목:
  - GitHub Actions `run_id`, `run_attempt`, `job_id` 및 URL
  - 대상 커밋 SHA (예: 최근 점검 대상 `99afe9e`, `92fcd5f`, `4f00937`)
  - 실패/취소된 매트릭스 OS (`macos-latest`, `windows-latest`)
  - 결론(`failure`, `cancelled`, `timed_out`) 및 소요 시간

---

## Stage 2. Log-first Diagnosis (로그 우선 진단)

**코드를 먼저 추정하거나 수정하지 않습니다.** 반드시 GitHub Actions의 raw 실패/취소 로그를 먼저 조회해 정확한 step과 테스트를 특정합니다.

### 2.1 raw 로그 조회 예시
```bash
# 최근 main 워크플로우 실행 목록 확인
gh run list --workflow test.yml --branch main --limit 10

# 특정 실행의 job/step 상태 요약
gh run view <run-id>

# 실패한 step의 raw 로그 조회
gh run view <run-id> --log-failed

# 취소/타임아웃으로 failed 로그가 비어 있으면 전체 로그에서 마지막 출력 확인
gh run view <run-id> --log
```

### 2.2 Step별 타임아웃 기준 (`.github/workflows/test.yml`)
CI 실행 자체가 행(hang) 상태로 15분 이상 지연되지 않도록 다음 상한을 둡니다(GitHub Actions 러너 큐 대기 시간 제외).
- job 전체 (`test`): `12분` (checkout/setup-node 여유 2분 포함)
- `Install dependencies` (`npm ci`): `3분`
- `Run build and tests` (`npm test`): `5분`
- macOS / Windows launcher 스모크 테스트: 각 `2분` (`fail-fast: false`로 다른 OS leg 결과는 끝까지 확보)

> **근거 부족(insufficient evidence) 처리**: 취소/타임아웃된 job은 마지막 출력이 로그에 남지 않을 수 있습니다. 이 경우 `run_attempt`·`job_id`·step 타임스탬프·Actions UI 상태를 함께 기록하고, 원인이 확정되지 않은 상태에서 코드를 추정 수정하지 않습니다. 공유 보고서나 리뷰 입력에는 자격증명·시크릿·미검토 raw 로그 전체를 넣지 않습니다.

### 2.3 원인 분류
로그 확인 후 원인을 아래 네 가지 중 하나로 분류합니다.
1. **코드 회귀 / 교차 플랫폼 패리티 결함**: 예) UTC `Z` `git log` 파싱 오류, Windows `apply_patch`/체크포인트 메타데이터 차이(`99afe9e`, `92fcd5f` 참고).
2. **행(hang) / 타임아웃**: 특정 테스트나 런처 step에서 종료되지 않음(미종료 핸들, 표준 입력 대기, 자식 프로세스 잔류 등).
3. **인프라 / 일시 장애**: npm 레지스트리 일시 오류, 러너 할당 문제 등(코드 변경 없이 1회 재실행 검토). 특히 step 0개 실행 + `The job was not acquired by Runner` 등 러너 미할당/용량 부족 어노테이션은 코드 회귀가 아닌 인프라 지연으로 분류하며, 코드 수정이나 연속 실패 트리거에서 제외합니다.
4. **로컬 작업 충돌 / 미커밋 상태**: 현재 워크스페이스의 미커밋 변경과 혼동하지 않도록 커밋 SHA 기준으로 대조.

---

## Stage 3. Isolated Safe Fix (격리된 안전 수정)

### 3.1 격리 원칙
- `main`에 직접 푸시하거나 파괴적 Git 명령(`git reset --hard`, `git push --force` 등)을 사용하지 않습니다.
- 로컬 체크아웃에 무관한 미커밋 변경이 있다면 별도 브랜치나 깨끗한 `git worktree`에서 실패 SHA를 재현·수정합니다.
- 보호 체크포인트는 파일 변경 롤백에 유용하지만 빌드 산출물이나 셸 명령의 부작용까지 모두 되돌리지는 않으므로, 항상 `git status`/`git diff`로 작업 트리를 대조합니다.

### 3.2 절대 금지 사항 (보안·품질 가드레일)
- **`PathGuard` (`src/guard.ts`) 약화 금지**: 차단 경로 필터, symlink/경계 검사, fail-closed 동작을 느슨하게 만들지 않습니다.
- **Bash 정책·실행 계층 약화 금지**: 명령 허용/차단 정책(`src/bashPolicy.ts`)과 실행·잡 타임아웃/버퍼 상한(`src/bashOps.ts`, `src/bashJobs.ts`, `src/bashStreamBuffer.ts`)을 우회하거나 완화하지 않습니다.
- **체크포인트 보호 (`src/extensions/checkpoint.ts`) 약화 금지**: 복구 미리보기 검증, Windows `bytes_and_mode` 복원·게시 모드 구분, 롤백 안전장치를 제거하지 않습니다.
- **테스트 무력화 금지**: 실패 테스트에 `.skip` 추가, 삭제, 단언(assert) 완화, 무조건 통과시키는 try/catch 마스킹 금지.

### 3.3 최소 패치 및 로컬 검증
1. Stage 2에서 특정된 원인만 해결하는 최소한의 수정(`apply_patch`)을 적용합니다.
2. 관련 단위 테스트를 먼저 실행하고(`node --test test/<file>.test.mjs`), 이어서 `npm test`로 전체 빌드와 테스트를 확인합니다.
3. YAML 워크플로우 수정 시 구문 검증을 수행합니다.
4. `git status`와 `git diff`로 의도치 않은 변경이나 민감 정보 포함 여부를 확인합니다.
5. 실행 환경 제약으로 확인하지 못한 플랫폼(예: macOS 호스트에서 Windows 매트릭스 실행)은 보고서에 명확히 기재합니다.

---

## Stage 4. Review & Approval (독립 리뷰, 사용자 승인 및 정리)

### 4.1 독립 리뷰 (`codex_debate`)
- 수정된 코드·워크플로우·문서를 `codex_debate`로 독립 리뷰합니다(최대 2라운드).
- `Critical`/`High` 등급 지적 사항은 수정하거나, 수정하지 않는 경우 명확한 근거를 남깁니다.
- `codex_debate`를 사용할 수 없거나 스냅샷 누락(예: `.github/` 같은 dot-path 제외)으로 범위가 불완전하면 **검토 범위 한계를 명시**하고 사용자에게 추가 확인을 요청합니다.

### 4.2 한국어 요약 보고 템플릿
사용자에게 아래 항목을 간결하고 사실 기반으로 보고합니다.
1. **근본 원인**: `run_id`, 커밋 SHA, OS, 실패/타임아웃 step 및 핵심 로그 근거
2. **변경 내용**: 수정/생성 파일 목록과 핵심 diff 요약 (로컬 유지 여부 명시)
3. **검증 결과**: 실행 플랫폼, 통과/실패 결과, 미실행 검증 항목
4. **리뷰 및 리스크**: `codex_debate` 주요 지적 사항(반영 여부·스냅샷 범위 한계 포함)과 사용자 결정이 필요한 항목

### 4.3 병합·푸시 승인 및 메일 정리
- **사용자 승인 전까지 원격 `main`에 병합하거나 푸시하지 않습니다.** 승인 대상은 리뷰 완료된 정확한 SHA/diff에 묶습니다.
- 승인 및 푸시 후 GitHub Actions `Test` 워크플로우가 `main`의 해당 SHA에서 `macos-latest`·`windows-latest` 모두 녹색(`success`)을 확인하면, `GitHub/CI` 라벨에서 해당 `run_id`의 해결된 알림 메일만 정리(읽음 처리/보관/삭제 정책 준수)합니다.
