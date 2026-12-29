---
status: Completed
source_of_truth: No
last_updated: 2026-12-29
superseded_by: N/A
---

# Future Worker 안정화·구조 정리·진입 UX 상세 구현 계획 (항목 2·3·4)

## 1. 배경, 현재 상태 및 최적 실행 순서

커밋 `fceef9b` ~ `0728d1a`를 통해 핵심 기능, **Phase 0 (macOS UTC·Windows CI 적색 복구 + Codex 리뷰 하드닝)**, **Phase 1 Step 1.1 (`test/drive-publisher.test.mjs`)**, **Phase 1 Step 1.2 (`test/debate-runner.test.mjs`)**까지 `origin/main`에 반영되었고, 최신 CI Run #52522722896(`0728d1a`)에서 `macos-latest`(44s)·`windows-latest`(1m 21s) 모두 녹색 통과했다. 운영 런타임(`FutureWorker-Aside/runtime`)은 Phase 0 최종 하드닝 커밋 `92fcd5f`로 정상 가동 중이다.

남은 작업은 중복 편집·문서 게이트 반복·CI 대기열 병목을 최소화하기 위해 **Phase 3(레거시 정리)을 Phase 2(대형 모듈 분할)보다 먼저 실행**하는 4개 마일스톤으로 재정렬한다.

| 마일스톤 | 포함 범위 | 핵심 목표 | 푸시·CI 횟수 |
| :---: | --- | --- | :---: |
| **Milestone 1** | CI 타임아웃 분리 커밋 + **Phase 1 Step 1.3 마무리** + **Step 1.4** | 워킹 트리 정리 및 대형 옵트인 확장 5개 모듈 실패·복구 테스트 안전망 완결 | 1회 |
| **Milestone 2** | **Phase 3** (`src/compat.ts` + `geminiProfile` 등 37건 제거) + **Phase 4** (`bin/setup.mjs` UX) | 보안 불변식 명시화, 데드 코드 제거로 모듈 슬림화, 진입 권한 UX 사고 차단 | 1회 |
| **Milestone 3** | **Phase 2** (700줄 초과 모듈 7개 단방향 DAG 분할, 배치 A·B) | 이미 슬림해진 코드 기준으로 파사드 100% 유지·순수 구조 분할(모듈당 1커밋) | 1~2회 |
| **Milestone 4** | 문서 마감 (`status: Completed`) + 운영 `FutureWorker-Aside` 1회 반영 | Repo Docs 풀 게이트 0 errors/0 warnings, CI 녹색, `bin/src/dist/skills` 백업·동기화·무중단 재기동 | 1회 |

> **비범위 (Non-goal):** `docs/ROADMAP.md`의 `bashRuntimeStatus`와 Windows native-only Bash 판정 정렬, 세분화된 `intelligence/` 매니페스트 확장은 별도 설계 결정으로 본 계획 범위에서 제외한다.
>
> **완료 요약 (2026-12-29):** Milestone 1–4 전체 완료. Phase 1 테스트 안전망 완결(`7021cfd`·`0374897`·`2296321`), Phase 3 `src/compat.ts` 일원화 및 `geminiProfile`/데드 필드 제거(`2d6d968`·`f569dd5`), Phase 4 `bin/setup.mjs` 최소→최대 권한 UX 개편(`9b0aac5`), Phase 2 700줄 초과 모듈 7개 단방향 DAG 분할(`bb20c7a`·`658a0c9`·`fe04e0f`·`ce25b53`·`3134c44`·`2614d61`·`ccc1858`), `TZ=UTC npm test` 99/99 통과, Repo Docs 풀 게이트(0 errors, 0 warnings) 통과 및 `FutureWorker-Aside/runtime` 반영 완료.

---

## 2. 기준선 스냅샷 (세션 인계 시점 확인)

