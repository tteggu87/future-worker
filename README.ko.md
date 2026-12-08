# Future Worker

[English](README.md) · [Gemini 연결](#gemini-웹에서-등록) · [사용 예시](#gemini-채팅에서-사용)

Future Worker는 Gemini 웹을 내 컴퓨터의 프로젝트 폴더 하나에 연결하는 도구입니다. Gemini에서 파일을 찾아 읽고, 권한을 켜면 파일 수정, Bash 실행, 스크린샷 확인까지 할 수 있습니다.

## 설치

- **macOS 또는 Windows**, **Node.js 24 이상**이 필요합니다. Windows에서 Bash를 쓰려면 **Git for Windows**도 설치하세요.
- Gemini 웹 설정에 **Custom apps** 메뉴가 있는지 먼저 확인하세요. 현재 Google 안내 기준으로 미국의 만 18세 이상 개인 계정에서 활동 기록을 켠 경우 이용할 수 있습니다. [Gemini 이용 조건](https://support.google.com/gemini/answer/17209137?hl=en)
- 아래 단계대로 연결하려면 Future Worker를 실행할 컴퓨터에 **Tailscale**을 설치하고 로그인하세요. 이미 공개 HTTPS 프록시가 있다면 [직접 연결](#기존-https-프록시로-연결)도 가능합니다.

[최신 릴리스](https://github.com/tteggu87/future-worker/releases/latest)에서 **Source code (zip)**을 받아 압축을 풀거나 저장소를 복제하세요.

```sh
git clone https://github.com/tteggu87/future-worker.git && cd future-worker
```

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

## Gemini 채팅에서 사용

런처를 켜 둔 상태에서 Gemini의 새 채팅을 열고, 입력창에 `@`를 쳐서 방금 등록한 앱을 선택하세요. 아래 예시에서 파일명과 명령은 내 프로젝트에 맞게 바꿔 쓰세요.

| 해볼 작업 | Gemini에 보낼 말 | 필요한 권한 |
| --- | --- | --- |
| 첫 연결 확인 | `list_workspaces`를 호출해서 연결된 프로젝트 이름과 켜진 권한을 알려 줘. | `1` 이상 |
| 파일 읽기 | 프로젝트에서 `README.md`를 찾아 읽고, 실행 방법만 정리해 줘. | `1` 이상 |
| 파일 수정 | `README.md`를 먼저 읽고 첫 문단만 더 짧게 고쳐 줘. 수정한 부분을 보여 줘. | `2` 이상 |
| 스크린샷 보기 | `screenshots/home.webp`를 `view_image`로 열어 줘. | `2` 이상 |
| 로컬 빌드 | 프로젝트 폴더에서 `npm run build`를 Bash로 실행해 줘. 실패하면 오류와 관련 파일을 알려 줘. | `3` |

`list_workspaces`에 선택한 프로젝트 이름이 나오면 연결된 상태입니다. 먼저 읽기 예시를 써보세요. 기존 파일을 편집할 때는 Gemini가 `read`로 파일의 현재 SHA-256을 가져온 뒤 `edit`에 넘겨야 합니다. 그 사이 파일이 바뀌었다면 다시 읽어 달라고 하세요.

## 작업 권한

| 권한 | Gemini에서 할 수 있는 일 |
| --- | --- |
| `1` 읽기 전용 (기본값) | 폴더 구조 보기, 파일 검색, 내용 읽기 |
| `2` 편집과 이미지 | 파일 만들기·수정하기, 스크린샷 읽기 |
| `3` 편집, 이미지, Bash `full` | 셸 명령으로 빌드·테스트·스크린샷 캡처 실행 |

Bash는 내 컴퓨터의 실행 계정과 같은 파일·네트워크 권한으로 동작합니다. 작업 폴더 밖에도 접근할 수 있으므로 신뢰하는 프로젝트와 클라이언트에만 켜세요. [보안 및 권한 안내](SECURITY.md)

### 로컬에서 화면 캡처하기

이 예제는 Bash에서 Playwright를 실행해 프로젝트 안에 스크린샷을 저장합니다. Future Worker에는 Google Drive 자동 업로드나 Drive에서 최신 검사 결과를 불러오는 기능이 없습니다.

1. [로컬 스크린샷 예제](examples/visual-qa/) 안내에 따라 예제 폴더에 Playwright와 Chromium을 설치하세요.
2. 예제 폴더를 프로젝트로 연결하고 런처에서 권한 `3`을 고르세요.
3. Gemini에서 앱을 선택한 뒤 이렇게 요청하세요.

   > `npm run build`와 `npm run check:visual`을 Bash에서 순서대로 따로 실행해 줘. 결과의 `shots[].path`에 나온 데스크톱과 모바일 캡처를 `view_image`로 열고, 화면에서 발견한 문제를 알려 줘.

Gemini에 이미지가 보이지 않으면 `qa-shots/`에 생성된 WebP 두 장을 채팅에 직접 첨부하세요.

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

이 방식의 인증 정보는 기본적으로 macOS의 `~/.future-worker` 또는 Windows의 `%LOCALAPPDATA%\FutureWorker`에 저장됩니다.

## 라이선스

[MIT](LICENSE)
