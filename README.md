<p align="center">
  <img src="assets/logo.webp" alt="Future Worker — Local Workspace Bridge for Gemini" width="100%" />
</p>

<p align="center">
  <strong>Gemini 웹을 내 로컬 개발 환경과 안전하게 연결하는 MCP 워크스페이스 브리지</strong>
</p>

<p align="center">
  <a href="README.en.md">English</a> ·
  <a href="#핵심-기능">핵심 기능</a> ·
  <a href="#5분-빠른-시작-tailscale">빠른 시작</a> ·
  <a href="#작업-권한-4단계">권한 모델</a> ·
  <a href="#chat-모드-vs-task-모드-및-사용-예시">Chat vs Task · 사용 예시</a> ·
  <a href="#google-drive-화면-검사-visual-qa">Visual QA</a> ·
  <a href="#고급-옵션-및-선택형-확장">고급 확장</a> ·
  <a href="SECURITY.md">보안</a>
</p>

<p align="center">
  <img src="https://img.shields.io/badge/Node.js-24%2B-339933?style=flat-square&logo=node.js&logoColor=white" alt="Node.js 24+" />
  <img src="https://img.shields.io/badge/Platform-macOS%20%7C%20Windows-111827?style=flat-square" alt="macOS and Windows" />
  <img src="https://img.shields.io/badge/Protocol-MCP%20%2B%20OAuth%202.0-4285F4?style=flat-square" alt="MCP + OAuth 2.0" />
  <img src="https://img.shields.io/badge/License-MIT-6366F1?style=flat-square" alt="MIT License" />
</p>

---

**Future Worker**는 Gemini 웹(`Custom apps`)에서 로컬 프로젝트의 코드를 탐색·분석·편집하고, 검증 명령을 실행하며, Google Drive를 연동해 실제 렌더링 화면을 이미지로 직접 분석하는 **Visual QA**까지 수행할 수 있는 로컬 MCP 서버입니다.

복잡한 프록시 설정 없이 **Tailscale Funnel**로 1분 만에 HTTPS 종단점을 열 수 있으며, 모든 파일 접근·수정·명령 실행은 명시적인 권한 단계와 SHA-256 사전 검증, 롤백 체크포인트로 보호됩니다.

<p align="center">
  <img src="assets/architecture.webp" alt="Future Worker Architecture — MCP Workspace Bridge" width="100%" />
</p>

## 핵심 기능

| 영역 | 주요 도구 및 기능 |
| --- | --- |
| **다중 워크스페이스 & 탐색** | `list_workspaces`, 복합 부트스트랩 `open_workspace`(`include_inspect`·`include_git_status`·`include_git_log`·`read_files`), `tree`, ripgrep 다중 쿼리(`queries[]`)·`include_sha256`·구조화 `search`(`auto`/`text`/`symbol`/`references`/`impact`), 저장소 구조·심볼·의존성 맵 `inspect_workspace` |
| **정밀 읽기 & 원자적 편집** | 배치·`outline` 모드 `read`, 단일 원자 배치 `apply_patch`(최대 32개 파일 생성·전체 교체·부분 편집 통합, SHA-256 사전 검증), 민감 정보 자동 마스킹 |
| **안전한 롤백 & Git** | 보호된 쓰기 이력 조회 `status`(`checkpoints`) 및 드라이런 복구 `checkpoint`(`restore`), 통합 `git`(`status`/`diff`/`log`/`impact`), 워크스페이스 스킬 `load_skill` |
| **단계별 Bash 실행** | 허용된 빌드·테스트·린트·타입체크 명령만 실행하는 **Safe Bash**(`--bash-safe`)와 일반 셸 **Full Bash**(`--bash-full`) — 최대 8개 명령 배치(`commands[]`) 및 장시간 명령용 비동기 백그라운드 실행(`background: true`, 최대 10분, `status`/`workspace_job` 연동) 지원 |
| **Visual QA & Google Drive** | 캡처 실행 `visual_qa`(`run`), 읽기 전용 `status`(`visual_qa_presets`/`visual_qa_latest`/`jobs`/`job`), 작업 취소 `workspace_job`(`cancel`), Playwright `builtin-web`·`command` 어댑터, 콘솔·페이지 오류 및 가로 오버플로 검사, Drive의 전체 요약·변경 비교·개별 캡처 링크 |
| **운영 & 선택형 확장** | Bearer 인증 `/healthz` + JSONL 진단 로그, 번들 스킬(`skills/visual-qa`, `skills/gemini-frontend-design`), 선택형 Codex Debate · Codex Tasks(+Git Publish) · 격리 VM 검증 |

