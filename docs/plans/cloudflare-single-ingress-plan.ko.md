---
status: Completed
source_of_truth: No
last_updated: 2027-01-01
superseded_by: N/A
---

# Future Worker Cloudflare 단일 인그레스 통합 및 Keep-Alive 정합화 상세 구현 계획

## 1. 배경 및 진단 요약

현재 호스트(macOS arm64)에서 Future Worker는 Tailscale Funnel(`:8799`, `local.futureworker.aside.demo443`)과 Cloudflare Tunnel(`:8800`, `local.futureworker.aside.cf`) 두 인스턴스가 병행 운영되고 있다. 실측과 로그 분석을 통해 다음 3가지 구조적 문제를 확인했다.

1. **Keep-Alive 타임아웃 역전 (`70s < 90s`)**:
   - `~/.cloudflared/config.yml`의 `originRequest.keepAliveTimeout`은 `90s`인 반면, Future Worker의 게이트웨이(`bin/future-worker.mjs`)와 백엔드(`src/http.ts`)의 Node.js HTTP 서버 `keepAliveTimeout`은 `70_000`ms(70초)로 설정되어 있다.
   - 70~90초 유휴 구간에서 Node.js가 소켓을 먼저 종료하면서 `cloudflared`가 stale connection에 요청을 전달해 재연결 지연을 유발한다. (동일 터널을 쓰는 DuckCrab은 `server.keepAliveTimeout = 120_000`으로 설정되어 이 문제가 발생하지 않음.)
2. **`cloudflared` QUIC(`protocol: auto`) 유휴 끊김**:
   - `cloudflared-macmini-edge.stderr.log`에 `timeout: no recent network activity`로 QUIC 스트림이 반복 종료·재협상되는 현상이 누적되고 있다.
3. **이중 운영으로 인한 상태 복제 및 락 충돌**:
   - `FutureWorker-Aside` 아래 `home`/`home-cf`, `manager`/`manager-cf`, `oauth-projects`/`oauth-cf`, `serve-projects`/`serve-projects-cf`가 이중화되어 있고, `service-cf.err`에 Visual QA 및 Codex Debate 상태 락 충돌 로그가 남아 있다.
   - `Manager.swift`는 `manage.mjs` JSON 출력만 소비하며 Tailscale/포트 하드코딩이 없는 반면, `manage.mjs`와 `controls/*.command`만 Tailscale(`demo443`, `:8799`, `ts/start`, `bin443`)에 결합되어 있다.

## 2. 목표 아키텍처 (단일화)

| 계층 | 변경 전 (이중 운영) | 변경 후 (Cloudflare 단일화) |
| --- | --- | --- |
| **HTTP Keep-Alive 계약** | `70_000` / `75_000` / `135_000` ms (이중 하드코딩) | `HTTP_SERVER_TIMEOUTS` 단일 상수 (`120_000` / `125_000` / `135_000` ms) |
| **외부 터널 전송** | `cloudflared` (`protocol: auto` / QUIC) + 전용 `tailscaled` | `cloudflared` (`macmini-edge`, `protocol: http2`) 단독 |
| **Future Worker 프로세스** | `demo443(:8799)` + `tailscale funnel` + `aside.cf(:8800)` | `local.futureworker.aside.cf(:8800)` 단일 LaunchAgent |
| **운영 상태 디렉토리** | `home`/`home-cf`, `manager`/`manager-cf`, `oauth-projects`/`oauth-cf` | `home`, `manager`, `oauth-cf` 단일 세트 (`serve-projects` 1개) |
| **Gemini OAuth 연동** | `oauth-cf` + `oauth-projects` 병행 | 기존 `oauth-cf` 유지 (`codexDebate`는 `fixedSettings` 제외라 재연동 불필요) |
| **Future Worker Manager 앱** | `manage.mjs` Tailscale 하드코딩 | `manage.mjs`를 `fw.tteggu.cc(:8800)` 단일 관리로 단순화 (`Manager.swift` 무수정) |

> **비범위 (Non-goal)**: 오픈소스 CLI(`bin/future-worker.mjs`, `bin/tailscale.mjs`, `bin/setup.mjs`)의 `--tailscale` 지원 자체는 제거하지 않는다. 코드 변경은 프록시 호환성(`HTTP_SERVER_TIMEOUTS`) 개선으로 한정하고, 인그레스 단일화는 호스트 운영층(`FutureWorker-Aside`, `~/.cloudflared/config.yml`)에서 완결한다.
>
> **완료 요약 (2027-01-01)**: Phase 1–4 전체 완료. `src/http.ts`·`bin/future-worker.mjs`에 `HTTP_SERVER_TIMEOUTS` (`120_000`/`125_000`/`135_000` ms) 단일 상수 적용 및 회귀 테스트 추가(`TZ=UTC npm test` 101/101 통과), `FutureWorker-Aside/runtime` 백업·동기화(`diff -rq` 0건), `~/.cloudflared/config.yml` `protocol: http2` 전환(`macmini-edge` 4개 커넥션 `protocol=http2` 등록), `FutureWorker-Aside` 단일 LaunchAgent(`local.futureworker.aside.cf`, `:8800`, `https://fw.tteggu.cc/mcp`) 컷오버 완료, `demo443`·`aside.tailscale` 종료 및 레거시 파일 아카이브(`retired-tailscale-20270101-125043`) 완료.

