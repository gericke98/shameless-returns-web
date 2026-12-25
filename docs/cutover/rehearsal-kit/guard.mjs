// Rehearsal-6 network guard. Loaded into every Node process via NODE_OPTIONS=--import.
// Layers: globalThis.fetch, http/https.request/get (CJS objects + ESM named exports via
// syncBuiltinESMExports), and a net/tls connect backstop (host allowlist). Logs every request.
import http from "node:http";
import https from "node:https";
import net from "node:net";
import tls from "node:tls";
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";

const LOG = process.env.GUARD_LOG || "/private/tmp/claude-501/s/342033753647/scratchpad/r6/netlog.txt";
const BRANCH = process.env.GUARD_BRANCH_HOST; // ep-gentle-frog-a2y8uevk
const PROD = "ep-tight-tooth-a2f2s899";
const SHOP = (process.env.GUARD_SHOP_HOST || "").toLowerCase();
const AMPHORA = (process.env.GUARD_AMPHORA_HOSTS || "api.amphoralogistics.com").toLowerCase().split(",").filter(Boolean);
const STRIPE = ["api.stripe.com"];
const CORREOS = "localizador.correos.es";
const NEON_API = /^api\.[a-z0-9-]+\.aws\.neon\.tech$/;
const allowCorreos = () => process.env.GUARD_ALLOW_CORREOS === "1";
const STEP = process.env.GUARD_STEP || "-";

if (!BRANCH || !SHOP) {
  console.error("[guard] GUARD_BRANCH_HOST and GUARD_SHOP_HOST are required");
  process.exit(97);
}

function log(verdict, cls, method, url, note = "") {
  let u;
  try { u = new URL(url); } catch { u = { host: String(url), pathname: "" }; }
  const line = [new Date().toISOString(), process.pid, STEP, verdict, cls, method, u.host, (u.pathname || "").slice(0, 120), note.replace(/\s+/g, " ").slice(0, 160)].join("\t");
  try { fs.appendFileSync(LOG, line + "\n"); } catch {}
}

function headerGet(headers, name) {
  if (!headers) return undefined;
  if (typeof headers.get === "function") return headers.get(name) ?? undefined;
  if (Array.isArray(headers)) { const h = headers.find(([k]) => k.toLowerCase() === name); return h?.[1]; }
  for (const k of Object.keys(headers)) if (k.toLowerCase() === name) return headers[k];
  return undefined;
}

/** Returns {ok, cls, note}. body: string | undefined (undefined = not inspectable / none). */
function judge(method, url, headers, body, bodyInspectable) {
  method = (method || "GET").toUpperCase();
  let u;
  try { u = new URL(url); } catch { return { ok: false, cls: "bad-url", note: String(url) }; }
  const host = u.hostname.toLowerCase();
  const all = `${url} ${JSON.stringify(headers ?? {})}`;
  if (all.includes(PROD)) return { ok: false, cls: "neon-prod", note: "production endpoint" };
  if (host.endsWith("neon.tech")) {
    const cs = String(headerGet(headers, "neon-connection-string") || "");
    if (NEON_API.test(host) && cs.includes(`@${BRANCH}.`) && !cs.includes(PROD)) return { ok: true, cls: "neon-branch", note: "" };
    if (host.startsWith(`${BRANCH}.`)) return { ok: true, cls: "neon-branch", note: "direct" };
    return { ok: false, cls: "neon-other", note: cs ? cs.replace(/:\/\/[^@]*@/, "://***@").slice(0, 90) : "no connection header" };
  }
  if (host === SHOP) {
    if (method === "POST" && /\/admin\/api\/[^/]+\/graphql\.json$/.test(u.pathname)) {
      if (!bodyInspectable) return { ok: false, cls: "shopify-uninspectable", note: "body not inspectable" };
      if (/mutation/i.test(body || "")) return { ok: false, cls: "shopify-mutation", note: (body || "").slice(0, 120) };
      let op = "";
      try { op = (JSON.parse(body).query || "").replace(/\s+/g, " ").slice(0, 70); } catch { op = (body || "").slice(0, 70); }
      return { ok: true, cls: "shopify-query", note: op };
    }
    return { ok: false, cls: "shopify-other", note: `${method} ${u.pathname}` };
  }
  if (STRIPE.includes(host)) return method === "GET" ? { ok: true, cls: "stripe-get", note: u.pathname } : { ok: false, cls: "stripe-write", note: method };
  if (AMPHORA.includes(host)) return method === "GET" ? { ok: true, cls: "amphora-get", note: "" } : { ok: false, cls: "amphora-write", note: method };
  if (host === CORREOS) {
    if (method !== "GET") return { ok: false, cls: "correos-write", note: method };
    if (!allowCorreos()) return { ok: false, cls: "correos-outside-step", note: "" };
    if (!headerGet(headers, "authorization")) return { ok: false, cls: "correos-unauthenticated", note: "" };
    return { ok: true, cls: "correos-get", note: "" };
  }
  if (host.includes("correos")) return { ok: false, cls: "correos-other", note: `${method} ${host}` };
  if (host.includes("postmarkapp")) return { ok: false, cls: "postmark", note: method };
  if (host.includes("vercel")) return { ok: false, cls: "vercel", note: method };
  return { ok: false, cls: "other", note: `${method} ${host}` };
}

