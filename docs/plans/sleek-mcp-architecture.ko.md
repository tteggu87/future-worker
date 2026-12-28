---
status: Completed
source_of_truth: No
last_updated: 2026-12-28
superseded_by: N/A
---

# Future Worker 최종 아키텍처 리팩터링 상세 구현 계획

## 1. 배경 및 목표

커밋 `65495dd`에서 읽기 전용 컴패니언 추가, 중요 파일 우선순위 랭킹, 구조화 검색 텍스트 요약을 적용해 즉각적인 UX 마찰을 줄였다. 하지만 구조적으로는 세 가지 한계가 남아 있다.

1. **도구 표면 중복과 잔여 승인 마찰**: 기존 통합 도구(`checkpoint`, `visual_qa`, `workspace_job`)를 유지한 채 개별 읽기 컴패니언을 덧붙이면 진입점이 이중화되고 도구 수가 다시 증가한다. 또한 Visual QA 프리셋 조회나 작업 목록·상태 조회는 여전히 쓰기/실행 성격 도구에 묶여 있다.
2. **파일명 하드코딩과 다양성 부재**: `src/analysis/index.ts`에 11개 매니페스트 파일명이 하드코딩되어 `src/analysis/classify.ts`와 지식이 분리되어 있고, 중첩 문서나 특정 하위 디렉터리가 상위 10개를 독점하는 상황을 구조적으로 막지 못한다.
3. **검색 결과 중복 출력과 암묵적 상태 계약**: 구조화 검색 시 원시 텍스트 매칭 전체 뒤에 1.8 KiB 요약을 덧붙여 같은 파일·라인이 중복 출력되고, 폴백 여부도 `analysis.cache.key` 문자열 추측에 의존하고 있다.

본 계획은 **권한 축 우선 분리(CQRS) + 단일 읽기 전용 상태 허브 + 분류기 일원화·다양성 상한 + 의도별 단일 뷰 검색**으로 구조를 근본적으로 정리하는 것을 목표로 한다.

---

## 2. Stage 1 — 단일 읽기 전용 상태 조회 허브 (`status`) 도입

### 2.1 신규 도구: `src/tools/status.ts`
- 도구명: `status` (제목: `Workspace Status`)
- 어노테이션: `READ_ONLY_ANNOTATIONS` (`readOnlyHint: true`, `openWorldHint: false`, `destructiveHint: false`)
- 입력 스키마 (Codex 리뷰 반영):
  - `kind`: 등록 시점에 활성화된 백엔드에 따라 **동적 enum**으로 구성한다.
    - `checkpointStore` 활성 시: `"checkpoints"` 포함
    - `visualQa` 활성 시: `"visual_qa_latest"`, `"visual_qa_presets"`, `"jobs"`, `"job"` 포함
    - `vmJobs` 또는 `codexTasks` 활성 시: `"jobs"`, `"job"` 포함
    - 활성화된 백엔드가 하나도 없으면 `status` 도구를 등록하지 않는다.
  - `workspace_id`: 체크포인트 전용 환경에서는 기존과 동일하게 `gemini && workspaces.requiresWorkspaceId()`일 때만 필수로 두고, 혼합 환경에서는 스키마상 optional로 받되 런타임에서 `kind !== "checkpoints"`일 때 필수 검증(`WorkspaceError`)을 수행한다(기존 단일 워크스페이스 체크포인트 호환성 보존).
  - `limit`: `checkpoints` (1..30) 또는 `jobs` (1..20)용 선택 인자
  - `suite`: `visual_qa_latest`용 선택 스위트 필터
  - `job_id`: `job`용 필수 작업 ID
  - `status`: `jobs`용 선택 상태 필터 (`geminiJobStatusSchema`)
  - `wait_ms`: `job`용 선택 대기 시간 (기존 `workspace_job`과 동일한 **2단계 상한**: 공통 스키마 최댓값 + 실제 백엔드별 `waitLimit` 재제한, `waitSignal(requestSignal, signal)` 전달)
- Cross-kind 유효성 검증:
  - 각 `kind`에 허용되지 않은 파라미터가 전달되면 명확한 `WorkspaceError` 반환.
  - `kind === "job"`일 때 `job_id` 누락 시 `WorkspaceError`.
- 권한 및 가용성 일관성:
  - `checkpoints`: 기존 `checkpoint`의 `workspaceFor()`(writable root 및 `store.appliesTo()` 검사)와 `restrictPaths: gemini` 옵션을 그대로 공유.
  - `visual_qa_latest` / `visual_qa_presets`: 기존 `visualQa`의 `latest`/`listPresets` 핸들러를 그대로 공유.
  - `jobs` / `job`: 기존 `workspace_job`의 `action='list'` / `action='get'` 핸들러(`visualQa.allows(workspace)`, `tasksAllowed()`, VM 전용 환경의 `listing_supported: false` / `unlisted_job_types` 응답 계약 포함)를 100% 그대로 공유.