### 2.1 완료·커밋된 기준선 (`HEAD = 0728d1a`)
- **Phase 0 (완료, `99afe9e` + `92fcd5f`)**: UTC `Z` `GIT_LOG_DATE` 통합(`src/gitReview.ts`), Windows `apply_patch`/체크포인트 `bytes_and_mode` 정합화(`geminiPatch.ts`, `checkpoint.ts`), Windows `readGitLogStructured`(plumbing 기반 unborn/non-git 판별) 및 fail-closed `PathGuard` `readGitReviewDiff`·오류 전파(`src/gitOps.ts`, `src/tools/{git,workspace}.ts`), `test/bash-policy.test.mjs` Windows `LocalAppData` 보정.
- **Phase 1 Step 1.1 (완료, `4f00937`)**: `test/drive-publisher.test.mjs` (4/4 통과, 프로덕션 무수정 `VisualPublisherOptions.connect` 인메모리 `FakeVisualDrive`).
- **Phase 1 Step 1.2 (완료, `0728d1a`)**: `test/debate-runner.test.mjs` (5/5 통과, 프로덕션 무수정 `0700` `fake-codex.sh` + 교차 플랫폼 경계·TOCTOU 검증).

### 2.2 로컬 워킹 트리 미커밋 파일 (세션 시작 시 즉시 확인)
- **트랙 A (CI 가드 & 운영 문서)**: `.github/workflows/test.yml` (잡 12분, 스텝 3/5/2분 타임아웃), `docs/ci-auto-fix-workflow.ko.md`
- **트랙 B (Phase 1 Step 1.3, 99% 완료)**: `test/codex-tasks-and-git-publish.test.mjs` (81/82 통과, 492번 줄 `waitFor` 1줄 보정 필요), `docs/plans/hardening-cleanup-ux-plan.ko.md`, `docs/plans/README.md`, `docs/IMPACT_SUMMARY.md`, `wiki/_meta/log.md`
- **절대 커밋 금지**: `state/` (`state/repo-docs-changed.txt`, `state/repo_docs_finalize.json`, `state/repo_docs_index.sqlite`) — 항상 선택적 `git add <파일...>`만 사용한다.

---

## 3. Milestone 1 — CI 가드 분리 + Phase 1 완결 (테스트 안전망 완성)

### Step 1.0 · CI 타임아웃 및 자동 복구 문서 분리 커밋
1. `.github/workflows/test.yml`과 `docs/ci-auto-fix-workflow.ko.md`의 diff를 확인한다.
2. 다른 변경과 섞지 않고 두 파일만 선택 스테이징해 커밋한다(`ci: add job/step timeouts to test workflow and document CI auto-fix workflow`).

### Step 1.3 (마무리) · `test/codex-tasks-and-git-publish.test.mjs` (1줄 보정 + 검증 + 커밋)
- **문제 원인**: `test/codex-tasks-and-git-publish.test.mjs:492`에서 `retryHostRecovery`가 `status: "succeeded"`를 저장한 직후 비동기로 실행하는 `recoverScratch()` 완료 전에 `fs.existsSync(scratchDir)`를 동기 검사해 1건 실패.
- **수정 방법**: 492번 줄을 `await waitFor(() => !fs.existsSync(scratchDir) && queue2.activity().running === 0, 3_000)` 단언으로 변경한다.
- **검증**: `node --test test/codex-tasks-and-git-publish.test.mjs` (4/4) 및 `npm test` (**82/82 통과**) 확인 후 `test/codex-tasks-and-git-publish.test.mjs` + 문서 4종(`docs/IMPACT_SUMMARY.md`, `docs/plans/README.md`, `docs/plans/hardening-cleanup-ux-plan.ko.md`, `wiki/_meta/log.md`) 커밋.

