import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import http from "node:http";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import express from "express";
import { authorizationHandler } from "@modelcontextprotocol/sdk/server/auth/handlers/authorize.js";
import { tokenHandler } from "@modelcontextprotocol/sdk/server/auth/handlers/token.js";
import { revocationHandler } from "@modelcontextprotocol/sdk/server/auth/handlers/revoke.js";
import { InvalidGrantError, InvalidScopeError, InvalidTargetError } from "@modelcontextprotocol/sdk/server/auth/errors.js";
import { openPrivateState } from "./state.mjs";

const resourcePath = "/mcp";
const metadataPath = "/.well-known/oauth-protected-resource/mcp";
const scope = "mcp";
const accessLifetime = 3600;
const refreshLifetime = 30 * 86400;
const streamGrace = 60;
const secretFormat = /^[A-Za-z0-9_-]{43}$/;
const maxBody = 2 * 1024 * 1024;
const random = () => randomBytes(32).toString("base64url");
const digest = value => createHash("sha256").update(value).digest("base64url");
const matches = (left, right) => typeof left === "string" && typeof right === "string" &&
  timingSafeEqual(Buffer.from(digest(left)), Buffer.from(digest(right)));

function checkOrigin(origin) {
  const url = new URL(origin);
  if (url.protocol !== "https:" || url.origin !== origin) throw new Error("Expected an HTTPS origin without a path");
}

function validCallback(value, allowTestCallbacks) {
  try {
    const url = new URL(value);
    if (url.href !== value || url.search || url.hash || url.username || url.password) return false;
    if (allowTestCallbacks && url.origin === "https://client.example.test") return true;
    return url.origin === "https://oauth-redirect.googleusercontent.com" && /^\/(r|a)\/[A-Za-z0-9._~/-]{1,260}$/.test(url.pathname);
  } catch { return false; }
}

function clientDirectory(state) {
  const clients = path.join(state.root, "clients");
  state.makeDirectory(clients);
  return clients;
}

function readPrivateJson(state, filename) {
  const text = state.readText(filename);
  if (Buffer.byteLength(text) > 8192) throw new Error("OAuth state file is too large");
  return JSON.parse(text);
}

export function enrollGemini({ origin, stateDir, redirectUri, allowTestCallbacks = false, privateState }) {
  checkOrigin(origin);
  if (!validCallback(redirectUri, allowTestCallbacks)) throw new Error("Expected the exact Gemini OAuth redirect URL");
  const state = privateState ?? openPrivateState(stateDir);
  const clients = clientDirectory(state);
  const clientId = random(), clientSecret = random(), setupKey = random();
  const filename = path.join(clients, clientId + ".json");
  const enrollment = path.join(clients, clientId + ".enroll.json");
  state.writeTextExclusive(enrollment, JSON.stringify({
    keyHash: digest(setupKey), until: Math.floor(Date.now() / 1000) + 600
  }));
  try {
    state.writeTextExclusive(filename, JSON.stringify({ id: clientId, secret: clientSecret, redirectUri, origin }));
  } catch (error) {
    state.removeFile(enrollment);
    throw error;
  }
  return { clientId, clientSecret, setupKey, mcpUrl: origin + resourcePath };
}

function openDatabase(state) {
  const filename = path.join(state.root, "oauth.sqlite");
  state.prepareDatabase(filename);
  const database = new DatabaseSync(filename);
  try {
    database.exec(`PRAGMA busy_timeout=5000;
      CREATE TABLE IF NOT EXISTS states (id TEXT PRIMARY KEY, kind TEXT NOT NULL, until INTEGER NOT NULL, payload TEXT NOT NULL);
      CREATE INDEX IF NOT EXISTS states_until ON states(until);`);
    return database;
  } catch (error) {
    database.close();
    throw error;
  }
}

function selectHeaders(headers, names) {
  const hopByHop = new Set(String(headers.connection ?? "").toLowerCase().split(",").map(value => value.trim()));
  return Object.fromEntries(names.filter(name => headers[name] !== undefined && !hopByHop.has(name)).map(name => [name, headers[name]]));
}