상태 조회에는 활성화된 백엔드에 따라 `status`의 `kind`를 선택합니다. 단일 워크스페이스 연결에서 암시적 선택이 허용된 체크포인트 조회만 `workspace_id`를 생략할 수 있습니다. 기존 `checkpoint`, `visual_qa`, `workspace_job`의 조회 액션도 호환성을 위해 지원합니다.

---

### 큰 파일 읽기

`read`에 경로만 지정하면 응답에 담기는 파일은 전체를, 긴 파일은 앞·중간·끝을 기본 21줄씩 보여 줍니다. 생략한 구간은 `…`로 구분합니다. 줄 번호는 1부터 시작하며, `files`로 여러 파일을 읽을 때는 파일마다 아래 옵션을 지정할 수 있습니다.

| 원하는 내용 | 경로와 함께 전달할 옵션 |
| --- | --- |
| 앞·중간·끝을 5줄씩 | `{"mode":"overview","line_count":5}` |
| 마지막 30줄 | `{"mode":"tail","line_count":30}` |
| 처음 또는 가운데 구간 | `{"mode":"head"}` 또는 `{"mode":"middle"}` |
| 420번째 줄과 앞뒤 5줄 | `{"around_line":420,"line_count":11}` |
| 420번째 줄만 | `{"around_line":420,"line_count":1}` |
| 떨어진 두 구간 | `{"ranges":[{"start_line":1,"end_line":5},{"start_line":400,"end_line":410}]}` |
| 500번째 줄부터 연속해서 읽기 | `{"mode":"lines","start_line":500}` |
| 코드 선언과 마크다운 제목 | `{"mode":"outline"}` |

한 번에 최대 32개 구간을 요청할 수 있습니다. 한 파일의 여러 구간은 같은 원본에서 추출하고, 민감정보를 가린 뒤 원본 전체의 SHA-256과 함께 반환합니다. 미리보기는 최대 64,000바이트입니다. 편집 전에는 대상 줄이 잘렸는지 확인하세요.

파일별 읽기 한도는 기본 8 MiB입니다. 서버 시작 전 `FUTURE_WORKER_MAX_READ_SCAN_BYTES`를 바이트 단위로 지정해 최대 32 MiB까지 조절할 수 있습니다. `files`는 합계 8 MiB까지 처리하므로 그보다 큰 파일은 `path`로 단독 요청하세요. 일반 텍스트 검색과 부분 편집도 같은 파일별 한도를 사용합니다.

긴 줄에서 검색하면 일치한 부분 주변을 보여 줍니다. `read`의 `around_line`으로 주변 내용과 SHA-256을 확인하거나 `search`에 `include_sha256: true`를 전달하세요. 420번째 줄의 문구만 바꾸려면 `apply_patch.changes`의 해당 파일 항목에 경로·SHA와 함께 `{"start_line":420,"end_line":420,"old_text":"초안","new_text":"완료"}`를 전달합니다. 파일 생성(`expected_sha256: null` + `content`), 전체 교체(`expected_sha256` + `content`), 부분 편집(`expected_sha256` + `edits`)을 최대 32개 파일까지 한 번의 `apply_patch` 호출로 원자 적용할 수 있습니다. 줄 번호는 앞선 변경을 반영한 뒤 계산하므로 여러 줄을 추가하거나 지울 때는 아래쪽부터 편집하면 앞쪽 줄 번호가 유지됩니다.