### Step 1.4 · `test/builtin-web-adapter.test.mjs` (`src/visualQa/builtinWebAdapter.ts`, 401줄)
- **구조 결정 (Sleek 테스트 경계)**:
  - 현재 `listen`(42줄), `validStaticPath`(66줄), `openStaticFile`(70줄), `serveStatic`(93줄), `forwardingHeaders`(129줄), `restrictedProxy`(138줄), `waitUntilReady`(186줄), `startTarget`(217줄)은 모두 비공개 함수다.
  - `_internal` 객체 노출 대신 Playwright 의존성이 전혀 없는 순수 HTTP/프록시/정적 서빙/기동 대기 계층을 **`src/visualQa/builtinWebServer.ts`로 분리**하고 `builtinWebAdapter.ts`가 이를 import하도록 하면 공개 표면 오염 없이 직접 단위 테스트가 가능하며 `builtinWebAdapter.ts`도 ~160줄로 슬림해진다. (만약 파일 추가를 피해야 한다면 최소 범위로 `listen`, `validStaticPath`, `serveStatic`, `restrictedProxy`, `waitUntilReady`만 named export한다.)
- **필수 시나리오 (Playwright 없이 100% 결정적 실행)**:
  1. **정적 파일 격리 (`validStaticPath` / `serveStatic`)**:
     - 정상 `GET`/`HEAD` 파일 서빙(`Cache-Control: no-store`, `X-Content-Type-Options: nosniff`), 비-GET/HEAD `405`, `sec-fetch-mode: navigate` SPA 폴백 확인.
     - `..` 경로 탈출, dotfile(`.env`/`.git`), 백슬래시/콜론/NUL, 디렉터리 외부 심볼릭 링크, `assertStaticPath` 예외 대상이 `404`로 차단되는지 검증(POSIX에서 하드링크 `nlink > 1` 거부도 포함).
  2. **루프백 제한 프록시 (`restrictedProxy` / `forwardingHeaders`)**:
     - 허용된 `http://127.0.0.1:<port>` 요청만 프록시 통과, hop-by-hop 헤더(`proxy-authorization`, `connection` 지정 헤더 등) 제거 확인.
     - 타 호스트/포트(`http://127.0.0.1:<other>`, `http://example.com`), 자격증명 포함 URL(`http://user:pass@127.0.0.1:<port>`), 잘못된 URL, `CONNECT` 타 대상, WebSocket `upgrade` 요청 차단(`403`/소켓 종료) 검증.
     - `AbortSignal` 중단 후 즉시 `403` 차단 및 리스너 정리 확인.
  3. **기동 대기 실패 복구 (`waitUntilReady`)**:
     - 원격 오리진 탈출 `readyPath`(예: `http://evil.example/`) 즉시 `WorkspaceError` 거부.
     - 대상 `child` 조기 종료(`isRunning() === false`) 시 로그를 포함한 즉시 실패.
     - `ownsPort()` 미충족 또는 `2xx/3xx` 미응답 상태에서 짧은 `timeoutSec`(예: 1초 미만 또는 1초) 초과 시 타임아웃 에러 및 잔류 소켓/타이머 없음 확인.
     - `AbortSignal` 중단 시 즉시 중단 확인.
- **Milestone 1 마감**:
  - `npm test` 전체 통과 확인 → `repo_docs.py impact` / `drift` / `gate --gear full --finalize` / `--verify-finalized` 통과 → Step 1.4 커밋 → **`git push origin main`** → `gh run watch`로 `macos-latest` + `windows-latest` CI 녹색 확인.

---

## 4. Milestone 2 — Phase 3 (레거시·호환 정리) + Phase 4 (`bin/setup.mjs` UX)

> **Phase 3을 Phase 2보다 먼저 실행하는 이유**: `geminiProfile`·`workspaceAllowsFullGeminiBash`·`CODEXPRO_*` 참조가 Phase 2 분할 대상 파일(`workspace.ts`, `skillsCatalog.ts`, `geminiJobs.ts`, `bashJobs.ts`, `checkpoint.ts`) 내부에 분포하므로, 먼저 데드 코드를 걷어내야 이중 편집과 문서 재갱신을 방지할 수 있다.

