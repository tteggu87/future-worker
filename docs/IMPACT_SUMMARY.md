---
status: Active
source_of_truth: No
last_updated: 2027-01-01
superseded_by: N/A
---

# Impact Summary

## Changed

- **Reverse-proxy HTTP Keep-Alive alignment & Cloudflare single-ingress operational cutover**:
  - Exported a single `HTTP_SERVER_TIMEOUTS` contract (`keepAliveTimeout: 120_000`, `headersTimeout: 125_000`, `requestTimeout: 135_000`) from `src/http.ts` and shared it with the OAuth gateway listener in `bin/future-worker.mjs`, eliminating the 70s vs 90s idle keep-alive timeout inversion behind reverse proxies such as `cloudflared`.
  - Added regression coverage for the `HTTP_SERVER_TIMEOUTS` safety inequalities in `test/healthz-diagnostics.test.mjs`.
  - Documented and executed the macOS host operational cutover (`docs/plans/cloudflare-single-ingress-plan.ko.md`, marked `Completed`), unifying `FutureWorker-Aside` onto a single Cloudflare LaunchAgent (`https://fw.tteggu.cc/mcp`, `protocol: http2`) and archiving legacy Tailscale/duplicate CF state.

Changed paths (working tree over base commit `6d35837`):

- `bin/future-worker.mjs`
- `docs/CURRENT_STATE.md`
- `docs/IMPACT_SUMMARY.md`
- `docs/plans/README.md`
- `docs/plans/cloudflare-single-ingress-plan.ko.md`
- `docs/repo-map/ENTRYPOINTS.md`
- `docs/repo-map/SYMBOL_GRAPH.md`
- `src/http.ts`
- `test/healthz-diagnostics.test.mjs`
- `wiki/_meta/log.md`

## Checked Not Changed

- `bin/tailscale.mjs`, `bin/setup.mjs`, `gateway/*`, `package.json`, `package-lock.json`, and `SECURITY.md`: CLI `--tailscale` support, OAuth contract, dependencies, and security policies remain unchanged.

## Remaining Legacy

- Existing `checkpoint`, `visual_qa`, and `workspace_job` read actions remain supported for compatibility alongside `status`.
- Legacy `CODEXPRO_*` compatibility definitions remain intentionally supported via `src/compat.ts`.

## Remaining Drift

- None blocking; remaining structural follow-ups are tracked in [Roadmap](ROADMAP.md).

## New Terms Or Contracts

- `HTTP_SERVER_TIMEOUTS` exported from `src/http.ts` (`dist/http.js`): shared `{ keepAliveTimeout: 120_000, headersTimeout: 125_000, requestTimeout: 135_000 }` listener timeout contract for backend and gateway HTTP servers.

## Validator Summary

- Clean build and full `TZ=UTC npm test` (`rm -rf dist && TZ=UTC npm test`) passed **101/101** tests on macOS arm64 (Node.js v24.14.1), including `HTTP_SERVER_TIMEOUTS` regression verification.
- Repo Docs CLI checks (`repo_docs.py impact`, `repo_docs.py drift`, `repo_docs.py gate --gear full --finalize`, `repo_docs.py gate --verify-finalized`) passed with 0 errors and 0 warnings; receipt recorded in `state/repo_docs_finalize.json`.
