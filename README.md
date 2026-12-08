# Future Worker

[English](README.en.md) · [Gemini 연결](#gemini-웹에서-등록) · [사용 예시](#gemini-채팅에서-사용) · [Google Drive 화면 검사](#google-drive로-화면-검사)

Future Worker는 Gemini 웹을 로컬 프로젝트에 연결하고 화면 검사 결과를 Google Drive에 게시하는 도구입니다.

프로젝트 폴더 하나를 선택하면 Gemini에서 파일을 찾아 읽을 수 있습니다. 파일 수정과 Bash는 권한을 켜서 사용하세요. Drive 게시를 설정하면 데스크톱·모바일 캡처의 링크를 받을 수 있습니다.

## 설치

- **macOS 또는 Windows**, **Node.js 24 이상**이 필요합니다. Windows에서 Bash를 쓰려면 **Git for Windows**도 설치하세요.
- Gemini 웹 설정에 **Custom apps** 메뉴가 있는지 먼저 확인하세요. 현재 Google 안내 기준으로 미국의 만 18세 이상 개인 계정에서 활동 기록을 켠 경우 이용할 수 있습니다. [Gemini 이용 조건](https://support.google.com/gemini/answer/17209137?hl=en)
- 아래 단계대로 연결하려면 Future Worker를 실행할 컴퓨터에 **Tailscale**을 설치하고 로그인하세요. 이미 공개 HTTPS 프록시가 있다면 [직접 연결](#기존-https-프록시로-연결)도 가능합니다.

[최신 릴리스](https://github.com/tteggu87/future-worker/releases/latest)에서 **Source code (zip)**을 받아 압축을 풀거나 저장소를 복제하세요.

```sh
git clone https://github.com/tteggu87/future-worker.git && cd future-worker
```

<a id="connect-with-tailscale"></a>

## Tailscale로 연결

### 내 컴퓨터에서 실행

1. Tailscale 관리자 콘솔의 **DNS**에서 **MagicDNS**와 **HTTPS Certificates**를 켜세요. **Access controls**에서 이 기기에 **Funnel** 권한을 부여하세요. 권한을 직접 바꿀 수 없다면 tailnet 관리자에게 요청하세요. Funnel은 Gemini가 접속할 공개 HTTPS 주소를 만듭니다. Serve 주소는 tailnet 안에서만 열립니다. [Tailscale 설정 안내](https://tailscale.com/docs/features/tailscale-funnel#requirements-and-limitations)
2. macOS에서는 [Future Worker.command](Future%20Worker.command), Windows에서는 [Future Worker.bat](Future%20Worker.bat)를 여세요. 런처가 필요한 패키지를 설치하고 빌드합니다. Finder에서 파일을 열 수 없다면 압축을 푼 폴더에서 `bash "Future Worker.command"`를 실행하세요.
3. 프로젝트 폴더의 절대 경로를 붙여 넣거나 폴더를 터미널로 끌어오세요. 그런 다음 [작업 권한](#작업-권한)과 공개 포트를 고르세요. 처음에는 기본값인 **읽기 전용**과 **443번 포트**로 시작하세요.

### Gemini 웹에서 등록

1. **Gemini 웹**에서 **Settings → Connected Apps → Custom apps**를 여세요. **Connected Apps**가 바로 보이지 않으면 **Personal Intelligence** 아래를 확인하세요. 앱을 추가하는 칸에 런처의 **Gemini MCP URL**을 `/mcp`까지 복사해 넣으세요. [Gemini 앱 연결 안내](https://support.google.com/gemini/answer/17209137?hl=en)
2. **Advanced features → Show more**를 열고, Gemini에 표시된 **OAuth redirect URI**를 복사하세요. 그 주소를 런처의 **Paste the Gemini redirect URI** 질문에 붙여 넣고 `Enter`를 누르세요.
3. **런처**에 표시된 **Client ID**와 **Client secret**을 Gemini 설정의 같은 이름을 가진 칸에 넣으세요. Gemini에서 **Next**를 눌러 동의 화면으로 이동하세요.
4. 제목이 **Authorize Future Worker**인 화면에서 런처에 나온 **One-time setup key**를 입력하세요. 키를 받은 뒤 **10분 안에** **Authorize Gemini**를 누르고, 이어서 **Continue to Gemini**를 눌러 등록을 마치세요. 설정 키와 Client secret은 채팅에 붙여 넣지 마세요.

사용하는 동안 런처를 열어 두세요. `Ctrl+C`를 누르면 Future Worker와 이 런처가 띄운 Funnel이 종료됩니다. 같은 설정으로 다시 켤 때는 리디렉션 주소를 묻는 화면에서 `Enter`를 눌러 기존 등록을 사용하세요.

### 연결이 안 될 때

- **포트가 이미 사용 중입니다.** Serve나 Funnel이 해당 포트를 쓰고 있으면 런처는 시작을 멈춥니다. 기존 연결을 유지하려면 다른 기기에서 `443`을 쓰세요. Funnel은 `8443`, `10000`도 지원하지만 Gemini 연결은 해당 포트에서 아직 검증하지 않았습니다. [Funnel 포트](https://tailscale.com/docs/reference/tailscale-cli/funnel#use-https-and-http-servers)
- **Gemini에서 주소를 열 수 없습니다.** 새 Funnel 주소가 공개 DNS에 반영되기까지 최대 10분이 걸릴 수 있습니다. 런처를 켜 둔 채 다시 시도하세요. [DNS 반영 시간](https://tailscale.com/docs/features/tailscale-funnel#dns-propagation)
- **일회용 설정 키가 만료됐습니다.** 같은 설정으로 런처를 다시 열고 Gemini의 리디렉션 주소를 다시 넣으세요. 새 Client ID와 Client secret으로 Gemini 등록을 다시 시작하세요.

## Gemini 채팅에서 사용

런처를 켜 둔 상태에서 Gemini의 새 채팅을 열고, 입력창에 `@`를 쳐서 방금 등록한 앱을 선택하세요. 아래 예시에서 파일명과 명령은 내 프로젝트에 맞게 바꿔 쓰세요.

| 해볼 작업 | Gemini에 보낼 말 | 필요한 권한 |
| --- | --- | --- |
| 첫 연결 확인 | `list_workspaces`를 호출해서 연결된 프로젝트 이름과 켜진 권한을 알려 줘. | `1` 이상 |
| 파일 배치 읽기·구조 파악 | `inspect_workspace`로 프로젝트 구조를 분석하고 핵심 파일을 `read` 배치 모드로 읽어 줘. | `1` 이상 |
| Git 상태·영향 분석 | `git` 도구로 `status`, `diff`, `log`, `impact`를 확인해 줘. | `1` 이상 |
| 파일 수정 및 다중 패치 | `read`로 현재 SHA-256을 확인한 뒤 `apply_patch`로 여러 파일을 한 번에 고쳐 줘. | `2` 이상 |
| 안전한 롤백 | `checkpoint_list`로 최근 수정 이력을 보고 `checkpoint_restore` 미리보기를 실행해 줘. | `2` 이상 + `--checkpoint-dir` |
| 로컬 스크린샷 보기 | `screenshots/home.webp`를 `view_image`로 열어 줘. | `2` 이상 |
| Drive 화면 검사 | `run_visual_qa`를 호출하고 Google Drive에 저장한 캡처 링크를 보여 줘. | `3` + [화면 검사 설정](#google-drive로-화면-검사) 또는 `--visual-qa-full` |
| 허용된 검증·빌드 실행 | 프로젝트 폴더에서 `npm run build` 또는 `npm test`를 Bash로 실행해 줘. | `4` (Safe Bash) 또는 `3` (Full Bash) |

`list_workspaces`에 선택한 프로젝트 이름이 나오면 연결된 상태입니다. 여러 프로젝트를 동시에 연결하려면 `serve`에 `--workspace`를 여러 번 지정하고 `open_workspace`로 전환할 수 있습니다. 기존 파일을 편집할 때는 Gemini가 `read`로 파일의 현재 SHA-256을 가져온 뒤 `edit`, `write`, 또는 `apply_patch`에 넘겨야 합니다. 그 사이 파일이 바뀌었다면 다시 읽어 달라고 하세요.

## 작업 권한

| 권한 | Gemini에서 할 수 있는 일 |
| --- | --- |
| `1` 읽기 전용 (기본값) | 다중 워크스페이스 조회(`list_workspaces`/`open_workspace`), 배치·아웃라인 `read`, `search`, `inspect_workspace`, `git` 읽기, `load_skill` |
| `2` 편집과 이미지 | 파일 만들기·수정하기(`write`/`edit`/`apply_patch`), 체크포인트 롤백(`checkpoint_list`/`checkpoint_restore`), 이미지 검사(`view_image`/`inspect_image`) |
| `3` 편집, 이미지, Bash `full` | 셸 명령으로 빌드·테스트·스크린샷 캡처 실행 |
| `4` 편집, 이미지, Bash `safe` | 허용 목록(빌드·테스트·린트·타입체크 등) 명령만 안전하게 실행 (임의 셸 명령 차단) |

권한을 바꾸려면 기존 런처를 종료하세요. `npm start -- setup --state-dir "/절대/경로/새-인증-폴더"`로 시작해 새 권한을 고르고 Gemini에 다시 등록하세요. 인증 폴더는 프로젝트 밖에 두세요. Windows에서는 `%LOCALAPPDATA%` 바로 아래에 둡니다.

Bash는 내 컴퓨터의 실행 계정과 같은 파일·네트워크 권한으로 동작합니다. 작업 폴더 밖에도 접근할 수 있으므로 신뢰하는 프로젝트와 클라이언트에만 켜세요. [보안 및 권한 안내](SECURITY.md)

## Google Drive로 화면 검사

`run_visual_qa`는 승인한 빌드·캡처 스크립트를 실행하고, Google Drive에 업로드한 캡처의 링크를 돌려줍니다. `get_latest_visual_qa`는 마지막으로 게시한 결과를 불러옵니다. 처음에는 [화면 검사 예제](examples/visual-qa/)로 따라 해보세요.

1. **프로젝트를 준비하세요.** 예제 폴더라면 안내에 따라 패키지와 Chromium을 설치하세요. 자체 프로젝트를 연결하려면 캡처 스크립트가 `status`와 `shots`를 담은 JSON을 출력해야 합니다. 자세한 형식은 [예제의 출력 규격](examples/visual-qa/#capture-report)에서 확인하세요.
2. **설정 폴더를 만드세요.** Future Worker 저장소에서 `npm ci && npm run build`를 실행한 뒤 `npm start -- visual-qa-init`을 실행하세요. 화면에 `visual-qa.json`과 `rclone.conf`를 둘 절대 경로가 표시됩니다.
3. **Drive를 연결하세요.** 내 드라이브에 `future-worker` 폴더를 만들고, 폴더 주소의 `/folders/` 뒤에 있는 ID를 복사하세요. [rclone 1.67 이상](https://rclone.org/install/)을 설치한 뒤 아래 명령에서 `--config` 값을 2단계에 표시된 `rclone.conf` 경로로 바꿔 실행하세요. `gdrive`라는 원격 저장소를 만들고 종류로 **Google Drive**를 선택하세요. 폴더에 쓸 수 있는 계정으로 로그인하세요. [rclone Google Drive 설정](https://rclone.org/drive/)

   ```sh
   rclone config --config "/절대/경로/rclone.conf"
   ```

4. **검사 설정을 저장하세요.** 아래 내용을 2단계에 표시된 `visual-qa.json`으로 저장하세요. `folder_id`와 `config`를 실제 값으로 바꾸세요. Windows JSON에서는 경로의 `\`를 `\\`로 적습니다. macOS에서는 두 파일에 `chmod 600`을 적용하세요.

   ```json
   {
     "project": "example-app",
     "preset": "browser",
     "build_script": "build",
     "capture_script": "check:visual",
     "drive": {
       "remote": "gdrive:future-worker",
       "folder_id": "복사한_Drive_폴더_ID",
       "config": "/절대/경로/rclone.conf"
     }
   }
   ```

   같은 Drive 폴더의 같은 `project`·`preset`에는 Future Worker 인스턴스 하나만 연결하세요. 두 설정 파일은 같은 비공개 폴더에 보관하고, 이 폴더는 작업 프로젝트와 Gemini 인증 폴더 밖에 두세요.

5. **화면 검사를 켜고 Gemini에 등록하세요.** Future Worker를 실행 중이라면 해당 런처를 종료하세요. 저장소에서 아래 명령을 실행한 뒤 프로젝트와 **권한 `3`**을 고르고 [Gemini에 앱을 등록](#gemini-웹에서-등록)하세요. `--state-dir`에는 이전과 다른 인증 폴더를 지정하세요. Windows에서는 `%LOCALAPPDATA%` 바로 아래 폴더를 사용하세요. `serve`로 실행할 때도 `--visual-qa-config`를 지정할 수 있습니다.

   ```sh
   npm start -- setup --visual-qa-config "/절대/경로/visual-qa.json" --state-dir "/절대/경로/새-인증-폴더"
   ```

6. **Gemini에서 검사하고 결과를 여세요.** `serve`에서는 `--write --bash-full`을 붙여 화면 검사를 켜세요. Drive에 게시할 때는 `--images`가 필요하지 않습니다. 새 검사에는 새 `operation_id`를 쓰고, 같은 검사 요청을 다시 보내는 경우에는 같은 ID를 사용하세요.

   > `run_visual_qa`를 `operation_id`가 `home-review-001`인 작업으로 실행하고, Google Drive의 결과 폴더와 이미지 링크를 보여 줘.

   응답이 `running`이면 같은 `operation_id`로 `run_visual_qa`를 다시 호출하세요. 검사 진행 상태를 확인하다가 완료되면 Drive 링크를 받을 수 있습니다. `wait_ms`는 한 번의 응답을 기다릴 시간이며 `0`~`8000`밀리초로 지정할 수 있습니다. 검사는 Gemini와의 연결이 끊겨도 백그라운드에서 최대 90초간 진행됩니다. Future Worker를 다시 시작하면서 검사가 중단됐다면 같은 ID로 재시도하세요.

   나중에는 “`get_latest_visual_qa`로 최근 Drive 캡처를 보여 줘”라고 요청하세요. 링크를 열려면 Drive 폴더의 공유 권한이 필요합니다. Gemini에 화면 내용을 물어볼 때는 채팅의 **Add files → Add from Drive**에서 WebP를 첨부하거나, 링크에서 파일을 내려받아 채팅에 올리세요. [Gemini 파일 첨부 안내](https://support.google.com/gemini/answer/14903178)

### 로컬에서 화면 캡처하기 및 풀 Visual QA 엔진

예제의 [로컬 캡처 절차](examples/visual-qa/#local-screenshots)를 따르면 프로젝트에 저장된 WebP를 `view_image`로 열거나 Gemini 채팅에 직접 첨부할 수 있습니다.

`--visual-qa-full` 옵션을 켜면 디스크 기반 작업 큐(`list_workspace_jobs`, `get_workspace_job`, `cancel_workspace_job`), Playwright `builtin-web` / `command` 어댑터, WebP 정규화 및 픽셀 `diffRatio` 비교, 콘솔·페이지 오류 및 가로 오버플로 `runtimeAudit`, Google Drive 보관 정책까지 포함된 풀 Visual QA 엔진을 사용할 수 있습니다. `playwright`와 `sharp`는 선택적 의존성(`optionalDependencies`)으로 필요할 때 설치할 수 있습니다.

## 고급 옵션 (다중 워크스페이스 · 진단 · 선택형 확장)

`serve` 명령은 다음 추가 옵션을 지원합니다.

- **다중 워크스페이스**: `--workspace "/path/a" --workspace "/path/b"`처럼 반복 지정 가능
- **Safe Bash & 체크포인트**: `--write --bash-safe`, `--checkpoint-dir "/private/checkpoints"`
- **스킬 카탈로그 & 진단**: `--skills-config "/private/skills.json"`, `--diagnostics-log "/private/diag.jsonl"` (기본 번들 스킬: `skills/visual-qa/`, `skills/gemini-frontend-design/`). 백엔드 `/healthz` 엔드포인트는 Bearer 인증으로 상태·기능·작업 큐 현황을 반환합니다.
- **선택형 고급 확장 (기본 비활성화)**:
  - `--codex-debate-config PATH`: 독립 읽기 전용 Codex 리뷰(`codex_debate`, `get_codex_debate`, `cancel_codex_debate`)
  - `--codex-task-config PATH`: 로컬 Codex 구현 작업 위임 및 Git 게시(`run_codex_task`, `apply_job_changes`, `git_publish`, `--write` 필요)
  - `--execution-config PATH`: 오프라인 격리 VM 검증 프리셋·명령 실행 및 리뷰 diff 적용(`run_validation_preset`, `run_workspace_command`, `apply_vm_review_diff`)

## 터미널에서 연결

런처 없이 실행하려면 저장소 폴더에서 먼저 빌드하세요. 빌드한 뒤 `npm start -- setup`으로 런처와 같은 설정 화면을 열 수 있습니다.

```sh
npm ci && npm run build
```

Future Worker와 Funnel을 함께 시작하려면 아래 명령을 실행하세요. Windows에서는 `C:\Projects\my-project`처럼 절대 경로를 넣으세요.

```sh
npm start -- serve --workspace "/absolute/path/to/project" --tailscale
```

Gemini에 표시된 리디렉션 주소로 등록하려면 두 번째 터미널에서 아래 명령을 실행하세요.

```sh
npm start -- enroll --tailscale --redirect-uri "PASTE_GEMINI_REDIRECT_URI"
```

공개 포트를 바꿨다면 두 명령에 같은 `--funnel-port` 값을 넣으세요. 로컬 게이트웨이 포트 기본값은 `8798`이며, `serve --port`로 바꿀 수 있습니다. 파일 편집은 `--write`, 이미지 읽기는 `--images`, Bash `full`은 `--write --bash-full`로 켤 수 있습니다.

Funnel 인증 정보의 기본 경로는 macOS에서 `~/.future-worker-funnel`, Windows에서 `%LOCALAPPDATA%\FutureWorker-Funnel`입니다. 프로젝트 폴더, 공개 주소 또는 권한을 바꿀 때는 두 명령에 새 `--state-dir`를 지정하고 다시 등록하세요. 인증 폴더는 프로젝트 밖에 두세요. Windows에서는 `%LOCALAPPDATA%` 바로 아래에 둡니다.

### 기존 HTTPS 프록시로 연결

공개 HTTPS 주소의 모든 경로를 `http://127.0.0.1:8798`로 전달하세요. MCP와 OAuth에 필요한 인증 헤더와 스트리밍 응답이 프록시를 통과해야 합니다. [Cloudflare Tunnel 설정 예시](https://developers.cloudflare.com/tunnel/get-started/)

```sh
npm start -- serve --workspace "/absolute/path/to/project" --origin https://worker.example.com
```

예시 주소를 내 주소로 바꾸고 Gemini에는 그 뒤에 `/mcp`를 붙여 입력하세요. 리디렉션 주소를 복사한 뒤 두 번째 터미널에서 등록하세요.

```sh
npm start -- enroll --origin https://worker.example.com --redirect-uri "PASTE_GEMINI_REDIRECT_URI"
```

출력된 Client ID와 Client secret을 Gemini 설정에 넣고 [일회용 키로 동의 절차를 마치세요](#gemini-웹에서-등록).

이 방식의 인증 정보는 기본적으로 macOS의 `~/.future-worker` 또는 Windows의 `%LOCALAPPDATA%\FutureWorker`에 저장됩니다.

## 라이선스

[MIT](LICENSE)