### Step 3.1 · `src/compat.ts` 신설 (`CODEXPRO_*` 12건 단일화, 1커밋)
흩어진 레거시 환경변수·프로토콜 상수 12건(`src/` 7개 파일)을 `src/compat.ts` 한 곳으로 격리한다. 외부 어댑터·VM 게스트·운영자 스크립트 하위 호환은 100% 유지한다.
- **환경변수 조회 헬퍼**:
  - `resolveCompatEnv(primary: string, legacy: string, options?: { trim?: boolean }): string | undefined`
  - 적용처:
    1. `src/guardedRipgrep.ts:187`: `FUTURE_WORKER_RIPGREP` / `CODEXPRO_GEMINI_RIPGREP` (trim + non-empty 우선순위 유지)
    2. `src/profileStore.ts:30`: `FUTURE_WORKER_HOME` / `CODEXPRO_HOME`
    3. `src/validationPresets.ts:144`: `FUTURE_WORKER_VALIDATION_PRESETS_FILE` / `CODEXPRO_VALIDATION_PRESETS_FILE`
- **프로토콜·어댑터 상수 집약**:
  - `VISUAL_QA_COMMAND_ENV` / `buildVisualQaCommandEnv(directory, shots)` (`src/visualQa/commandAdapter.ts:21,24`): `FUTURE_WORKER_VISUAL_OUT_DIR`/`FUTURE_WORKER_VISUAL_SHOTS`와 레거시 `CODEXPRO_VISUAL_OUT_DIR`/`CODEXPRO_VISUAL_SHOTS` dual-emit 유지.
  - `VM_PROTOCOL_MARKERS` (`src/extensions/geminiJobs.ts:31,647,670`): `CODEXPRO_VM_DEADLINE`, `CODEXPRO_SOURCE_CHECK`, `CODEXPRO_VM_CONTROL`, `CODEXPRO_VM_LOG_BYTES` 상수화(외부 게스트 러너 계약 주석 명시).
  - `GIT_AUTH_COMPAT_ENV` (`src/extensions/gitPublishEngine.ts:174,179,262`): `CODEXPRO_GIT_AUTH_HOME` 상수화.
  - `RESERVED_JOB_BRANCH_PREFIXES = ["codexpro/", "future-worker/"] as const` (`src/extensions/geminiCodexTasks.ts:35`).
- **검증**: `npm test` 전체 통과(특히 `test/guarded-ripgrep.test.mjs`, `test/visual-qa-full.test.mjs` 레거시 env 폴백 테스트 통과 확인).

### Step 3.2 · `geminiProfile` 보안 불변식 고정 및 데드 필드 제거 (1커밋)
실측 인벤토리(2026-12-29 기준):
- `src/` 36건 (`src/config.ts`, `src/http.ts`, `src/mcp.ts`, `src/guard.ts`, `src/bashPolicy.ts`, `src/bashEnv.ts`, `src/bashOps.ts`, `src/bashJobs.ts`, `src/gitOps.ts`, `src/searchOps.ts`, `src/validationPresets.ts`, `src/analysis/impact.ts`, `src/extensions/geminiPatch.ts`, `src/extensions/geminiSnapshot.ts`, `src/extensions/skillsCatalog.ts`, `src/tools/bash.ts`, `src/tools/checkpoint.ts`, `src/tools/files.ts`, `src/tools/status.ts`, `src/tools/workspace.ts`)
- `test/` 4개 파일 (`test/visual-qa-full.test.mjs:77`, `test/dev-tools.test.mjs:752`, `test/debate-runner.test.mjs:36`, `test/codex-tasks-and-git-publish.test.mjs:44`)

세부 작업:
1. **보안 불변식 무조건화**:
   - `src/guard.ts`: 단일 링크 파일 검사, 비-Linux 대소문자 무시 글롭, Windows 예약명 차단, 정확한 `allowedRoots` 일치, 다중 루트/`requireWorkspaceId` 요구를 `geminiProfile` 조건 없이 무조건 실행.
   - `src/gitOps.ts` (`gitEnv`, `gitArgs`), `src/searchOps.ts`, `src/bashEnv.ts`, `src/extensions/geminiPatch.ts`, `src/tools/checkpoint.ts`, `src/tools/status.ts`, `src/tools/bash.ts`, `src/analysis/impact.ts`, `src/validationPresets.ts`, `src/extensions/geminiSnapshot.ts`, `src/extensions/skillsCatalog.ts`: `config.geminiProfile` 조건 및 타입 필드 제거.