### 2.2 기존 도구 정리 및 호환성 정책
- `src/tools/checkpoint.ts`, `src/tools/visualQa.ts`, `src/tools/geminiJobs.ts`:
  - 커밋 `65495dd`에서 임시 추가했던 개별 컴패니언 `checkpoint_list`와 `get_latest_visual_qa`는 `status` 허브로 흡수·대체한다(도구 수 순감).
  - 기존 통합 도구 `checkpoint`, `visual_qa`, `workspace_job`의 기존 액션은 하위 호환을 위해 유지하되, 각 읽기 핸들러를 공유 헬퍼로 추출해 `status`와 100% 동일한 구현을 사용하게 한다.
- `src/mcp.ts`:
  - `status` 도구는 `checkpointStore`, `visualQaRunner`, `vmJobs`, `codexTasks` 중 하나라도 활성화된 경우 등록한다.
  - 서버 `instructions`를 업데이트해 모든 읽기 전용 상태 조회(체크포인트 목록, 최신 Visual QA, 프리셋 목록, 작업 조회)는 `status`를 우선 사용하고, 실제 변경·실행·취소만 `checkpoint`, `visual_qa`, `workspace_job`을 쓰도록 안내한다.

---

## 3. Stage 2 — 분류기 일원화 (`classify.ts`) + 중요 파일 다양성 상한 (`rank.ts`)

### 3.1 `src/analysis/classify.ts`
- `isManifestFile(filePath: string): boolean` 함수 추가:
  - 기존 `CONFIG_NAMES`와 `detectProjectTypes()`의 매니페스트 지식을 한곳에 통합.
  - 포함 대상: `package.json`, `pyproject.toml`, `requirements.txt`, `Cargo.toml`, `go.mod`, `pom.xml`, `build.gradle`, `build.gradle.kts`, `Package.swift`, `Gemfile`, `composer.json`, `Makefile`, `CMakeLists.txt`, `deno.json`, `deno.jsonc`, `flake.nix`, 그리고 `.csproj`/`.sln` 확장자.
- `classifyFileRole()`에서도 `isManifestFile(filePath)`가 `true`이면 `"config"` 역할로 분류되도록 일관화.

### 3.2 `src/analysis/rank.ts` 및 `src/analysis/index.ts`
- `src/analysis/index.ts`에 임시 작성했던 `PROJECT_MANIFEST_NAMES` 및 `rankImportantFiles()`를 제거하고 `src/analysis/rank.ts`로 이전.
- `rankImportantFiles(files, scope, relationships?)`:
  - 후보군 유지: `file.role === "config" || /(^|\/)(README|AGENTS)\.md$/i.test(file.path)` (진입점 섹션과 중복 방지).
  - 스코프 상대 깊이 계산(`areasFor`와 동일 규칙).
  - 우선순위 티어:
    - Tier 0: 스코프 루트 `AGENTS.md`
    - Tier 1: 스코프 루트 매니페스트(`isManifestFile`) 또는 스코프 루트 `README.md`
    - Tier 2: 스코프 루트 기타 설정 파일(`depth === 0 && role === "config"`)
    - Tier 3: 중첩 매니페스트(`depth > 0 && isManifestFile`)
    - Tier 4: 기타 설정 파일
    - Tier 5: 중첩 문서(`README.md`, `AGENTS.md`)
  - 동점 정렬 기준: 스코프 상대 깊이 오름차순 → 상세 모드에서 `relationships`가 있으면 `inDegreeByPath` 내림차순 → 경로 사전순.
  - **다양성 상한(Diversity Cap) 적용 (Codex 리뷰 반영)**: 상위 10개 슬롯을 채울 때,
    - 중첩 문서(`depth > 0 && /(^|\/)(README|AGENTS)\.md$/i.test(file.path)`)는 `role`과 무관하게 최대 2개까지만 우선 배치 (`config/README.md` 등도 일관 처리)
    - 동일한 중첩 **부모 디렉터리**(`depth > 0`, `path.posix.dirname(relative)`)당 최대 2개까지만 우선 배치 (모노레포 `packages/a`, `packages/b`, `packages/c`가 각각 독립 버킷으로 취급되어 서로 밀리지 않도록 개선)
    - **Overflow 보충 규칙**: 1차 패스에서 다양성 상한을 만족하는 후보로 최대 10개를 선택하고, 선택된 수가 10개 미만이면 overflow에서 기존 정렬 순서대로 부족한 슬롯을 보충한 뒤, 남은 모든 후보를 원래 상대 순서대로 10번 이후에 보존한다(전체 `importantFiles` 집합 손실 없음).