// ---- fetch ----
const origFetch = globalThis.fetch;
if (origFetch) {
  globalThis.fetch = async function guardedFetch(input, init = {}) {
    let url, method, headers, body;
    if (typeof input === "string" || input instanceof URL) { url = String(input); method = init.method; headers = init.headers; body = init.body; }
    else { url = input.url; method = init.method || input.method; headers = init.headers || input.headers; body = init.body; }
    let text, inspectable = true;
    if (body == null) text = undefined;
    else if (typeof body === "string") text = body;
    else if (body instanceof URLSearchParams) text = body.toString();
    else if (body instanceof Uint8Array || Buffer.isBuffer(body)) text = Buffer.from(body).toString("utf8");
    else if (body instanceof ArrayBuffer) text = Buffer.from(body).toString("utf8");
    else inspectable = false;
    if (body == null && input && typeof input === "object" && !(input instanceof URL) && input.body) inspectable = false;
    const v = judge(method, url, headers, text, inspectable);
    log(v.ok ? "ALLOW" : "REFUSE", v.cls, (method || "GET").toUpperCase(), url, `fetch ${v.note}`);
    if (!v.ok) throw new TypeError(`GUARD REFUSED ${v.cls}: ${(method || "GET").toUpperCase()} ${url}`);
    return origFetch.call(this, input, init);
  };
}

// ---- http/https ----
function urlOf(proto, args) {
  let opts = {}, url;
  if (typeof args[0] === "string" || args[0] instanceof URL) {
    const u = new URL(String(args[0]));
    opts = typeof args[1] === "object" && args[1] && typeof args[1] !== "function" ? args[1] : {};
    url = u;
  } else {
    opts = args[0] || {};
    const host = opts.hostname || opts.host || "localhost";
    url = new URL(`${opts.protocol || proto}//${host.includes(":") && !host.startsWith("[") ? host : host}${opts.port ? ":" + opts.port : ""}${opts.path || "/"}`);
  }
  return { url: url.toString(), method: (opts.method || "GET").toUpperCase(), headers: opts.headers || {} };
}

function wrap(mod, proto) {
  const origRequest = mod.request;
  mod.request = function guardedRequest(...args) {
    const { url, method, headers } = urlOf(proto, args);
    const host = new URL(url).hostname.toLowerCase();
    const needsBody = host === SHOP && method === "POST";
    if (!needsBody) {
      const v = judge(method, url, headers, undefined, method === "GET" || method === "HEAD");
      log(v.ok ? "ALLOW" : "REFUSE", v.cls, method, url, `${proto} ${v.note}`);
      if (!v.ok) throw new Error(`GUARD REFUSED ${v.cls}: ${method} ${url}`);
      return origRequest.apply(this, args);
    }
    // Shopify POST through http(s): buffer the body, judge it at end(), forward only if allowed.
    const req = origRequest.apply(this, args);
    const chunks = [];
    const origWrite = req.write.bind(req), origEnd = req.end.bind(req);
    req.write = (chunk, enc, cb) => { if (chunk) chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk, typeof enc === "string" ? enc : "utf8")); if (typeof enc === "function") enc(); else if (typeof cb === "function") cb(); return true; };
    req.end = (chunk, enc, cb) => {
      if (chunk && typeof chunk !== "function") chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk, typeof enc === "string" ? enc : "utf8"));
      const body = Buffer.concat(chunks).toString("utf8");
      const v = judge(method, url, headers, body, true);
      log(v.ok ? "ALLOW" : "REFUSE", v.cls, method, url, `${proto} ${v.note}`);
      if (!v.ok) { req.destroy(new Error(`GUARD REFUSED ${v.cls}: ${method} ${url}`)); return req; }
      if (body.length) origWrite(body);
      return origEnd(typeof chunk === "function" ? chunk : typeof enc === "function" ? enc : cb);
    };
    return req;
  };
  mod.get = function guardedGet(...args) { const r = mod.request(...args); r.end(); return r; };
}
wrap(http, "http:");
wrap(https, "https:");

// ---- net/tls backstop ----
const allowedHosts = () => new Set([SHOP, ...STRIPE, ...AMPHORA, ...(allowCorreos() ? [CORREOS] : [])]);
function hostAllowed(host) {
  if (!host) return true; // unix sockets / local IPC
  host = String(host).toLowerCase();
  if (host.includes(PROD)) return false;
  if (host === "localhost" || host === "127.0.0.1" || host === "::1") return true;
  if (NEON_API.test(host) || host.startsWith(`${BRANCH}.`)) return true; // header-checked at fetch layer
  return allowedHosts().has(host);
}
function wrapConnect(mod, name, label) {
  const orig = mod[name];
  mod[name] = function guardedConnect(...args) {
    let host;
    if (typeof args[0] === "object" && args[0]) host = args[0].servername || args[0].host;
    else if (typeof args[0] === "number") host = typeof args[1] === "string" ? args[1] : "localhost";
    else if (typeof args[0] === "string" && !/^\d+$/.test(args[0])) host = undefined; // path (IPC)
    if (!hostAllowed(host)) {
      log("REFUSE", "socket", label, `tcp://${host}`, "net/tls backstop");
      throw new Error(`GUARD REFUSED socket to ${host}`);
    }
    return orig.apply(this, args);
  };
}
wrapConnect(net, "connect", "net.connect");
wrapConnect(net, "createConnection", "net.createConnection");
wrapConnect(tls, "connect", "tls.connect");

syncBuiltinESMExports();
