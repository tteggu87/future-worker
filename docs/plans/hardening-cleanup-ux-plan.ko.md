---
status: Active
source_of_truth: No
last_updated: 2026-12-29
superseded_by: N/A
---

# Future Worker 안정화·구조 정리·진입 UX 상세 구현 계획 (항목 2·3·4)

## 1. 배경 및 목표

커밋 `fceef9b` ~ `90401a0`을 통해 Future Worker의 핵심 기능(macOS Homebrew guarded ripgrep, 통합 원자 `apply_patch`, `open_workspace`/`search`/`bash` 배치, 인메모리 비동기 Bash)이 완료되었다. 이후 GitHub Actions(`Test` 워크플로우) 전수 점검에서 확인된 **macOS UTC `git log` 실패(2건)와 Windows `apply_patch`/체크포인트·`git diff`/`git log`·`--bash-policy` CLI 실패(6건)를 Phase 0으로 우선 해소**한 뒤, 프로덕션 완성도에서 남은 3대 안정화 축을 **안전한 순서(Phase 0 CI 복구 → Phase 1 테스트 선행 → Phase 2 모듈 분할 → Phase 3 레거시 정리 → Phase 4 진입 UX 정비)**로 마무리한다.

0. **Phase 0 (선행 완료) — macOS UTC·Windows CI 적색 복구 및 교차 플랫폼 `apply_patch`/Git 패리티**: `src/gitReview.ts`, `src/gitOps.ts`, `src/extensions/geminiWorkspace.ts`, `src/extensions/geminiPatch.ts`, `src/extensions/checkpoint.ts`, `src/tools/{git,workspace}.ts`, `test/{bash-policy,dev-tools}.test.mjs` 보완.
1. **Phase 1 (항목 2) — 대형 옵트인 확장 모듈 실패·복구 단위 테스트 보강**: 리팩터링 전 안전망 구축 (`drivePublisher.ts`, `geminiDebateRunner.ts`, `geminiCodexTasks.ts`, `geminiJobQueue.ts` 복구 경로, `gitPublishEngine.ts`, `builtinWebAdapter.ts`).
2. **Phase 2 (항목 3A) — 700줄 초과 대형 모듈 단방향 DAG 분할**: 기존 공개 export 100% 보존, 모듈별 독립 커밋.
3. **Phase 3 (항목 3B) — `geminiProfile` 데드 브랜치 제거 및 `CODEXPRO_*` 호환 레이어 일원화**: 보안 불변식 명시화 + `src/compat.ts` 단일화.
4. **Phase 4 (항목 4) — `bin/setup.mjs` 권한 선택 UX 정비**: `1 → 2 → 4 → 3` 역전 혼선 해소 + 기존 사용자 `3`/`4` 근육 기억으로 인한 오선택 사고 차단.

> **비범위 (Non-goal):** `docs/ROADMAP.md`의 `bashRuntimeStatus`와 Windows native-only Bash 판정 정렬 항목은 별도 설계 결정으로 본 계획 범위에서 제외한다.
>
> **Current Next Action:** Phase 1 Step 1.1 — `test/drive-publisher.test.mjs` 작성 (`VisualPublisherOptions.connect` 모의 주입으로 스테이징·커밋 부분 실패 및 `recoverWorkspace()` 복구 경로 검증).

---

## 1.5. Phase 0 (완료) — macOS UTC·Windows CI 적색 복구 및 교차 플랫폼 패리티