function normalizeBasic(req, res, next) {
  if (!req.headers.authorization) return next();
  try {
    const encoded = req.headers.authorization.match(/^Basic ([A-Za-z0-9+/=]+)$/i)?.[1];
    if (!encoded || encoded.length > 1024 || !req.body ||
      req.body.client_id !== undefined || req.body.client_secret !== undefined) throw new Error();
    const raw = Buffer.from(encoded, "base64").toString("utf8");
    const separator = raw.indexOf(":");
    if (separator < 1) throw new Error();
    const decode = value => decodeURIComponent(value.replace(/\+/g, " "));
    req.body.client_id = decode(raw.slice(0, separator));
    req.body.client_secret = decode(raw.slice(separator + 1));
    delete req.headers.authorization;
    next();
  } catch { res.status(401).json({ error: "invalid_client" }); }
}

export function createGeminiGateway({ origin, stateDir, upstreamPort, upstreamToken, allowTestCallbacks = false, privateState }) {
  checkOrigin(origin);
  if (!Number.isInteger(upstreamPort) || upstreamPort < 1 || upstreamPort > 65535 ||
    typeof upstreamToken !== "string" || !/^[A-Za-z0-9._~+/=-]{24,1024}$/.test(upstreamToken)) throw new Error("Invalid local MCP upstream");
  const state = privateState ?? openPrivateState(stateDir);
  const clients = clientDirectory(state);
  const target = origin + resourcePath;
  const database = openDatabase(state);
  const clock = () => Math.floor(Date.now() / 1000);
  const insert = database.prepare("INSERT INTO states VALUES (?, ?, ?, ?)");
  const select = database.prepare("SELECT until, payload FROM states WHERE id=? AND kind=? AND until>?");
  const remove = database.prepare("DELETE FROM states WHERE id=?");
  const renew = database.prepare("UPDATE states SET until=? WHERE id=? AND kind='refresh' AND until>?");
  const expire = database.prepare("DELETE FROM states WHERE until<=? AND (kind<>'access' OR until<=?)");
  const revoke = database.prepare("DELETE FROM states WHERE kind IN ('access','refresh') AND json_extract(payload,'$.grant')=?");
  const failures = new Map();
  const streams = new Set();
  const upstreamAgent = new http.Agent({ keepAlive: true, keepAliveMsecs: 30_000, maxSockets: 128, maxFreeSockets: 16 });
  const enrollmentFile = id => path.join(clients, id + ".enroll.json");

  function clientConfig(id) {
    if (typeof id !== "string" || !secretFormat.test(id)) return;
    try {
      const client = readPrivateJson(state, path.join(clients, id + ".json"));
      if (client.id === id && client.origin === origin && typeof client.secret === "string" &&
        secretFormat.test(client.secret) && validCallback(client.redirectUri, allowTestCallbacks)) return client;
    } catch { /* No usable client registration. */ }
  }
  function put(kind, value, lifetime) {
    const key = random();
    insert.run(digest(key), kind, clock() + lifetime, JSON.stringify(value));
    return key;
  }
  function get(kind, key, clientId, validAfter = clock()) {
    if (typeof key !== "string" || !secretFormat.test(key)) return;
    const row = select.get(digest(key), kind, validAfter);
    if (!row) return;
    const value = JSON.parse(row.payload);
    if (value.resource !== target || (clientId && value.client !== clientId) || !clientConfig(value.client)) return;
    return { value, until: row.until };
  }
  const consume = key => remove.run(digest(key)).changes === 1;
  function transaction(write) {
    database.exec("BEGIN IMMEDIATE");
    try {
      const result = write();
      database.exec("COMMIT");
      return result;
    } catch (error) {
      database.exec("ROLLBACK");
      throw error;
    }
  }
  function bind(resource, scopes = []) {
    if (resource?.href !== target) throw new InvalidTargetError("Expected the exact Future Worker MCP URL");
    if (scopes.some(value => value && value !== scope)) throw new InvalidScopeError("Unsupported scope");
  }
  function access(binding, refreshToken) {
    return {
      access_token: put("access", binding, accessLifetime), token_type: "Bearer",
      expires_in: accessLifetime, refresh_token: refreshToken, scope
    };
  }
  function stopStream(stream) {
    if (!streams.delete(stream)) return;
    stream.response.destroy();
    stream.request.destroy();
  }

  const provider = {
    clientsStore: {
      async getClient(id) {
        const client = clientConfig(id);
        if (client) return {
          client_id: client.id, client_secret: client.secret, redirect_uris: [client.redirectUri],
          token_endpoint_auth_method: "client_secret_post",
          grant_types: ["authorization_code", "refresh_token"], response_types: ["code"]
        };
      }
    },
    async authorize(client, params, res) {
      const registration = clientConfig(client.client_id);
      if (!registration) throw new InvalidGrantError("Invalid client");
      bind(params.resource, params.scopes);
      if (params.redirectUri !== registration.redirectUri || !secretFormat.test(params.codeChallenge) ||
        !params.state || params.state.length > 2048) throw new InvalidGrantError("Invalid consent request");
      try {
        const enrollment = readPrivateJson(state, enrollmentFile(client.client_id));
        if (!secretFormat.test(enrollment.keyHash) || !Number.isInteger(enrollment.until) || enrollment.until <= clock()) return res.sendStatus(403);
      } catch { return res.sendStatus(403); }
      const ticket = put("consent", {
        client: client.client_id, resource: target, challenge: params.codeChallenge,
        redirect: registration.redirectUri, state: params.state
      }, 300);
      res.set("Referrer-Policy", "same-origin");
      res.set("Content-Security-Policy", "default-src 'none'; form-action 'self'; frame-ancestors 'none'; base-uri 'none'");
      return res.type("html").send(`<!doctype html><html lang="en"><meta charset="utf-8"><title>Authorize Future Worker</title><h1>Authorize Future Worker</h1><p>Continue if you started this Gemini setup.</p><form method="post" action="/oauth/consent" autocomplete="off"><input type="hidden" name="ticket" value="${ticket}"><label>One-time setup key <input type="password" name="key" autocomplete="off" required></label> <button type="submit">Authorize Gemini</button></form></html>`);
    },
    async challengeForAuthorizationCode(client, code) {
      const row = get("code", code, client.client_id)?.value;
      if (!row) throw new InvalidGrantError("Invalid authorization code");
      return row.challenge;
    },
    async exchangeAuthorizationCode(client, code, _verifier, redirectUri, resource) {
      return transaction(() => {
        const registration = clientConfig(client.client_id);
        const row = get("code", code, client.client_id)?.value;
        if (!registration || !row || redirectUri !== registration.redirectUri || row.redirect !== redirectUri) {
          throw new InvalidGrantError("Invalid authorization code");
        }
        bind(resource);
        if (!consume(code)) throw new InvalidGrantError("Invalid authorization code");
        const binding = { grant: random(), client: client.client_id, resource: target };
        return access(binding, put("refresh", binding, refreshLifetime));
      });
    },
    async exchangeRefreshToken(client, token, scopes, resource) {
      // Minting and renewal share the revocation transaction boundary.
      return transaction(() => {
        const binding = get("refresh", token, client.client_id)?.value;
        if (!binding) throw new InvalidGrantError("Invalid refresh token");
        bind(resource, scopes);
        const timestamp = clock();
        if (renew.run(timestamp + refreshLifetime, digest(token), timestamp).changes !== 1) throw new InvalidGrantError("Invalid refresh token");
        // Google Persistent Linking reuses the refresh token issued for a confidential client.
        return access(binding, token);
      });
    },
    async revokeToken(client, { token }) {
      const grant = transaction(() => {
        const state = get("refresh", token, client.client_id) ??
          get("access", token, client.client_id, clock() - streamGrace);
        if (!state) return;
        revoke.run(state.value.grant);
        return state.value.grant;
      });
      if (grant) for (const stream of streams) if (stream.grant === grant) stopStream(stream);
    }
  };

  const app = express();
  app.disable("x-powered-by");
  app.enable("case sensitive routing");
  app.enable("strict routing");
  app.use((_req, res, next) => {
    res.set({ "Cache-Control": "no-store", "Referrer-Policy": "no-referrer", "X-Content-Type-Options": "nosniff", "X-Frame-Options": "DENY" });
    next();
  });
  app.get("/.well-known/oauth-authorization-server", (_req, res) => res.json({
    issuer: origin, authorization_endpoint: origin + "/oauth/authorize",
    token_endpoint: origin + "/oauth/token", revocation_endpoint: origin + "/oauth/revoke",
    response_types_supported: ["code"], grant_types_supported: ["authorization_code", "refresh_token"],
    code_challenge_methods_supported: ["S256"], scopes_supported: [scope],
    token_endpoint_auth_methods_supported: ["client_secret_post", "client_secret_basic"],
    revocation_endpoint_auth_methods_supported: ["client_secret_post", "client_secret_basic"]
  }));
  app.get(metadataPath, (_req, res) => res.json({
    resource: target, authorization_servers: [origin],
    scopes_supported: [scope], bearer_methods_supported: ["header"], resource_name: "Future Worker"
  }));
  const form = express.urlencoded({ extended: false, limit: "8kb", parameterLimit: 20 });
  // The SDK handlers accept mounted subpaths. Require an exact public route before invoking them.
  const exact = (url, ...handlers) => app.use(url, (req, res, next) => {
    if (req.originalUrl.split("?")[0] === url) next();
    else res.sendStatus(404);
  }, ...handlers);
  function requireRegistration(req, res, next) {
    const id = req.method === "POST" ? req.body?.client_id : req.query.client_id;
    if (!clientConfig(id)) return res.status(400).json({ error: "invalid_client" });
    req.futureWorkerClientId = id;
    next();
  }
  function authenticate(req, res, next) {
    const client = clientConfig(req.body?.client_id);
    if (!client || !matches(client.secret, req.body?.client_secret)) return res.status(401).json({ error: "invalid_client" });
    req.futureWorkerClientId = client.id;
    next();
  }
  // The HTTPS proxy shares a loopback address. Limit registered callers by their own enrollment instead of forwarded IP.
  const rateLimit = { keyGenerator: req => req.futureWorkerClientId };
  exact("/oauth/authorize", form, requireRegistration, authorizationHandler({ provider, rateLimit }));
  exact("/oauth/token", form, normalizeBasic, authenticate, tokenHandler({ provider, rateLimit }));
  exact("/oauth/revoke", form, normalizeBasic, authenticate, revocationHandler({ provider, rateLimit }));
  exact("/oauth/consent", form, (req, res) => {
    if (req.method !== "POST") return res.set("Allow", "POST").sendStatus(405);
    if (req.get("origin") !== origin) return res.sendStatus(403);
    const row = get("consent", req.body?.ticket)?.value;
    const client = clientConfig(row?.client);
    if (!row || !client || client.redirectUri !== row.redirect) return res.sendStatus(403);
    const filename = enrollmentFile(client.id);
    try {
      const enrollment = readPrivateJson(state, filename);
      if (!Number.isInteger(enrollment.until) || enrollment.until <= clock()) return res.sendStatus(403);
      const recent = failures.get(client.id);
      const count = recent?.until === enrollment.until ? recent.count : 0;
      if (count >= 10) return res.sendStatus(429);
      if (typeof req.body?.key !== "string" || !secretFormat.test(req.body.key) || !matches(enrollment.keyHash, digest(req.body.key))) {
        failures.set(client.id, { until: enrollment.until, count: count + 1 });
        return res.sendStatus(403);
      }
      // Unlinking makes the enrollment single-use across listeners as well as requests.
      state.removeFile(filename);
      failures.delete(client.id);
      if (!consume(req.body.ticket)) return res.sendStatus(403);
      const code = put("code", row, 120);
      const redirect = new URL(row.redirect);
      redirect.searchParams.set("code", code);
      redirect.searchParams.set("state", row.state);
      const link = redirect.href.replaceAll("&", "&amp;").replaceAll('"', "&quot;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");
      res.set("Content-Security-Policy", "default-src 'none'; form-action 'none'; frame-ancestors 'none'; base-uri 'none'");
      return res.type("html").send(`<!doctype html><html lang="en"><meta charset="utf-8"><title>Return to Gemini</title><h1>Permission granted</h1><a href="${link}" rel="noreferrer">Continue to Gemini</a></html>`);
    } catch { return res.sendStatus(403); }
  });

  app.all(resourcePath, (req, res) => {
    if (req.originalUrl !== resourcePath) return res.sendStatus(404);
    if (!["POST", "GET", "DELETE"].includes(req.method)) return res.set("Allow", "POST, GET, DELETE").sendStatus(405);
    const requestOrigin = req.get("origin");
    if (requestOrigin && requestOrigin !== origin && requestOrigin !== "https://gemini.google.com") return res.sendStatus(403);
    const authorization = req.get("authorization");
    const token = authorization?.match(/^Bearer ([A-Za-z0-9_-]{43})$/i)?.[1];
    const state = get("access", token);
    if (!state) {
      const invalid = typeof authorization === "string" && /^Bearer\b/i.test(authorization);
      const challenge = `Bearer resource_metadata="${origin}${metadataPath}", scope="${scope}"`;
      return res.set("WWW-Authenticate", invalid ? challenge + ', error="invalid_token"' : challenge)
        .status(401).json({ error: invalid ? "invalid_token" : "unauthorized" });
    }
    if (streams.size >= 128) return res.set("Retry-After", "1").sendStatus(503);
    const size = req.headers["content-length"];
    if (size !== undefined && (!/^\d+$/.test(size) || Number(size) > maxBody)) return res.sendStatus(413);

    const headers = selectHeaders(req.headers, ["accept", "content-type", "content-length", "mcp-protocol-version"]);
    headers.authorization = `Bearer ${upstreamToken}`;
    const upstream = http.request({
      hostname: "127.0.0.1", port: upstreamPort, path: resourcePath, method: req.method, headers, agent: upstreamAgent, timeout: 120_000
    }, response => {
      if (!get("access", token, state.value.client, clock() - streamGrace)) {
        response.destroy();
        stopStream(stream);
        return;
      }
      const outgoing = selectHeaders(response.headers, ["content-type", "mcp-protocol-version", "retry-after"]);
      const framing = selectHeaders(response.headers, ["content-length", "content-encoding"]);
      const encoding = response.headers["content-encoding"];
      if (encoding && encoding.toLowerCase() !== "identity" && !framing["content-encoding"]) {
        response.destroy();
        res.sendStatus(502);
        return;
      }
      if (framing["content-encoding"]) outgoing["content-encoding"] = framing["content-encoding"];
      if (/^application\/json(?:\s*;|$)/i.test(outgoing["content-type"] ?? "") &&
        (!encoding || encoding.toLowerCase() === "identity") &&
        !response.headers["transfer-encoding"] && typeof framing["content-length"] === "string" &&
        /^\d+$/.test(framing["content-length"]) && Number.isSafeInteger(Number(framing["content-length"]))) {
        outgoing["content-length"] = framing["content-length"];
      }
      res.status(response.statusCode || 502).set(outgoing).set("X-Accel-Buffering", "no");
      if (!outgoing["content-length"]) res.flushHeaders();
      response.on("error", () => res.destroy());
      response.pipe(res);
    });
    const stream = { token, grant: state.value.grant, client: state.value.client, request: upstream, response: res };
    streams.add(stream);
    upstream.on("timeout", () => upstream.destroy(new Error("MCP upstream timeout")));
    upstream.on("error", () => {
      if (res.destroyed || res.writableEnded) return;
      if (res.headersSent) res.destroy();
      else res.sendStatus(502);
    });
    res.once("close", () => {
      streams.delete(stream);
      if (!res.writableFinished) upstream.destroy();
    });
    req.on("error", () => upstream.destroy());
    let received = 0;
    req.on("data", chunk => {
      received += chunk.length;
      if (received <= maxBody) return;
      req.unpipe(upstream);
      if (!res.headersSent) res.sendStatus(413);
      else res.destroy();
      upstream.destroy();
    });
    req.pipe(upstream);
  });
  app.use((_req, res) => res.sendStatus(404));
  app.use((_error, _req, res, _next) => {
    if (!res.headersSent) res.sendStatus(400);
    else res.destroy();
  });

  const sweep = setInterval(() => {
    const time = clock();
    expire.run(time, time - streamGrace);
    for (const [clientId, failure] of failures) if (failure.until <= time) failures.delete(clientId);
    for (const stream of streams) {
      if (!get("access", stream.token, stream.client, time - streamGrace)) stopStream(stream);
    }
  }, 1000);
  sweep.unref();
  let closed = false;
  return { app, close() {
    if (closed) return;
    closed = true;
    clearInterval(sweep);
    for (const stream of streams) stopStream(stream);
    upstreamAgent.destroy();
    database.close();
  } };
}