---

## 4. Stage 3 — 명시적 구조화 검색 상태 (`status`) + 의도별 단일 뷰 렌더링

### 4.1 `src/analysis/types.ts`
- `export type StructuredSearchStatus = "ok" | "partial" | "lexical_fallback" | "disabled" | "error";` 추가.
- `StructuredSearchResult` 인터페이스에 `status: StructuredSearchStatus;` 추가.

### 4.2 `src/analysis/index.ts` 및 `src/searchOps.ts`
- `searchWorkspaceStructured` 반환 시 `status: truncated ? "partial" : "ok"` (정규식 스킵 시 `"lexical_fallback"`) 명시.
- `searchWorkspace`에서 분석 비활성화 시 `"disabled"`, guarded ripgrep regex 시 `"lexical_fallback"`, 예외 catch 시 `"error"` 명시.

### 4.3 `src/tools/workspace.ts`
- 일반 텍스트 검색(`!result.analysis`): 기존 `result.text`를 100% 바이트 단위로 그대로 유지.
- 구조화 검색(`result.analysis` 존재 시, Codex 리뷰 반영 — 보수적 단일 뷰 전환):
  - **단일 뷰 전환 조건**: `analysis.status === "ok"`이고 `analysis.matches.length > 0`이며, 필터 불일치 위험이 없을 때(`!args.glob && !parseBool(args.include_hidden, false) && !parseBool(args.include_ignored, false)`)에만 원시 텍스트 매칭 대신 **그룹화된 단일 뷰**를 메인 텍스트로 렌더링한다.
    - 형식:
      - 헤더: `Analysis — <intent>`
      - 요약: `Returned — <그룹별 개수>`
      - 각 비어있지 않은 그룹별 섹션(`Definitions`, `References`, `Tests`, `Configuration`, `Documentation`, `Other`)에 대표 매칭(`path:line: <trimmed text>`, 추론 매칭은 `(inferred)` 표기)을 바이트 예산(예: 6 KiB) 내에서 출력.
      - 중복 제거된 경고(`Warning — ...`) 및 기존 `read` 사용 힌트 포함.
  - **`partial` 상태, 필터 지정(`glob`/`include_hidden`/`include_ignored`), 매칭 0건, 또는 `lexical_fallback` / `disabled` / `error`인 경우**:
    - 원시 lexical 매칭 손실을 막기 위해 기존 `result.text`를 유지하고, 하단에 한 줄 상태(`Analysis — ...`) + (유효 매칭이 있는 경우) 간결한 구조화 요약 + 중복 제거된 경고를 덧붙인다.

---

## 5. Stage 4 — 검증 및 테스트 계획

1. `test/dev-tools.test.mjs`:
   - `status` 도구의 `READ_ONLY_ANNOTATIONS` 확인 및 `kind: "checkpoints"` 동작·cross-kind 검증 테스트.
   - `importantFiles` 다양성 상한 테스트(문서 10개 + 다중 패키지 모노레포 + `.csproj`/`deno.json` 등 신규 매니페스트 + 하위 스코프).
   - 일반 텍스트 검색 비변경 확인, 구조화 검색(`symbol`/`impact`) 단일 뷰 렌더링(중복 없음, `status: "ok"`) 확인, 폴백/비활성화 시 명시적 `status` 및 경고 출력 확인.
2. `test/visual-qa-full.test.mjs`:
   - `status` 도구의 `kind: "visual_qa_presets"`, `kind: "visual_qa_latest"`, `kind: "jobs"`, `kind: "job"` 동작 및 cross-kind 오류 검증.
3. `test/optin-extensions.test.mjs`:
   - 등록 도구 목록에 `status` 포함 및 제거된 임시 컴패니언(`get_latest_visual_qa`, `checkpoint_list`) 부재 확인.
4. 전체 검증: `npm test` (빌드 + 전체 테스트 스위트 100% 통과).

---

## 6. 완료 기록

- 커밋 `041a261`의 리팩터링 구현에 대해 호스트 환경(macOS arm64, Node.js v24)에서 `npm test` 61/61 전량 통과를 확인했고, 2026-12-28 후속 보안·모듈화 작업까지 포함해 63/63 통과를 확인했습니다. 상세 검증 이력은 [Impact Summary](../IMPACT_SUMMARY.md)를 참조하세요.