---

## 3. 단계별 구현 계획

### Phase 1 · 앱 코드 Keep-Alive 정합화 및 단위 테스트
1. **`src/http.ts`**:
   - `HTTP_SERVER_TIMEOUTS = { keepAliveTimeout: 120_000, headersTimeout: 125_000, requestTimeout: 135_000 } as const`를 단일 진실 공급원으로 export하고 `createServer(HTTP_SERVER_TIMEOUTS, app)`에 적용한다.
2. **`bin/future-worker.mjs`**:
   - `../dist/http.js`에서 `HTTP_SERVER_TIMEOUTS`를 함께 import하여 게이트웨이 `createServer(HTTP_SERVER_TIMEOUTS, ...)`에 동일 적용한다.
3. **`test/healthz-diagnostics.test.mjs`**:
   - `HTTP_SERVER_TIMEOUTS`의 리버스 프록시 안전 부등식(`keepAliveTimeout >= 120_000`, `headersTimeout > keepAliveTimeout`, `requestTimeout > headersTimeout`) 검증 테스트를 추가한다.
4. **검증**: `TZ=UTC npm test` 전체 통과 확인.

### Phase 2 · 운영 런타임 동기화 및 `cloudflared` HTTP/2 전환
1. **런타임 백업 및 동기화**:
   - `$ASIDE/release-backup-<timestamp>`에 기존 `runtime/{bin,src,dist,skills}`를 백업한 뒤 `rsync -a --delete`로 동기화하고 `diff -rq` 0건을 검증한다.
2. **`~/.cloudflared/config.yml` 전환**:
   - 원본을 `~/.cloudflared/config.yml.bak-<timestamp>`로 백업 후 `protocol: auto` → `protocol: http2`로 변경한다.
   - `launchctl kickstart -k gui/$(id -u)/com.hoyasung.cloudflared.macmini-edge`로 재기동하고 `cloudflared-macmini-edge.stderr.log`에서 `protocol=http2` 등록 및 `duckcrab.tteggu.cc`/`fw.tteggu.cc` 정상 응답을 확인한다.
3. **사전 검증**:
   - 현재 실행 중인 `local.futureworker.aside.cf`를 새 런타임으로 1회 재기동한 뒤, `[Future Worker Cloudflare]` MCP 엔드포인트 응답을 확인한다.

### Phase 3 · `FutureWorker-Aside` 운영층 Cloudflare 단일화 및 무중단 컷오버
1. **백업 스냅샷 생성**:
   - `$ASIDE/ingress-migration-backup-<timestamp>`에 `manage.mjs`, `settings.json`, `serve-projects`, `serve-projects-cf`, `projects/serve.template`, `controls/`, `~/Library/LaunchAgents/local.futureworker.aside.cf.plist`를 보존한다.
2. **단일 운영 파일 구성**:
   - **`projects/serve.template`**: `FUTURE_WORKER_HOME="$D/home"`, `bin443` 제거, `$D/manager/.update-workspaces-once` 존재 시 1회성 `--update-workspaces` 전달 후 삭제.
   - **`manager/manage.mjs`**:
     - `origin = 'https://fw.tteggu.cc'`, `port = 8800`, `label = 'local.futureworker.aside.cf'`, `cfLabel = 'com.hoyasung.cloudflared.macmini-edge'`.
     - 상태 정규식 `/^oauth-(projects|cf|[a-f0-9-]{36})$/` 허용.
     - `ready()`: `started()` + `cloudflared` 기동 여부 + `http://127.0.0.1:8800/.well-known/oauth-protected-resource/mcp`의 `resource === url` 확인 (Tailscale 폴링 코드 전면 제거).
     - `install(c)`: `serve-projects` 단일 생성 (`--origin https://fw.tteggu.cc --port 8800 --state-dir "$D/<state>" --diagnostics-log "$D/logs/events-cf.jsonl"`, `--codex-debate-config "$D/manager/codex-debate.json"`).
     - `stop()`: `launchctl bootout gui/<uid>/local.futureworker.aside.cf` (fallback `launchctl remove`) 및 PID/포트 종료 대기.
   - **`manager/settings.json`**: `current.state`를 `"oauth-cf"`로 전환하고 origin이 다른 구 `previous` 항목 제거.
   - **`controls/Start.command`**: `cloudflared` 확인 → 필요 시 `.update-workspaces-once` 마커 생성 → `local.futureworker.aside.cf` `bootstrap`/`kickstart -k` → 로컬 `:8800` 및 `https://fw.tteggu.cc/.well-known/oauth-protected-resource/mcp` 검증.
   - **`controls/Stop.command`**: `local.futureworker.aside.cf` `bootout` 및 종료 대기.
   - **`controls/Enroll.command`**: `--origin https://fw.tteggu.cc`로 갱신.
   - **`~/Library/LaunchAgents/local.futureworker.aside.cf.plist`**: `ProgramArguments`를 `$D/serve-projects`로 통합 (`KeepAlive: true`, `RunAtLoad: true` 유지).