2. **데드 필드·함수 제거**:
   - `src/config.ts`, `src/http.ts`, `src/mcp.ts`: `geminiProfile`, `geminiMode`, `GeminiMode`, `GEMINI_MODES`, `geminiFileTools`, `GeminiFileTools`, `GEMINI_FILE_TOOLS`, `effectiveGeminiFileTools()`, `geminiSharedRoute` 제거.
   - `src/extensions/geminiPatch.ts:35-38`, `src/tools/files.ts:37`: `effectiveGeminiFileTools()` 호출을 상시 `"batch"` 동작으로 단순화.
3. **`geminiSharedRoute` / `isMacSharedWorkspaceBash` / `geminiBashFullRoots` 정리 결정 (기본 권장안)**:
   - `isMacSharedWorkspaceBash` (`src/bashPolicy.ts:174`, `src/bashPolicy.ts:196`의 구 CodexPro 전용 `npm run smoke` 예외, `src/bashOps.ts:29` 재노출)는 제거한다.
   - `workspaceAllowsFullGeminiBash` (`src/bashPolicy.ts:169`)는 현재 `config.geminiSharedRoute === true`가 어디서도 설정되지 않아 사실상 비활성 상태이며, 운영은 전역 `--bash-full`과 동적 `--bash-policy`로 제어된다.
   - **권장 처리**: `workspaceAllowsFullGeminiBash`에서 `geminiSharedRoute`만 제거해 예기치 않게 권한이 열리게 만들지 말고, `src/mcp.ts:41` (`bashFullRoots`)·`src/config.ts:43` (`geminiBashFullRoots`)·`workspaceAllowsFullGeminiBash`를 모두 점검해 **외부 호출자/테스트가 없는 데드 경로라면 깔끔히 함께 제거**한다. (단, `test/` 또는 `bin/`에서 `bashFullRoots`를 사용하는 케이스가 발견되면 `geminiSharedRoute` 없이 전용 회귀 테스트와 함께 명시적 지원으로 전환한다.)
4. **테스트 픽스처 정리**: 위 `test/` 4개 파일의 `geminiProfile: true` 제거.
5. **검증**: `rg 'geminiProfile|geminiMode|geminiFileTools|geminiSharedRoute|effectiveGeminiFileTools|isMacSharedWorkspaceBash' src test` 결과 **0건**, `npm test` 100% 통과.

### Step 4.1 · `bin/setup.mjs` 권한 선택 UX 정비 (1커밋)
1. **권한 오름차순 메뉴 + 직관적 키워드 (`bin/setup.mjs:5-10, 49-59`)**:
   ```text
   Workspace access (least privilege -> most privilege)
     1 / read   Read, search, and browse (default)
     2 / edit   Read and edit files (apply_patch + checkpoints)
     s / safe   Edit files and run safe allowlisted Bash checks
     f / full   Edit files and run full host Bash as your local account
   Choose 1, 2, s (safe Bash), or f (full Bash) [1]:
   ```
2. **하위 호환 & 근육 기억 오선택 차단 규칙**:
   - 주 메뉴 입력은 `.trim().toLowerCase()`로 정규화:
     - `""`, `"1"`, `"read"` → `{ write: false, bashFull: false }`
     - `"2"`, `"edit"` → `{ write: true, bashFull: false }`
     - `"s"`, `"safe"`, `"4"` → `{ write: true, bashMode: "safe", bashFull: false }` *(레거시 `4`는 안전하게 Safe Bash로 유지)*
     - `"f"`, `"full"` → `{ write: true, bashFull: true }`
   - `"3"` *(레거시 숫자 입력)* → 즉시 Full Bash를 켜지 않고 1회 명시적 확인:
     - 프롬프트: `Option 3 enables FULL host Bash (arbitrary commands as your local account). Type FULL to confirm, 's' for safe Bash, or Enter to re-select: `
     - `"FULL"` (대문자 정확 일치, 기존 `UPDATE` 패턴과 동일) → Full Bash
     - `"s"` / `"safe"` (대소문자 무시) → Safe Bash
     - `""` 또는 그 외 입력 → 선택 취소 안내 후 주 권한 프롬프트 재표시
