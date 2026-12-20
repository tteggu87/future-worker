import assert from "node:assert/strict";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { createGeminiGateway, enrollGemini } from "./gemini.mjs";
import { openPrivateState } from "./state.mjs";

const origin = "https://worker.example.test";
const target = origin + "/mcp";
const redirectUri = "https://client.example.test/callback";
const random = () => randomBytes(32).toString("base64url");

async function listen(server) {
  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  return server.address().port;
}

async function close(server) {
  await new Promise((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
}

test("OAuth requires consent and exact resource, and keeps revocable grants across a gateway restart", async () => {
  const stateDir = process.platform === "win32"
    ? path.join(process.env.LOCALAPPDATA, `FutureWorker-Test-${randomUUID()}`)
    : await mkdtemp(path.join(tmpdir(), "future-worker-oauth-test-"));
  const upstreamToken = random();
  const upstreamRequests = [];
  const upstream = createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    upstreamRequests.push({ path: req.url, headers: req.headers, body: Buffer.concat(chunks).toString() });
    const body = '{"ok":true}';
    res.writeHead(200, {
      "content-type": "application/json",
      "content-length": String(Buffer.byteLength(body)),
      "mcp-session-id": "not-for-public-proxy"
    });
    res.end(body);
  });
  const upstreamPort = await listen(upstream);
  let gateway, server, local;
  async function restart() {
    if (server) await close(server);
    gateway?.close();
    gateway = createGeminiGateway({ origin, stateDir, upstreamPort, upstreamToken, allowTestCallbacks: true });
    server = createServer(gateway.app);
    const port = await listen(server);
    local = "http://127.0.0.1:" + port;
  }
  const post = (route, body, headers = {}) => fetch(local + route, {
    method: "POST", body: new URLSearchParams(body), headers
  });
  const mcp = (token, headers = {}) => fetch(local + "/mcp", {
    method: "POST", body: '{"jsonrpc":"2.0","id":1,"method":"tools/list"}',
    headers: { "content-type": "application/json", ...(token ? { authorization: "Bearer " + token } : {}), ...headers }
  });
  try {
    openPrivateState(stateDir, { create: true });
    await restart();
    const denied = await mcp();
    assert.equal(denied.status, 401);
    assert.match(denied.headers.get("www-authenticate"), /oauth-protected-resource\/mcp/);
    await denied.body.cancel();
    assert.deepEqual(upstreamRequests, []);
    const protectedResource = await (await fetch(local + "/.well-known/oauth-protected-resource/mcp")).json();
    assert.equal(protectedResource.resource, target);
    assert.deepEqual(protectedResource.authorization_servers, [origin]);
    assert.equal((await fetch(local + "/oauth/authorize/other")).status, 404);
    for (let i = 0; i < 110; i++) {
      const unknownClient = await fetch(local + "/oauth/authorize?client_id=" + random());
      assert.equal(unknownClient.status, 400);
      await unknownClient.json();
    }

    const { clientId, clientSecret, setupKey, mcpUrl } = enrollGemini({ origin, stateDir, redirectUri, allowTestCallbacks: true });
    assert.equal(mcpUrl, target);
    const verifier = random();
    const state = random();
    const request = new URLSearchParams({
      response_type: "code", client_id: clientId, redirect_uri: redirectUri, resource: target,
      code_challenge: createHash("sha256").update(verifier).digest("base64url"), code_challenge_method: "S256", state
    });
    const wrong = new URLSearchParams(request);
    wrong.set("resource", origin + "/different");
    const invalidResource = await fetch(local + "/oauth/authorize?" + wrong, { redirect: "manual" });
    assert.equal(new URL(invalidResource.headers.get("location")).searchParams.get("error"), "invalid_target");
    const page = await fetch(local + "/oauth/authorize?" + request);
    assert.equal(page.status, 200);
    const ticket = (await page.text()).match(/name="ticket" value="([^"]+)"/)?.[1];
    assert.ok(ticket);
    assert.equal((await post("/oauth/consent", { ticket, key: setupKey }, { origin: "https://other.example.test" })).status, 403);
    assert.equal((await post("/oauth/consent", { ticket, key: random() }, { origin })).status, 403);
    const consent = await post("/oauth/consent", { ticket, key: setupKey }, { origin });
    assert.equal(consent.status, 200);
    const callback = new URL((await consent.text()).match(/href="([^"]+)"/)[1].replaceAll("&amp;", "&"));
    assert.equal(callback.origin + callback.pathname, redirectUri);
    assert.equal(callback.searchParams.get("state"), state);
    assert.equal((await post("/oauth/consent", { ticket, key: setupKey }, { origin })).status, 403);

    const credentials = { client_id: clientId, client_secret: clientSecret };
    const exchange = {
      ...credentials, grant_type: "authorization_code", redirect_uri: redirectUri,
      code: callback.searchParams.get("code"), code_verifier: verifier, resource: target
    };
    const wrongVerifier = await post("/oauth/token", { ...exchange, code_verifier: random() });
    assert.equal(wrongVerifier.status, 400);
    const exchanged = await post("/oauth/token", exchange);
    assert.equal(exchanged.status, 200, await exchanged.clone().text());
    const tokens = await exchanged.json();
    assert.match(tokens.access_token, /^[A-Za-z0-9_-]{43}$/);
    assert.equal((await post("/oauth/token", exchange)).status, 400);

    const ready = await mcp(tokens.access_token, { origin: "https://gemini.google.com", "mcp-session-id": "stale-session", "x-untrusted": "drop" });
    assert.deepEqual(await ready.json(), { ok: true });
    assert.equal(ready.headers.get("content-length"), String(Buffer.byteLength('{"ok":true}')));
    assert.equal(ready.headers.get("transfer-encoding"), null);
    assert.equal(ready.headers.get("mcp-session-id"), null);
    assert.equal(upstreamRequests.length, 1);
    assert.equal(upstreamRequests[0].path, "/mcp");
    assert.equal(upstreamRequests[0].headers.authorization, "Bearer " + upstreamToken);
    assert.equal(upstreamRequests[0].headers["mcp-session-id"], undefined);
    assert.equal(upstreamRequests[0].headers["x-untrusted"], undefined);
    assert.equal(JSON.parse(upstreamRequests[0].body).method, "tools/list");

    await restart();
    const persistent = await mcp(tokens.access_token);
    assert.equal(persistent.status, 200);
    await persistent.json();
    const basic = { authorization: "Basic " + Buffer.from(clientId + ":" + clientSecret).toString("base64") };
    const refresh = await post("/oauth/token", {
      grant_type: "refresh_token", refresh_token: tokens.refresh_token, resource: target
    }, basic);
    assert.equal(refresh.status, 200, await refresh.clone().text());
    const refreshed = await refresh.json();
    assert.equal(refreshed.refresh_token, tokens.refresh_token);
    const revoked = await post("/oauth/revoke", { token: tokens.refresh_token }, basic);
    assert.equal(revoked.status, 200);
    assert.equal((await mcp(tokens.access_token)).status, 401);
    assert.equal((await mcp(refreshed.access_token)).status, 401);
  } finally {
    if (gateway) gateway.close();
    if (server) await close(server);
    await close(upstream);
    await rm(stateDir, { recursive: true, force: true });
  }
});