3. **자동 롤백 포함 원샷 컷오버**:
   - `demo443`과 `aside.cf`가 `home`/`manager` 락을 동시에 잡지 않도록, 컷오버 스크립트를 `launchctl submit -l local.futureworker.aside.cutover`로 제출한다.
   - 순서: `sleep 1` → `demo443` 및 `aside.tailscale` 종료 → `aside.cf` `bootout` → 새 plist·`serve-projects`·`manage.mjs`·`settings.json` 원자적 배치 → `Start.command` 실행 및 `manage.mjs status` 검증 → 실패 시 백업에서 자동 롤백.

### Phase 4 · 레거시 아카이브 정리, 실측 검증 및 문서 마감
1. `[Future Worker Cloudflare]` MCP 도구를 통해 새 단일 인스턴스에서 직접 검증 수행:
   - `last-cutover.log`, `manage.mjs status`, `launchctl list` 확인 (`demo443`·`aside.tailscale` 부재, `aside.cf`·`cloudflared` 단독 가동).
   - `local-cf-8800`, `fw.tteggu.cc`, `duckcrab.tteggu.cc` 신규 연결 및 Keep-Alive RTT 실측.
   - `serve-projects-cf`, `home-cf`, `manager-cf`, `oauth-projects`, `ts`, `bin443`를 `$ASIDE/retired-tailscale-<timestamp>/`로 아카이브 이동하여 운영 루트 단일화 완료.
   - `launchctl remove local.futureworker.aside.cutover`로 일회성 잡 정리.
2. **문서 마감 및 게이트 검증**:
   - 본 계획 문서를 `status: Completed`로 전환하고 `docs/plans/README.md`, `docs/CURRENT_STATE.md`, `docs/IMPACT_SUMMARY.md`, `wiki/_meta/log.md`를 갱신한다.
   - `repo_docs.py impact`, `repo_docs.py drift`, `repo_docs.py gate --gear full --finalize`, `repo_docs.py gate --verify-finalized` 0 errors / 0 warnings 통과 확인.

---

## 4. 최종 검증 기록 (2027-01-01)

- **단위·통합 테스트**: `rm -rf dist && TZ=UTC npm test` **101/101 통과** (macOS arm64, Node.js v24.14.1), `HTTP_SERVER_TIMEOUTS` 부등식 회귀 테스트 포함.
- **런타임 동기화**: `FutureWorker-Aside/runtime` 동기화 후 `diff -rq` (`bin`, `src`, `dist`, `skills`, `gateway`) 0건, 백업 `release-backup-20270101-124016` 및 `ingress-migration-backup-20270101-124127` 보존.
- **단일 인그레스 가동**: `launchctl list` 기준 `com.hoyasung.cloudflared.macmini-edge` (`protocol=http2`, `1xicn05`/`2xicn06`/`1xicn07`) + `local.futureworker.aside.cf` (`:8800`) 단독 실행, `manage.mjs status` `ok: true, running: true, registered: true, url: "https://fw.tteggu.cc/mcp"`.
- **레거시 정리**: `serve-projects-cf`, `home-cf`, `manager-cf`, `oauth-projects`, `ts`, `bin443`를 `retired-tailscale-20270101-125043`로 아카이브 완료, 일회성 `local.futureworker.aside.cutover` 잡 해제 완료.
- **전환 후 실측 RTT**: `local-cf-8800` Keep-Alive `0.2~0.3 ms`, `fw.tteggu.cc` 신규 연결 `290~301 ms` / Keep-Alive `101~110 ms`, `duckcrab.tteggu.cc` 신규 연결 `290~351 ms` / Keep-Alive `98~112 ms`.