3. **테스트 및 문서 동기화**:
   - `test/setup.test.mjs`: 기존 프롬프트 매처(`Choose 1, 2, or 3`)와 `3` 즉시 선택 케이스를 갱신하고, `1`/`read`/`2`/`edit`/`s`/`safe`/`f`/`full` 및 레거시 `4`, 레거시 `3`(대문자 `FULL` 확인, 소문자 `full` 거부 후 재선택, `s` 전환, 빈 입력 재선택) 회귀 테스트 추가.
   - `README.md` 및 `README.en.md`: 권한 표를 `1 (read)` → `2 (edit)` → `s (safe)` → `f (full)` 순으로 정돈하고 레거시 `3`/`4` 동작 주석 추가 (`README.ko.md`는 링크 허브 전용으로 표 없음).
- **Milestone 2 마감**:
  - `npm test` 전체 통과 → `docs/CURRENT_STATE.md`, `docs/LAYERS.md`, `docs/repo-map/MODULES.md`, `docs/repo-map/SYMBOL_GRAPH.md`, `docs/IMPACT_SUMMARY.md`, `wiki/_meta/log.md` 갱신 → `repo_docs.py gate --gear full --finalize` & `--verify-finalized` 통과 → **`git push origin main`** → GitHub Actions macOS + Windows CI 녹색 확인.

---

## 5. Milestone 3 — Phase 2 (700줄 초과 대형 모듈 7개 단방향 DAG 분할)

실측 기준(2026-12-29) 700줄 초과 모듈은 총 **7개**다. `bashPolicy <- bashEnv <- bashStreamBuffer/bashOps <- bashJobs` 패턴과 동일하게 **기존 파일의 모든 public export를 100% 재노출(파사드 유지)**하여 외부 호출부 변경을 0으로 묶고, **모듈당 1커밋 + `npm test` 통과** 단위로 진행한다.

### 배치 A — 핵심 허브 (3개 모듈)

| 순서 | 대상 파일 (현재 줄 수) | 분할 구조 (단방향 DAG) | 선행 안전망 |
| :---: | --- | --- | --- |
| **A1** | `src/tools/workspace.ts` (857줄) | `workspaceOpen.ts` (`open_workspace` + `runWorkspaceInspection` + compound bootstrap 헬퍼) + `workspaceSearch.ts` (`search` + `collectMatchedFileDigests` + `structuredSearchText`) ← `workspace.ts` (파사드 + `list_workspaces`/`inspect_workspace`/`tree`/`load_skill`) | `test/dev-tools.test.mjs`, `test/smoke.test.mjs` |
| **A2** | `src/extensions/skillsCatalog.ts` (844줄) | `skillsFrontmatter.ts` (YAML frontmatter 파싱·리소스 스냅샷) + `skillsMatcher.ts` (정규화·Levenshtein 퍼지 매칭) ← `skillsCatalog.ts` (`PublishedSkills`·시그니처 캐시·`loadPublishedSkills`) | `test/skills-pull.test.mjs` |
| **A3** | `src/bashJobs.ts` (745줄) | 파일 추가 없이 `submit()` 내부 300줄을 `prepareBashJobExecution()` + `spawnManagedBashJob()` 프라이빗 메서드로 정리 | `test/bash-jobs.test.mjs` |

### 배치 B — 확장 런타임 (4개 모듈)