프로젝트 검색 총량, 전체 덮어쓰기와 편집 요청 크기 제한은 그대로 유지됩니다. 큰 변경은 첫 차이만 미리 보여 줄 수 있습니다. 체크포인트 저장 한도는 기본 50 MiB이며 대용량 복원 시 원본과 되돌리기 사본을 보관하기 위해 최대 66 MiB까지 사용합니다. 5 MiB를 넘는 체크포인트가 있으면 호환되는 버전을 유지하세요.

## 사전 준비

- **운영체제**: macOS 또는 Windows
- **런타임**: **Node.js 24 이상** (Windows에서 Bash 사용 시 **Git for Windows** 필요)
- **Gemini 계정**: 설정에 **Custom apps** 메뉴가 활성화된 계정 ([Gemini 이용 조건 안내](https://support.google.com/gemini/answer/17209137?hl=en))
- **네트워크**: **Tailscale** 설치 및 로그인 (이미 공개 HTTPS 프록시가 있다면 [기존 HTTPS 프록시 연결](#기존-https-프록시로-연결) 사용 가능)

```sh
git clone https://github.com/tteggu87/future-worker.git
cd future-worker
```

또는 [최신 릴리스](https://github.com/tteggu87/future-worker/releases/latest)에서 **Source code (zip)**를 내려받아 압축을 해제하세요.

---

## 5분 빠른 시작 (Tailscale)

### 1단계 · Tailscale 설정 및 런처 실행

1. Tailscale 관리자 콘솔의 **DNS**에서 **MagicDNS**와 **HTTPS Certificates**를 켜고, **Access controls**에서 이 기기에 **Funnel** 권한을 부여하세요. ([Tailscale Funnel 안내](https://tailscale.com/docs/features/tailscale-funnel#requirements-and-limitations))
2. macOS에서는 [`Future Worker.command`](Future%20Worker.command), Windows에서는 [`Future Worker.bat`](Future%20Worker.bat)를 실행하세요. 의존성 설치와 빌드가 자동으로 진행됩니다.
   - macOS Finder에서 열리지 않으면 터미널에서 `bash "Future Worker.command"`를 실행하세요.
3. 프로젝트 폴더의 절대 경로를 입력하거나 터미널로 끌어온 뒤, **권한 단계**(처음에는 기본값 `1` 읽기 전용 권장)와 공개 포트(기본 `443`)를 선택하세요.

### 2단계 · Gemini 웹에 앱 등록

1. **Gemini 웹**에서 **Settings → Connected Apps → Custom apps**로 이동하세요. (`Connected Apps`가 바로 보이지 않으면 `Personal Intelligence` 하위 메뉴를 확인하세요.)
2. 앱 추가 입력란에 런처가 출력한 **Gemini MCP URL**(`/mcp` 포함)을 붙여 넣으세요.
3. **Advanced features → Show more**를 열어 **OAuth redirect URI**를 복사한 뒤, 런처의 `Paste the Gemini redirect URI` 프롬프트에 붙여 넣고 `Enter`를 누르세요.
4. 런처에 출력된 **Client ID**와 **Client secret**을 Gemini 설정에 입력하고 **Next**를 누르세요.
5. **Authorize Future Worker** 동의 화면에서 **One-time setup key**를 **10분 이내**에 입력한 뒤 **Authorize Gemini → Continue to Gemini**를 눌러 완료하세요.

> 사용하는 동안 런처 창을 열어 두세요. `Ctrl+C`를 누르면 서버와 Funnel이 함께 안전하게 종료됩니다. 같은 설정으로 재실행할 때는 리디렉션 주소 프롬프트에서 `Enter`를 누르면 기존 등록을 그대로 이어서 사용합니다.

---

## 작업 권한 (4단계)

Future Worker는 최소 권한 원칙을 따릅니다. 처음 연결할 때는 `1`로 시작하고 필요에 따라 단계를 높이세요.

| 단계 | 모드 | 허용되는 작업 | CLI 플래그 |
| :---: | --- | --- | --- |
| **`1` / `read`** | **읽기 전용** *(기본값)* | 다중 워크스페이스 조회, 트리·검색·`inspect_workspace`, 배치/아웃라인 `read`, `git` 읽기, `load_skill` | *(기본)* |
| **`2` / `edit`** | **파일 편집** | 다중 파일 원자 `apply_patch`(생성·전체 교체·부분 편집), 체크포인트 롤백 | `--write` |
| **`s` / `safe`** | **편집 + Safe Bash** | `2`의 모든 기능 + 허용 목록(빌드·테스트·린트·타입체크 등)의 명령 실행 | `--write --bash-safe` |
| **`f` / `full`** | **편집 + Full Bash** | `2`의 모든 기능 + 로컬 계정 권한으로 일반 셸 명령 및 스크립트 실행 | `--write --bash-full` |

> **이전 숫자 입력 호환:** 런처에서 레거시 `4`를 입력하면 안전하게 **Safe Bash**(`s`)로 연결됩니다. 레거시 `3`을 입력하면 실수로 Full Bash가 즉시 켜지지 않도록 대문자 `FULL` 확인(`s`로 Safe Bash 전환, Enter로 재선택)을 한 번 거칩니다.

### Gemini 앱을 유지하고 프로젝트 변경하기

폴더만 바꿀 때는 기존 Gemini 앱과 OAuth 연결을 그대로 사용합니다. **같은 인증 폴더에 등록한 모든 클라이언트**가 변경된 목록에 기존 권한으로 접근합니다. 진행 중인 작업을 마친 뒤 서버를 중지하세요.

- 단일 프로젝트 런처에서는 이전과 같은 권한과 포트를 선택합니다. 폴더가 달라지면 `UPDATE`를 입력해 목록 전체를 새 프로젝트 하나로 교체합니다. 빈 입력은 취소입니다.
- CLI에서는 기존 실행 명령에 `--update-workspaces`를 한 번 추가하고, 남겨 둘 프로젝트까지 포함한 **전체 목록**을 지정합니다. 아래는 원래 Tailscale 기본 포트와 `--write`만 사용한 경우입니다.

```sh
npm start -- serve --tailscale --state-dir "/private/operator-state" --write \
  --update-workspaces --workspace "/projects/app" --workspace "/projects/docs"
```

이후에는 새 목록으로 평소처럼 실행하세요. Gemini에서 `list_workspaces`를 호출해 목록과 권한을 확인합니다. 변경 이후에는 폴더가 하나여도 반환된 `workspace_id`로 작업합니다. 제외한 프로젝트의 이전 ID로는 접근할 수 없습니다. 폴더와 원본 파일은 삭제되지 않습니다.

공개 주소, 쓰기·Bash 권한, 체크포인트 경로 또는 확장 설정을 바꾸려면 새 `--state-dir`와 재등록이 필요합니다(단, `--skills-dir`·`--skills-config`는 기존 인증을 유지한 채 추가·변경 가능). 서로 다른 사용자에게 다른 목록을 제공하려면 별도 연결을 사용하세요.

---

## Chat 모드 vs Task 모드 및 사용 예시

Gemini 웹에서는 작업 성격에 따라 **Chat 모드**와 **Task 모드**를 구분해서 쓰는 것이 중요합니다.

| 모드 | 언제 쓰면 좋은가 | 특징 |
| --- | --- | --- |
| **Chat 모드** | **심층 검토**, 아키텍처 설계 토론, 코드 리뷰, 버그 원인 분석, 단발성 조회 | 대화형으로 빠르게 맥락을 주고받으며 깊은 검토와 의사결정에 적합 |
| **Task 모드** *(웹 Gemini)* | **로컬 저장소 다중 파일 작업**, **Claude Code / Antigravity**처럼 자율적으로 탐색 → 편집 → 빌드/테스트 → 화면 검사까지 끝내는 작업 | 여러 도구를 연속 호출하고 긴 작업 루프를 안정적으로 완주하는 에이전트형 실행에 적합 |

> **핵심 팁**: 여러 파일을 동시에 고치고 빌드·테스트·Visual QA까지 한 번에 돌리는 본격적인 개발 작업은 **웹 Gemini의 Task 모드**에서 `@future-worker`(등록한 앱 이름)를 호출해 실행하세요. 반대로 코드베이스를 같이 뜯어보며 설계를 논의하거나 심층 검토를 할 때는 **Chat 모드**가 훨씬 쾌적합니다.

### 빠른 프롬프트 치트시트

| 목적 | 프롬프트 예시 | 권장 모드 | 필요 권한 |
| --- | --- | :---: | :---: |
| 연결 확인 | `list_workspaces`로 연결된 프로젝트와 현재 권한을 알려 줘. | Chat | `1+` |
| 구조 파악 & 심층 검토 | `inspect_workspace`로 핵심 모듈을 파악하고, 인증 흐름에 보안 허점이 없는지 심층 검토해 줘. | Chat | `1+` |
| Git 변경 영향 분석 | `git` 도구로 `status`, `diff`, `impact`를 한 번에 확인하고 리스크를 짚어 줘. | Chat | `1+` |
| 다중 파일 기능 구현 | 로그인 폼에 이메일 검증을 추가하고 관련 테스트까지 수정한 뒤 `npm test` 통과까지 확인해 줘. | **Task** | `4` 또는 `3` |
| 안전한 롤백 | `status`(`kind: "checkpoints"`)로 방금 수정한 이력을 보고 `restore` 미리보기를 보여 줘. | Chat / Task | `2+` + `--checkpoint-dir` |
| UI 수정 + Visual QA 루프 | 헤더 반응형 깨짐을 고치고 `visual_qa`(`run`)로 Google Drive 캡처를 올려서 데스크톱·모바일 결과를 확인해 줘. | **Task** | Visual QA 설정 |

### 실전 사용 예시

#### 1) Chat 모드 · 코드베이스 심층 검토 & 설계 리뷰
```text
@future-worker
이 프로젝트에서 결제 웹훅 처리 흐름을 inspect_workspace와 search로 찾아서 end-to-end로 분석해 줘.
중복 처리(idempotency), 서명 검증, 예외 처리 관점에서 놓친 엣지 케이스가 있는지 심층 검토하고 개선안을 정리해 줘.
```

#### 2) Task 모드 · Claude Code / Antigravity 스타일 다중 파일 기능 구현 + 검증
```text
@future-worker
다크 모드 토글 기능을 구현해 줘.
1. 기존 테마/상태 관리 구조를 먼저 파악하고
2. 필요한 컴포넌트·스타일·설정 파일을 apply_patch로 수정한 뒤
3. npm run build와 npm test가 전부 통과할 때까지 고쳐 줘.
완료되면 변경 파일 요약과 테스트 결과를 알려 줘.
```

#### 3) Task 모드 · 프론트엔드 수정 → Google Drive Visual QA 자동 검증
```text
@future-worker
모바일 뷰포트에서 내비게이션 바가 가로로 넘치는 문제를 수정해 줘.
수정 후 npm run build를 확인하고, visual_qa(action='run')로 데스크톱/모바일 캡처를 Google Drive에 게시해서
가로 오버플로(runtimeAudit)가 0건인지 검증한 뒤 결과 링크를 공유해 줘.
```

#### 4) Task 모드 · 다중 저장소(`--workspace` 2개 이상) 비교 및 기능 포팅
```text
@future-worker
list_workspaces로 연결된 두 프로젝트를 확인하고,
원본 프로젝트의 검색 모듈 구현을 대상 프로젝트 구조에 맞게 포팅해 줘.
포팅 후 기존 테스트를 깨뜨리지 않는지 npm test로 검증하고 변경 내역을 정리해 줘.
```

---

## Google Drive 화면 검사 (Visual QA)

`--write --visual-qa`로 운영자가 승인한 프리셋을 실행하고, 결과를 Google Drive에 게시할 수 있습니다. 브라우저로 캡처하는 `builtin-web` 어댑터와 프로젝트 캡처 명령을 실행하는 `command` 어댑터를 지원합니다.

<p align="center">
  <img src="assets/visual-qa-loop.webp" alt="Autonomous UI Fix & Visual QA Loop" width="100%" />
</p>

### 설정

1. Future Worker 저장소에서 `npm ci && npm run build`를 실행합니다. `builtin-web`에 필요한 Chromium은 같은 위치에서 `npx playwright install chromium`으로 설치합니다.
2. Google Drive에 `future-worker` 폴더를 만들고 URL의 `/folders/` 뒤 ID를 복사합니다. rclone 1.67 이상을 설치하고 `rclone config --config "/절대/경로/rclone.conf"`로 `gdrive` 원격을 설정합니다. 설정 파일은 워크스페이스 외부에 두고 macOS에서는 `chmod 600`으로 보호합니다. [rclone 설치 안내](https://rclone.org/install/)
3. 아래 명령을 실행하면 `visual-qa-init`이 `~/.future-worker`에 Drive 바인딩과 데스크톱·모바일용 `builtin-web` 프리셋을 저장합니다. 출력에서 rclone, Playwright, Chromium, `sharp` 상태를 확인합니다.

```sh
npm start -- visual-qa-init --workspace "/절대/경로/프로젝트" \
  --remote gdrive:future-worker --folder-id "DRIVE_FOLDER_ID" \
  --rclone-config "/절대/경로/rclone.conf" --non-interactive

npm start -- serve --workspace "/절대/경로/프로젝트" --tailscale --write --visual-qa
```

이미 등록한 연결에서 Visual QA를 새로 켜려면 새 `--state-dir`로 Gemini 앱을 등록하세요. 기존 HTTPS 프록시(`--origin`)를 사용할 때는 Visual QA 설정과 분리된 OAuth용 `--state-dir`를 지정하세요. 샘플 사이트를 워크스페이스로 지정해 위 흐름을 확인할 수 있습니다. [화면 검사 예제](examples/visual-qa/)

### 결과 확인

`status`(`kind: "visual_qa_presets"`)로 승인된 프리셋을 조회한 다음, `visual_qa`(`action: "run"`)에 프리셋을 지정해 실행합니다. 기본 대기는 최대 25초입니다. 이후에도 실행 중이면 반환된 작업 ID로 `status`(`kind: "job"`)를 호출합니다. 완료 응답에는 클릭 가능한 Drive 폴더·개별 캡처 링크와 `Drive path`가 표시됩니다.

- `00-overview-<project>.webp`에서 모든 샷의 해상도, 변경 여부, 런타임 이슈를 한눈에 확인합니다.
- 변경 샷에 `diff-<shot>.webp` 링크가 있으면 열어 이전·현재 화면과 변경 픽셀을 비교합니다. `sharp`가 설치되어 있어야 요약과 비교 이미지를 생성할 수 있습니다.
- `runtimeAudit`의 콘솔 오류, 페이지 오류, 가로 오버플로를 확인합니다. Gemini에 픽셀 검수를 요청할 때는 Drive 파일 첨부 기능으로 요약이나 필요한 이미지를 추가하세요. 최근 게시 결과만 보려면 `status`(`kind: "visual_qa_latest"`)를 호출합니다.

---

## 터미널 CLI 및 기존 HTTPS 프록시 연결

### Tailscale 모드 (CLI)

```sh
npm ci && npm run build

# 단일 또는 다중 워크스페이스 실행
npm start -- serve \
  --workspace "/abs/path/project-a" \
  --workspace "/abs/path/project-b" \
  --tailscale --write --bash-safe \
  --checkpoint-dir "/abs/path/private-checkpoints"

# 두 번째 터미널에서 Gemini 등록
npm start -- enroll --tailscale --redirect-uri "PASTE_GEMINI_REDIRECT_URI"
```

### 기존 HTTPS 프록시로 연결

Cloudflare Tunnel, Caddy, Nginx 등으로 공개 HTTPS 주소의 모든 경로를 `http://127.0.0.1:8798`(기본 포트, `--port`로 변경 가능)으로 프록시하세요. 인증 헤더와 스트리밍 응답을 유지해야 합니다.

```sh
npm start -- serve --workspace "/abs/path/project" --origin https://worker.example.com --write --bash-safe
npm start -- enroll --origin https://worker.example.com --redirect-uri "PASTE_GEMINI_REDIRECT_URI"
```

---

## 고급 옵션 및 선택형 확장

모든 고급 확장은 **기본 비활성화(Opt-in)**이며, 워크스페이스와 OAuth 상태 디렉터리 외부에 보관된 비공개 설정 파일이 필요합니다.

| CLI 플래그 | 설명 |
| --- | --- |
| `--workspace PATH` *(반복 가능)* | 하나의 세션에 여러 로컬 프로젝트를 동시에 등록 |
| `--checkpoint-dir PATH` | 보호된 파일 수정 이력 저장 및 `status`(`checkpoints`), `checkpoint`(`restore`) 활성화 |
| `--skills-dir PATH` | 글로벌 공용 스킬 폴더 연결(예: `~/.agents/skills`). 자동 인식 없이 명시적 `load_skill` 호출 시에만 로드되며 핫 리로드·퍼지 매칭·`bash` `$FW_SKILLS_DIR` 주입을 지원 *(OAuth 재등록 불필요)* |
| `--skills-config PATH` | 워크스페이스별 커스텀 스킬 카탈로그 게시 (기본 번들: `skills/visual-qa/`, `skills/gemini-frontend-design/`) |
| `--diagnostics-log PATH` | 비밀정보가 제거된 JSONL 진단 로그 기록 (백엔드 Bearer 인증 `/healthz` 엔드포인트와 연동) |
| `--codex-debate-config PATH` | 독립 읽기 전용 Codex 리뷰(`codex_debate`, `get_codex_debate`, `cancel_codex_debate`) |
| `--codex-task-config PATH` | 로컬 Codex 구현 위임, 후보 diff 미리보기/적용, 전용 브랜치 Git 게시(`run_codex_task`, `apply_job_changes`, `git_publish`, `--write` 필요) |
| `--execution-config PATH` | 오프라인 격리 VM 검증 프리셋 및 리뷰 diff 적용(`run_validation_preset`, `apply_vm_review_diff`). 게스트 명령 실행(`run_workspace_command`)은 `--allow-guest-command` 추가 시 활성화 |

---

## 문제 해결

- **포트가 이미 사용 중입니다**: Serve/Funnel이 포트를 사용 중이면 기존 서비스를 보호하기 위해 실행을 중단합니다. 다른 기기에서 `443`을 쓰거나 `--funnel-port 8443` 등을 지정하세요.
- **Gemini에서 주소를 열 수 없습니다**: 새 Funnel 도메인의 공개 DNS 반영에 최대 10분이 걸릴 수 있습니다. 런처를 열어 둔 채 잠시 후 재시도하세요.
- **일회용 설정 키가 만료됐습니다**: 런처를 다시 시작하고 Gemini의 리디렉션 주소를 다시 입력해 새 Client ID/Secret으로 등록하세요.

---

## 보안 & 라이선스

- 상세한 보안 경계, OAuth 상태 격리, Visual QA 및 선택형 확장 보안 모델은 [SECURITY.md](SECURITY.md)를 참고하세요.
- **License**: [MIT](LICENSE)