GitHub Actions `Test` 워크플로우(커밋 `90401a0`, Run #52430408068)에서 확인된 8건(macOS 2건 + Windows 6건)의 실패를 우선 수정했다.
- **UTC `Z` 커밋 시각 수용 (`src/gitReview.ts`, `src/extensions/geminiWorkspace.ts`)**: `GIT_LOG_DATE`를 `Z` 및 `[+-]HH:MM` 모두 허용하도록 통합해 UTC CI runner(`git log --format=%cI`)에서 `git`/`open_workspace` 로그가 `unavailable`로 떨어지던 회귀를 해결했다.
- **Windows `apply_patch` 및 체크포인트 복구 수정 (`src/extensions/geminiPatch.ts`, `src/extensions/checkpoint.ts`)**: `win32`에서 `metadata: "current"` 지정으로 Linux 전용 `/bin/cp` 메타데이터 복사 예외가 나던 경로를 제거하고, Windows 체크포인트 복구 미리보기 상태를 `bytes_and_mode`로 정합화했다.
- **Windows Git diff 지연 표시 및 로그 스키마 통일 (`src/gitReview.ts`, `src/gitOps.ts`, `src/tools/git.ts`, `src/tools/workspace.ts`)**: 저우선순위 락파일 지연 헬퍼(`isLowPriorityDiffPath`, `appendDeferredDiffNote` 160자 경로 상한 포함)를 공유하고, `readGitReviewDiff`에 `--no-renames`·`context.root` 통일 좌표·`PathGuard` 차단 필터(차단 경로 존재 시 fail-closed, 16 KiB pathspec 상한) 및 Windows diff 오류 전파를 적용했다. `readGitLogStructured`는 Git plumbing(`rev-parse --is-inside-work-tree` + `rev-parse --verify --quiet HEAD^{commit}`, 20s 타임아웃)으로 unborn/non-git을 로케일 독립 판별하고 POSIX와 동일한 `{ available, commits }` 스키마를 반환하도록 맞췄다.
- **Windows CLI 테스트 픽스처 및 교차 플랫폼 회귀 테스트 (`test/bash-policy.test.mjs`, `test/dev-tools.test.mjs`)**: Windows `--state-dir`를 `LOCALAPPDATA` 직계 임시 디렉터리로 보정하고, UTC `Z` 커밋·빈 저장소·비 Git 디렉터리·공유 `gitOps` 헬퍼 회귀 테스트를 추가했다.

---

## 2. Phase 1 — 대형 옵트인 확장 모듈 실패·복구 단위 테스트 보강

현재 코어(`guard`, `redact`, `bash`, `patch`, `oauth`, `skills`, `guardedRipgrep`)는 테스트 밀도가 높지만, 코드 비중이 큰 옵트인 확장 5개 모듈(총 2,622줄)은 타임아웃·비정상 출력·부분 실패 복구 단위 테스트가 부족하다. Phase 2 분할 전에 **외부 네트워크·실제 Google Drive·실제 Codex API 없이 결정적으로(deterministic) 실행되는 모의 테스트 스위트 4개**를 먼저 구축한다.

### Step 1.1 · `test/drive-publisher.test.mjs` (`src/visualQa/drivePublisher.ts`, 647줄)
- **테스트 전략**: `VisualPublisher` 생성자가 이미 의존성 주입 훅 `options.connect?: ConnectVisualDrive`를 제공하므로, 프로덕션 코드 변경 없이 인메모리 fake `VisualDrive`를 주입해 네트워크·rclone 없이 모든 상태 전이를 검증한다.
- **필수 시나리오**:
  1. **정상 게시 및 베이스라인 갱신**: `publish()` 성공 후 `baseline()`/`latest()` 반환, `manifest.json` 및 `00-overview-<project>.webp`·`diff-<id>.webp` 업로드 무결성 검증.
  2. **스테이징 중 업로드 실패 / `AbortSignal` 중단**: 파일 업로드 중 에러 또는 `AbortSignal` 발생 시 `VisualPublicationPending` 전환 및 임시 `staging-<runId>` 잔존 상태 기록 확인.
  3. **부분 실패 복구 (`recoverWorkspace`)**: `staging` / `committing` 저널이 남은 상태에서 `recoverWorkspace()` 실행 시 원격 스테이징 정리 또는 커밋 재개가 멱등하게 완료되는지 검증.
  4. **충돌 및 손상 방어**: `latest` SHA-256 불일치 시 `conflict()` 거부, 예상 외 `diffFileName`·손상된 `index.json`/`result.json` 거부 검증.

### Step 1.2 · `test/debate-runner.test.mjs` (`src/extensions/geminiDebateRunner.ts`, 739줄)
- **테스트 전략**: 임시 `0700` 프라이빗 디렉터리에 가짜 실행 스크립트(`fake-codex.sh`)와 최소 `codexHome`·`modelCatalogFile`을 구성해 `createDebateRunner`의 실제 서브프로세스·보안 검증 경로를 테스트한다(POSIX 중심, Windows는 경로/인자 단위 테스트로 분리).
- **필수 시나리오**:
  1. **정상 JSONL 파싱 및 경로 마스킹**: 정상 이벤트 스트림 처리, `input_coverage` 계산, 응답/stderr에서 `workspaceDir`·`codexHome`·`binary`가 `[snapshot]`/`[codex-home]`/`[codex]`로 치환되는지 검증.
  2. **실행 타임아웃 및 프로세스 트리 정리**: sleep 스크립트 + 짧은 `timeoutMs`로 `timed_out` 상태 전환 및 자식 프로세스 잔존 없음 확인.
  3. **비정상 출력·종료 복구**: 깨진 JSON 줄 혼입, 빈 응답, non-zero 종료 코드 시 `failed` 상태와 안전한 오류 메시지 반환 확인.
  4. **TOCTOU `stamp` 변조 감지**: 초기화 후 바이너리 또는 모델 카탈로그 파일 mtime/inode 변경 시 `inspectReady()`가 `false`로 닫히는지 검증.

### Step 1.3 · `test/codex-tasks-and-git-publish.test.mjs` (`src/extensions/geminiCodexTasks.ts` 497줄 + `src/extensions/gitPublishEngine.ts` 338줄 + `src/extensions/geminiJobQueue.ts` 복구 경로)
- **테스트 전략**:
  - `GeminiCodexTasks` & `GeminiJobQueue`: 임시 Unix 도메인 소켓(`net.createServer`) 모의 워커 + 임시 `0600` 설정 파일 + 임시 스크래치 디렉터리.
  - `publishAppliedGitJob`: 임시 로컬 `git init --bare` 원격 저장소 + 체크아웃 저장소(POSIX 전용, `skip: process.platform === 'win32'`).
- **필수 시나리오**:
  1. **Codex Tasks 실패·리워크 경계**: 워커 미기동 시 `worker_offline` 거부, `operation_id` 중복 멱등 재생, 비정상 소켓 프레임/워커 실패(`worker_verification_failed`) 처리, `parent_job_id` 리워크 시 플랜 해시(`plan_sha256`) 또는 `snapshot_paths` 불일치 거부.
  2. **Job Queue 복구·재시도 경로 (`geminiJobQueue.ts`)**: Phase 2 `geminiJobRecovery.ts` 분할 전 안전망으로, 잔류 스크래치 정리·호스트 재시도 스케줄링·취소 후 상태 전이 검증.
  3. **Git Publish 정상·충돌·멱등성**: 적용된 변경분으로 `future-worker/<jobId>` 브랜치 커밋 생성, 동일 `previous` 의도로 재시도 시 `canReplay` 멱등 성공, 대상 브랜치가 이미 체크아웃된 경우 `git_publish_conflict` 거부, 원격 추적 기준(`refs/remotes/<remote>/<base>`) 누락 거부, `allowPush: false`일 때 `push: true` 거부.

### Step 1.4 · `test/builtin-web-adapter.test.mjs` (`src/visualQa/builtinWebAdapter.ts`, 401줄)
- **테스트 전략**: Playwright 브라우저 없이도 검증 가능한 정적 파일 서빙·프록시·기동 대기 경계를 검증한다(현재 비공개 함수이므로 테스트용 내부 헬퍼 2~3개만 최소 범위로 `export`하거나 내부 서브모듈로 분리해 공개 표면 확장을 억제한다).
- **필수 시나리오**:
  1. **정적 파일 격리**: `validStaticPath` / `serveStatic`에서 `..` 경로 탈출, 심볼릭 링크, `assertStaticPath` 거부 대상이 `403`/`404`로 차단되는지 검증.
  2. **루프백 제한 프록시**: `restrictedProxy`가 루프백 외 대상이나 민감 헤더를 차단하고 `AbortSignal` 시 즉시 정리되는지 검증.
  3. **기동 대기 실패 복구**: `waitUntilReady`가 대상 프로세스 조기 종료 또는 타임아웃 시 즉시 실패하고 잔류 리소스를 남기지 않는지 검증.

---

## 3. Phase 2 — 700줄 초과 대형 모듈 단계적 분할 (단방향 DAG)

2026-12-29 실측 기준 700줄 초과 모듈은 총 **7개**다. `bashPolicy -> bashEnv -> bashStreamBuffer/bashOps -> bashJobs` 패턴과 동일하게 **기존 파일의 모든 public export를 100% 재노출(파사드 유지)**하여 외부 호출부 변경을 0으로 묶고, **모듈당 1커밋 + `npm test` 통과** 단위로 진행한다.

| 우선순위 | 대상 파일 (현재 줄 수) | 분할 구조 (단방향 DAG) | 선행 조건 |
| :---: | --- | --- | --- |
| **1** | `src/tools/workspace.ts` (855줄) | `workspaceOpen.ts`(`open_workspace` + `runWorkspaceInspection`) + `workspaceSearch.ts`(`search` + `collectMatchedFileDigests` + `structuredSearchText`) ← `workspace.ts`(파사드 + `list_workspaces`/`inspect_workspace`/`tree`/`load_skill`) | 기존 `test/dev-tools.test.mjs` |
| **2** | `src/extensions/skillsCatalog.ts` (844줄) | `skillsFrontmatter.ts`(YAML 파싱·리소스 스냅샷) + `skillsMatcher.ts`(정규화·Levenshtein 퍼지 매칭) ← `skillsCatalog.ts`(`PublishedSkills`·시그니처 캐시·`loadPublishedSkills`) | 기존 `test/skills-pull.test.mjs` |
| **3** | `src/extensions/geminiDebateRunner.ts` (739줄) | `geminiDebatePrompt.ts`(`preparePrompt`·`excerptLines`·`boundedDiffSection`·coverage 스키마) ← `geminiDebateRunner.ts`(경로 신뢰 검증·서브프로세스 실행기) | **Phase 1 Step 1.2** |
| **4** | `src/extensions/geminiJobQueue.ts` (804줄) | `geminiJobRecovery.ts`(스크래치 복구·호스트 재시도 스케줄러·정리) ← `geminiJobQueue.ts`(큐 코어·`submit`/`wait`/`cancel`) | **Phase 1 Step 1.3** |
| **5** | `src/extensions/geminiJobs.ts` (752줄) | `geminiVmProtocol.ts`(Zod 스키마·`parseGeminiExecutionSettings`·리뷰 검증·`BoundedLog`) ← `geminiJobs.ts`(`GeminiJobs` 실행기) | 기존 `test/optin-extensions.test.mjs` |
| **6** | `src/extensions/checkpoint.ts` (706줄) | `checkpointMetadata.ts`(스키마·메타데이터 캡처·해시·디렉터리 fsync) ← `checkpoint.ts`(`CheckpointStore`·`WorkspaceCheckpoints`) | 기존 `test/large-search-edit.test.mjs`, `test/dev-tools.test.mjs` |
| **7** | `src/bashJobs.ts` (745줄) | 파일 추가 없이 `submit()` 내부 300줄을 `prepareBashJobExecution()` + `spawnManagedBashJob()` 프라이빗 메서드로 정리 | 기존 `test/bash-jobs.test.mjs` |

### 분할 가드레일
- 모든 신규 서브모듈은 **단방향 의존(순환 참조 0건)**만 허용하며, `docs/LAYERS.md`·`docs/repo-map/MODULES.md`·`docs/repo-map/SYMBOL_GRAPH.md`를 함께 갱신한다.
- 분할 커밋에는 **기능 변경을 절대 섞지 않는다**(순수 구조 이동 + 재노출 유지).

---

## 4. Phase 3 — `geminiProfile` 데드 브랜치 제거 및 `CODEXPRO_*` 호환 레이어 일원화

2026-12-29 실측 결과:
- `geminiProfile` / `geminiSharedRoute` / `geminiMode` / `geminiFileTools` 참조: **총 37건** (`src/` 36건, `test/visual-qa-full.test.mjs` 1건).
- `CODEXPRO_*` / `codexpro` 참조: **총 12건** (`src/` 7개 파일).
- **중요 발견**:
  - `src/http.ts:81`과 `src/mcp.ts:96`에서 `geminiProfile: true`가 무조건 고정되어 있다.
  - `geminiMode`는 `src/mcp.ts:97`에서 대입만 되고 **코드 어디에서도 읽히지 않는 완전한 데드 필드**다.
  - `geminiFileTools`는 `src/mcp.ts:98`에서 `"batch"`로만 설정되며 `effectiveGeminiFileTools()`도 항상 `"batch"`를 반환한다.
  - `geminiSharedRoute`는 `src/bashPolicy.ts:170,175`에서만 읽히고 **어디에서도 `true`로 설정되지 않는다**. (`workspaceAllowsFullGeminiBash`와 `isMacSharedWorkspaceBash`가 실제로 활성화 의도가 있는 경로인지, 아니면 `geminiBashFullRoots`만 체크해야 하는지 착수 전 최종 판단 필요.)

### Step 3.1 · `src/compat.ts` 신설 (`CODEXPRO_*` 호환 레이어 단일화)
외부 운영자 스크립트·VM 게스트·Visual QA 어댑터와의 하위 호환을 깨뜨리지 않으면서 흩어진 12건을 한 파일로 모은다.
- **환경변수 조회 헬퍼**: `resolveCompatEnv(primary, legacy)` — `FUTURE_WORKER_RIPGREP` / `CODEXPRO_GEMINI_RIPGREP`, `FUTURE_WORKER_HOME` / `CODEXPRO_HOME`, `FUTURE_WORKER_VALIDATION_PRESETS_FILE` / `CODEXPRO_VALIDATION_PRESETS_FILE` 통합.
- **프로토콜·어댑터 상수 집약**:
  - `VISUAL_QA_COMMAND_ENV`: 기존 `CODEXPRO_VISUAL_OUT_DIR`/`CODEXPRO_VISUAL_SHOTS`와 신규 `FUTURE_WORKER_VISUAL_OUT_DIR`/`FUTURE_WORKER_VISUAL_SHOTS` 병행 주입(dual-emit).
  - `VM_PROTOCOL_MARKERS`: `CODEXPRO_VM_DEADLINE`, `CODEXPRO_SOURCE_CHECK`, `CODEXPRO_VM_CONTROL`, `CODEXPRO_VM_LOG_BYTES` 상수 집중 관리(외부 게스트 러너 프로토콜과 1:1 매핑 주석 명시).
  - `GIT_AUTH_COMPAT_ENV`: `CODEXPRO_GIT_AUTH_HOME` 상수화.
  - `RESERVED_JOB_BRANCH_PREFIXES`: `["codexpro/", "future-worker/"]`.

### Step 3.2 · `geminiProfile` 보안 불변식 고정 및 데드 필드 제거
1. **보안 불변식 무조건화**: `src/guard.ts`(단일 링크 파일·대소문자 무시 글롭·Windows 예약명 차단), `src/gitOps.ts`(격리 Git env/인자), `src/searchOps.ts`(격리 `rg` env), `src/bashEnv.ts`(restricted env), `src/extensions/geminiPatch.ts`, `src/tools/checkpoint.ts`, `src/analysis/impact.ts`, `src/validationPresets.ts`에서 `if (config.geminiProfile)` 분기를 제거해 보안 검사가 **항상 실행되는 불변식**임을 명확히 한다.
2. **데드 필드 정리**:
   - 미사용 `geminiMode`, 항상 `"batch"`인 `geminiFileTools` 및 `effectiveGeminiFileTools()` 제거.
   - `geminiSharedRoute`는 `src/bashPolicy.ts`의 `workspaceAllowsFullGeminiBash` / `isMacSharedWorkspaceBash` 사용처(`src/tools/workspace.ts`, `src/bashOps.ts`, `src/bashJobs.ts`, `src/bashPolicy.ts`)를 점검해 착수 전 정책을 먼저 확정한다:
     - **주의**: 현재 `geminiSharedRoute`가 미설정이라 비활성 상태인 per-root `geminiBashFullRoots` 경로는 조건만 단순 제거하면 실제로 활성화된다. per-root Full Bash를 정식 지원할 경우(`full-bash-codex.ko.md` 의도) 전용 회귀 테스트와 함께 `geminiBashFullRoots?.includes(workspace.root)` 직접 판정으로 전환하고, 전역 `--bash-full`만 유지할 경우 `geminiBashFullRoots`까지 함께 정리한다.
     - 불필요한 구 CodexPro 전용 `npm run smoke` 예외(`isMacSharedWorkspaceBash`)는 제거한다.
   - `test/visual-qa-full.test.mjs:77` 등 테스트 픽스처의 `geminiProfile` 필드 정리.

---

## 5. Phase 4 — `bin/setup.mjs` 권한 선택 UX 정비 (하위 호환 + 오선택 차단)

### 현재 문제 (`bin/setup.mjs:5-10, 49-59`, `README.md:116-121`)
- 메뉴와 README 표에서 권한 강도가 **`1(Read) → 2(Edit) → 4(Safe Bash) → 3(Full Bash)`**로 역전되어 있다.
- 반면 단순히 `3`과 `4`의 의미를 맞바꾸면, 기존에 `3`(Full) 또는 `4`(Safe)에 익숙한 운영자가 **Safe Bash를 고르려다 Full Bash를 켜버리는 보안 사고**가 발생할 수 있다.

### 권장 설계 — 권한 오름차순 표시 + 키워드 우선 + `3` 입력 시 명시적 확인
1. **메뉴를 최소 권한 → 최대 권한 순으로 표시하고 직관적 키워드 도입**:
   ```text
   Workspace access (least privilege -> most privilege)
     1 / read   Read, search, and browse (default)
     2 / edit   Read and edit files (apply_patch + checkpoints)
     s / safe   Edit files and run safe allowlisted Bash checks
     f / full   Edit files and run full host Bash as your local account
   Choose 1, 2, s (safe Bash), or f (full Bash) [1]:
   ```
2. **하위 호환 & 근육 기억 사고 방지 규칙** *(주 메뉴 키워드 `read`/`edit`/`s`/`safe`/`f`/`full`은 대소문자 무시, 레거시 `3` 확인의 `FULL`은 기존 `UPDATE`와 동일하게 대문자 정확 일치)*:
   - `""`, `"1"`, `"read"` → Read-only (`write: false, bashFull: false`)
   - `"2"`, `"edit"` → Write-only (`write: true, bashFull: false`)
   - `"s"`, `"safe"`, `"4"` → Safe Bash (`write: true, bashMode: "safe", bashFull: false`) — `"4"` 입력 시에도 안전하게 Safe Bash로 매핑(권한 축소 방향이라 안전)
   - `"f"`, `"full"` → Full Bash (`write: true, bashFull: true`)
   - `"3"` *(레거시 숫자 입력)* → 즉시 Full Bash를 켜지 않고 1회 명시적 확인:
     > `"Option 3 enables FULL host Bash (arbitrary commands as your local account). Type FULL to confirm, 's' for safe Bash, or Enter to re-select: "`
     (`FULL` 정확 일치 시 Full Bash, `s`/`safe`(대소문자 무시) 입력 시 Safe Bash, 빈 입력 시 선택 프롬프트 재표시).
3. **연동 업데이트**:
   - `test/setup.test.mjs`: 기존 숫자 `3` 즉시 선택 케이스를 갱신하고 `1`/`2`/`s`/`f` 및 레거시 `4`·`3`(확인/취소/safe 전환) 회귀 테스트 추가.
   - `README.md` 및 `README.en.md`: 권한 표를 `1 (read)` → `2 (edit)` → `s (safe)` → `f (full)` 순으로 정돈하고 레거시 `3`/`4` 동작 주석 추가 (`README.ko.md`는 링크 허브 전용으로 표 없음).

---

## 6. 단계별 실행·검증 체크리스트

| Phase | 산출물 | 검증 기준 |
| :---: | --- | --- |
| **Phase 0** *(완료)* | `src/gitReview.ts`, `src/gitOps.ts`, `src/extensions/{geminiWorkspace,geminiPatch,checkpoint}.ts`, `src/tools/{git,workspace}.ts`, `test/{bash-policy,dev-tools}.test.mjs` | 로컬 `npm test` 69/69 통과 + GitHub Actions macOS & Windows CI 100% 통과 |
| **Phase 1** | `test/drive-publisher.test.mjs`, `test/debate-runner.test.mjs`, `test/codex-tasks-and-git-publish.test.mjs`, `test/builtin-web-adapter.test.mjs` | `npm test` 100% 통과 (네트워크·외부 키 없이 결정적 실행), macOS + Windows CI 통과 |
| **Phase 2** | 7개 대형 모듈 분할 (모듈당 1커밋) | 기존 export 100% 호환, 순환 참조 0건, 각 커밋마다 `npm test` 통과 |
| **Phase 3** | `src/compat.ts` + `geminiProfile`/`geminiMode`/`geminiFileTools`/`geminiSharedRoute` 정리 | `src/` 기준 `grep` 잔존 0건(`src/compat.ts` 및 하위 호환 테스트 `test/guarded-ripgrep.test.mjs`·`test/visual-qa-full.test.mjs` 예외), `npm test` 100% 통과 |
| **Phase 4** | `bin/setup.mjs`, `test/setup.test.mjs`, `README.md`, `README.en.md` | `node --test test/setup.test.mjs` + 전체 `npm test` 통과 |
| **마감** | `docs/*`, `wiki/_meta/log.md` 동기화 + 운영 `FutureWorker-Aside` 반영 | `repo_docs.py drift` 0건, `repo_docs.py gate --gear full --finalize` 0 errors/0 warnings, 본 계획 `status: Completed` 전환 |