| 순서 | 대상 파일 (현재 줄 수) | 분할 구조 (단방향 DAG) | 선행 안전망 |
| :---: | --- | --- | --- |
| **B1** | `src/extensions/geminiDebateRunner.ts` (739줄) | `geminiDebatePrompt.ts` (`preparePrompt`·`excerptLines`·`boundedDiffSection`·`debateInputCoverageSchema`) ← `geminiDebateRunner.ts` (경로 신뢰 검증·서브프로세스 실행기) | **Phase 1 Step 1.2** (`test/debate-runner.test.mjs`) |
| **B2** | `src/extensions/geminiJobQueue.ts` (804줄) | `geminiJobRecovery.ts` (스크래치 복구·호스트 재시도 스케줄러·정리) ← `geminiJobQueue.ts` (큐 코어·`submit`/`wait`/`cancel`) | **Phase 1 Step 1.3** (`test/codex-tasks-and-git-publish.test.mjs`) |
| **B3** | `src/extensions/geminiJobs.ts` (752줄) | `geminiVmProtocol.ts` (Zod 스키마·`parseGeminiExecutionSettings`·리뷰 검증·`BoundedLog`) ← `geminiJobs.ts` (`GeminiJobs` 실행기) | `test/optin-extensions.test.mjs` |
| **B4** | `src/extensions/checkpoint.ts` (707줄) | `checkpointMetadata.ts` (스키마·메타데이터 캡처·해시·디렉터리 fsync) ← `checkpoint.ts` (`CheckpointStore`·`WorkspaceCheckpoints`) | `test/large-search-edit.test.mjs`, `test/dev-tools.test.mjs` |

### 분할 가드레일 (필수 준수)
1. **순수 구조 이동**: 분할 커밋에 기능 변경·동작 변경을 절대 섞지 않는다.
2. **100% Public Export 보존**: 기존 모듈 경로를 import하는 외부 호출부와 테스트 파일은 수정 0건으로 컴파일·통과해야 한다.
3. **단방향 DAG (순환 참조 0건)**: 신규 서브모듈은 상위 파사드를 import할 수 없다 (`tsc` + import 방향 직접 확인).
4. **배치별 문서·CI 마감**: 배치 A 완료 후, 배치 B 완료 후 각각 `docs/LAYERS.md`, `docs/repo-map/MODULES.md`, `docs/repo-map/SYMBOL_GRAPH.md`, `docs/IMPACT_SUMMARY.md`, `wiki/_meta/log.md`를 갱신하고 `repo_docs.py gate --gear full --finalize` 통과 후 `git push origin main` + CI 확인.

---

## 6. Milestone 4 — 최종 마감 및 운영 `FutureWorker-Aside` 1회 반영

### Step 4.2 · 계획 문서 완료 전환 및 Repo Docs 최종 게이트
1. 본 문서(`docs/plans/hardening-cleanup-ux-plan.ko.md`) frontmatter를 `status: Completed`로 전환하고 `Current Next Action`을 제거(또는 완료 선언으로 대체)한다.
2. `docs/plans/README.md`에서 본 계획을 `Active Plans` → `Completed Or Superseded Plans`로 이동한다.
3. `docs/ROADMAP.md`, `docs/CURRENT_STATE.md`, `wiki/_meta/index.md`, `wiki/_meta/log.md`, `docs/IMPACT_SUMMARY.md`에서 완료된 항목(Phase 1~4)을 정리한다.
4. `npm test` 및 `TZ=UTC npm test` 전체 통과, `repo_docs.py drift` 0건, `repo_docs.py gate --gear full --finalize` & `--verify-finalized` (`0 errors`, `0 warnings`) 통과 후 커밋·푸시하고 GitHub Actions `macos-latest` + `windows-latest` 녹색 통과를 확인한다.

### Step 4.3 · 운영 `FutureWorker-Aside/runtime` 백업·동기화·안전 재기동 (1회)
> **주의**: Phase 4에서 `bin/setup.mjs`가 변경되므로 `dist/`, `src/`, `skills/`뿐 아니라 **`bin/`도 반드시 백업·동기화**한다.

1. `npm run build` 후 기존 운영본 백업 및 동기화:
   ```bash
   ASIDE="$HOME/Library/Application Support/FutureWorker-Aside"
   TS=$(date +%Y%m%d-%H%M%S)
   BACKUP="$ASIDE/release-backup-$TS"
   umask 077
   mkdir -p "$BACKUP"
   cp -R "$ASIDE/runtime/dist" "$BACKUP/dist"
   cp -R "$ASIDE/runtime/src" "$BACKUP/src"
   cp -R "$ASIDE/runtime/bin" "$BACKUP/bin"
   cp -R "$ASIDE/runtime/skills" "$BACKUP/skills"
   rsync -a --delete dist/ "$ASIDE/runtime/dist/"
   rsync -a --delete src/ "$ASIDE/runtime/src/"
   rsync -a --delete bin/ "$ASIDE/runtime/bin/"
   rsync -a --delete skills/ "$ASIDE/runtime/skills/"
   diff -rq dist "$ASIDE/runtime/dist"
   diff -rq src "$ASIDE/runtime/src"
   diff -rq bin "$ASIDE/runtime/bin"
   diff -rq skills "$ASIDE/runtime/skills"
   diff -rq gateway "$ASIDE/runtime/gateway"
   ```
2. **현재 MCP 응답을 끊지 않는 분리 `launchctl` 재기동**:
   - `local.futureworker.aside.tailscale` 데몬은 건드리지 않고 `local.futureworker.aside.demo443`만 재기동하는 원샷 스크립트를 `launchctl submit -l local.futureworker.aside.reload`로 2초 지연 제출한다.
   - 스크립트 내용: `sleep 2` → `launchctl remove local.futureworker.aside.demo443` → Foreground Funnel 해제 대기 → `"$ASIDE/controls/Start.command"` 실행 → 새 PID 및 `http://127.0.0.1:8799/.well-known/oauth-protected-resource/mcp` 응답을 `$ASIDE/logs/last-reload.log`에 기록.
3. 재기동 완료 후(또는 다음 턴) `last-reload.log`, `launchctl list local.futureworker.aside.demo443` 새 PID, 로컬 `127.0.0.1:8799` 및 외부 `https://future-worker.taila93df0.ts.net/.well-known/oauth-protected-resource/mcp` 헬스체크 확인 후 `launchctl remove local.futureworker.aside.reload`로 일회성 잡 정리.

---

## 7. 마일스톤별 최종 검증 체크리스트

| 마일스톤 | 완료 산출물 | 필수 검증 기준 |
| :---: | --- | --- |
| **Phase 0** *(완료)* | `99afe9e`, `92fcd5f` | `TZ=UTC npm test` 69/69 + CI 녹색 + 운영 반영 완료 |
| **Milestone 1 (Phase 1)** | CI 타임아웃 커밋 + `test/drive-publisher.test.mjs` *(완료)* + `test/debate-runner.test.mjs` *(완료)* + `test/codex-tasks-and-git-publish.test.mjs` + `test/builtin-web-adapter.test.mjs` | `npm test` 100% 통과 (네트워크·Playwright·외부 키 없이 결정적), `macos-latest` + `windows-latest` CI 녹색 |
| **Milestone 2 (Phase 3 & 4)** | `src/compat.ts` + `geminiProfile` 등 데드 코드 제거 + `bin/setup.mjs` UX + `test/setup.test.mjs` + `README.md`/`README.en.md` | `rg 'geminiProfile\|geminiMode\|geminiFileTools\|geminiSharedRoute\|effectiveGeminiFileTools\|isMacSharedWorkspaceBash' src test` 0건, `CODEXPRO_*`는 `src/compat.ts`와 하위 호환 테스트(`guarded-ripgrep`, `visual-qa-full`)에만 잔존, `npm test` + CI 녹색 |
| **Milestone 3 (Phase 2)** | 7개 대형 모듈 DAG 분할 (모듈당 1커밋) | 기존 export 100% 호환, 순환 참조 0건, 각 커밋 `npm test` 통과, `LAYERS`/`MODULES`/`SYMBOL_GRAPH` 동기화 + CI 녹색 |
| **Milestone 4 (마감 & 운영)** | 계획 `status: Completed` 전환 + `FutureWorker-Aside/runtime` 동기화·재기동 | `repo_docs.py drift` 0건, `repo_docs.py gate --gear full --finalize` & `--verify-finalized` 0 errors/0 warnings, `diff -rq` 0건, 로컬·Funnel `.well-known` 정상 응답 |
