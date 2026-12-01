import { createServer } from "node:http";
import { mkdirSync, readFileSync } from "node:fs";
import { createHash, randomInt } from "node:crypto";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { DatabaseSync } from "node:sqlite";

const ROOT = dirname(fileURLToPath(import.meta.url));
const PUBLIC_DIR = join(ROOT, "public");

function intSetting(name, fallback, min, max) {
  const raw = process.env[name];
  if (raw === undefined || raw.trim() === "") return fallback;
  const value = Number(raw);
  if (!Number.isInteger(value) || value < min || value > max) {
    throw new Error(`${name} must be a whole number from ${min} to ${max}, not "${raw}".`);
  }
  return value;
}

const PORT = intSetting("PORT", 3000, 0, 65535);
const DATABASE_PATH = process.env.DATABASE_PATH || join(ROOT, "data", "links.sqlite");
// 62^8 is about 2.2 × 10^14 codes (47 bits). Even with a million live links, a
// guess finds one about once in 200 million tries, so links cannot practically
// be enumerated; seven characters would make that once in 3.5 million. Codes
// grow past this only if collisions ever pile up; see createLink.
const CODE_LENGTH = intSetting("CODE_LENGTH", 8, 6, 32);
// The redirect carries the whole URL in its Location header, and 16 KB of
// response headers is the default ceiling for Node.js clients and several
// proxies; past it they refuse the response. 15,000 leaves room for the other
// headers, and for URLs near 8,000 characters, the expected case. Browsers
// allow far more, so raise it only knowing which clients follow the links.
const MAX_URL_LENGTH = intSetting("MAX_URL_LENGTH", 15000, 2048, 1_000_000);
// Form encoding can triple a URL, and a multipart body adds its own framing.
const MAX_BODY_BYTES = MAX_URL_LENGTH * 4 + 16 * 1024;
// Links created per client IP per minute, through the page or the API; 0 turns
// the limit off. It is what stops one client filling the disk.
const RATE_LIMIT_PER_MINUTE = intSetting("RATE_LIMIT_PER_MINUTE", 60, 0, 1_000_000);
// Set behind a reverse proxy, which appends the real client address to
// X-Forwarded-For. Without a proxy that header is whatever the client sent.
const TRUST_PROXY = process.env.TRUST_PROXY === "true";
const PUBLIC_BASE_URL = readBaseUrl(process.env.PUBLIC_BASE_URL);

const ALPHABET = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789";
// Paths the router answers before it looks up a code, so a code equal to one
// of them could never be reached.
const RESERVED = new Set(["gen", "healthz", "api"]);
const UNIT_SECONDS = { s: 1, m: 60, h: 3600, d: 86400, w: 604800, y: 31536000 };
const MAX_EXPIRY_SECONDS = 100 * UNIT_SECONDS.y;
const SQLITE_CONSTRAINT_PRIMARYKEY = 1555;
const SQLITE_CONSTRAINT_UNIQUE = 2067;

const SECURITY_HEADERS = {
  "Content-Security-Policy":
    "default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self' data:; " +
    "connect-src 'self'; base-uri 'none'; form-action 'self'; frame-ancestors 'none'",
  "X-Content-Type-Options": "nosniff",
  "X-Frame-Options": "DENY",
  // Also applies to the redirect, so a destination does not learn which short
  // link a visitor came through.
  "Referrer-Policy": "no-referrer",
  "Cross-Origin-Opener-Policy": "same-origin",
};

const CORS_HEADERS = {
  // The API is meant to be called by other sites, including from a browser.
  // It uses no cookies or credentials, so any origin is safe.
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
  "Access-Control-Allow-Headers": "Content-Type, Accept",
  "Access-Control-Max-Age": "86400",
};

export class HttpError extends Error {
  constructor(status, message, headers = {}) {
    super(message);
    this.status = status;
    this.headers = headers;
  }
}

function readBaseUrl(raw) {
  const value = (raw || "").trim().replace(/\/+$/, "");
  if (!value) return "";
  let parsed;
  try {
    parsed = new URL(value);
  } catch {
    throw new Error(`PUBLIC_BASE_URL must be an absolute URL such as https://short.example.com, not "${raw}".`);
  }
  if (!["http:", "https:"].includes(parsed.protocol) || parsed.pathname !== "/" || parsed.search || parsed.hash) {
    throw new Error(`PUBLIC_BASE_URL must be just a scheme and host, such as https://short.example.com, not "${raw}".`);
  }
  return parsed.origin;
}

// ---------------------------------------------------------------- database ---

mkdirSync(dirname(DATABASE_PATH), { recursive: true });
const db = new DatabaseSync(DATABASE_PATH);
// WAL lets the outgoing and incoming release share the file during a deploy.
db.exec("PRAGMA journal_mode = WAL");
db.exec("PRAGMA busy_timeout = 5000");
db.exec(`
  CREATE TABLE IF NOT EXISTS links (
    code TEXT PRIMARY KEY,
    url TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    expires_at INTEGER
  );
  CREATE INDEX IF NOT EXISTS links_expires_at ON links (expires_at) WHERE expires_at IS NOT NULL;
`);

const insertLink = db.prepare("INSERT INTO links (code, url, created_at, expires_at) VALUES (?, ?, ?, ?)");
const selectLink = db.prepare("SELECT url, expires_at FROM links WHERE code = ?");
const deleteExpired = db.prepare("DELETE FROM links WHERE expires_at IS NOT NULL AND expires_at <= ?");
const ping = db.prepare("SELECT 1");

export function closeDatabase() {
  db.close();
}

// ------------------------------------------------------------------- links ---

export function randomCode(length = CODE_LENGTH) {
  let code = "";
  for (let i = 0; i < length; i += 1) code += ALPHABET[randomInt(ALPHABET.length)];
  return code;
}

export function normalizeUrl(value) {
  if (typeof value !== "string" || value.trim() === "") {
    throw new HttpError(400, "Missing url. Send the URL to shorten in a field named url.");
  }
  let parsed;
  try {
    parsed = new URL(value.trim());
  } catch {
    throw new HttpError(400, "url is not a valid absolute URL. Include the scheme, such as https://.");
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new HttpError(400, "Only http:// and https:// URLs can be shortened.");
  }
  // href is the URL a browser would request: percent-encoded ASCII with a
  // punycode host, which is also what a Location header can carry.
  if (parsed.href.length > MAX_URL_LENGTH) {
    throw new HttpError(400, `url is ${parsed.href.length} characters long; the limit is ${MAX_URL_LENGTH}.`);
  }
  return parsed.href;
}

// Seconds until expiry, or null for never. Accepts plain seconds or a number
// with a unit: 30m, 12h, 7d, 2w, 1y.
export function parseExpiry(value) {
  if (value === undefined || value === null) return null;
  const text = String(value).trim().toLowerCase();
  if (text === "" || text === "never") return null;
  const match = /^(\d{1,15})\s*([smhdwy]?)$/.exec(text);
  if (!match) {
    throw new HttpError(
      400,
      'expires_in must be "never", a number of seconds, or a number followed by s, m, h, d, w or y, such as 30m or 7d.',
    );
  }
  const seconds = Number(match[1]) * UNIT_SECONDS[match[2] || "s"];
  if (seconds === 0) return null;
  if (seconds > MAX_EXPIRY_SECONDS) throw new HttpError(400, "expires_in can be at most 100 years.");
  return seconds;
}

export function createLink(url, expiresInSeconds = null, now = Date.now()) {
  const expiresAt = expiresInSeconds === null ? null : now + expiresInSeconds * 1000;
  for (let attempt = 0; attempt < 20; attempt += 1) {
    // A collision at the default length is vanishingly rare. A run of them
    // would mean the code space is filling up, so lengthen rather than spin.
    const code = randomCode(CODE_LENGTH + Math.floor(attempt / 5));
    if (RESERVED.has(code)) continue;
    try {
      // The primary key, not a prior SELECT, guarantees uniqueness, which
      // holds even while two releases write during a deploy.
      insertLink.run(code, url, now, expiresAt);
      return { code, url, createdAt: now, expiresAt };
    } catch (error) {
      if (error?.errcode === SQLITE_CONSTRAINT_PRIMARYKEY || error?.errcode === SQLITE_CONSTRAINT_UNIQUE) continue;
      throw error;
    }
  }
  throw new Error("Could not find an unused short code in 20 attempts.");
}

export function findLink(code, now = Date.now()) {
  const row = selectLink.get(code);
  if (!row || (row.expires_at !== null && row.expires_at <= now)) return null;
  return row;
}

export function purgeExpired(now = Date.now()) {
  return Number(deleteExpired.run(now).changes);
}

// -------------------------------------------------------------- rate limit ---

// A token bucket per client: a burst of perMinute requests, refilled evenly
// over a minute.
export function createRateLimiter(perMinute, clock = () => Date.now()) {
  const buckets = new Map();
  const refillPerMs = perMinute / 60_000;
  const level = (bucket, t) => Math.min(perMinute, bucket.tokens + (t - bucket.updated) * refillPerMs);
  return {
    take(key) {
      if (perMinute <= 0) return { allowed: true, retryAfter: 0 };
      const t = clock();
      const bucket = buckets.get(key) || { tokens: perMinute, updated: t };
      bucket.tokens = level(bucket, t);
      bucket.updated = t;
      buckets.set(key, bucket);
      if (bucket.tokens >= 1) {
        bucket.tokens -= 1;
        return { allowed: true, retryAfter: 0 };
      }
      return { allowed: false, retryAfter: Math.ceil((1 - bucket.tokens) / refillPerMs / 1000) };
    },
    // A full bucket holds nothing worth remembering.
    sweep() {
      const t = clock();
      for (const [key, bucket] of buckets) if (level(bucket, t) >= perMinute) buckets.delete(key);
    },
    get size() {
      return buckets.size;
    },
  };
}

// IPv6 clients usually control a whole /64, so limit them by that rather than
// by one of its 2^64 addresses.
export function rateLimitKey(ip) {
  const address = String(ip || "unknown").replace(/^::ffff:(?=\d+\.\d+\.\d+\.\d+$)/i, "");
  if (!address.includes(":")) return address;
  const [head, tail] = address.split("::");
  const front = head ? head.split(":") : [];
  const back = tail ? tail.split(":") : [];
  const groups = tail === undefined ? front : [...front, ...Array(Math.max(0, 8 - front.length - back.length)).fill("0"), ...back];
  return `${groups.slice(0, 4).map((group) => group.toLowerCase().replace(/^0+(?=.)/, "")).join(":")}::/64`;
}

const limiter = createRateLimiter(RATE_LIMIT_PER_MINUTE);
setInterval(() => limiter.sweep(), 60_000).unref();

// ------------------------------------------------------------------- HTTP ---

function clientIp(req) {
  if (TRUST_PROXY) {
    // The rightmost entry is the one our proxy added; anything to its left
    // came from the client and could be invented.
    const forwarded = String(req.headers["x-forwarded-for"] || "")
      .split(",")
      .map((part) => part.trim())
      .filter(Boolean);
    if (forwarded.length) return forwarded.at(-1);
  }
  return req.socket.remoteAddress || "unknown";
}

function baseUrl(req) {
  if (PUBLIC_BASE_URL) return PUBLIC_BASE_URL;
  const host = String(req.headers.host || "");
  const safeHost = /^([A-Za-z0-9.-]+|\[[0-9A-Fa-f:.]+\])(:\d{1,5})?$/.test(host) ? host : `localhost:${PORT}`;
  const proto = TRUST_PROXY && /^https\b/i.test(String(req.headers["x-forwarded-proto"] || "")) ? "https" : "http";
  return `${proto}://${safeHost}`;
}

function send(res, status, body, headers = {}) {
  const payload = body === undefined ? undefined : Buffer.from(body);
  res.writeHead(status, {
    ...(payload ? { "Content-Length": payload.length } : {}),
    ...headers,
  });
  res.end(res.req.method === "HEAD" ? undefined : payload);
}

function sendText(res, status, text, headers = {}) {
  send(res, status, text, { "Content-Type": "text/plain; charset=utf-8", "Cache-Control": "no-store", ...headers });
}

function sendJson(res, status, value, headers = {}) {
  send(res, status, JSON.stringify(value), { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store", ...headers });
}

const STATIC = new Map();
function preload(route, file, type) {
  const body = readFileSync(join(PUBLIC_DIR, file));
  const etag = `"${createHash("sha256").update(body).digest("base64url").slice(0, 27)}"`;
  STATIC.set(route, { body, type, etag });
}
preload("/", "index.html", "text/html; charset=utf-8");
preload("/app.js", "app.js", "text/javascript; charset=utf-8");
preload("/style.css", "style.css", "text/css; charset=utf-8");
preload("/favicon.svg", "favicon.svg", "image/svg+xml");
preload("/vendor/qrcode.mjs", "vendor/qrcode.mjs", "text/javascript; charset=utf-8");
const NOT_FOUND_PAGE = readFileSync(join(PUBLIC_DIR, "not-found.html"));
const API_PAGE = readFileSync(join(PUBLIC_DIR, "api.html"), "utf8");

function escapeHtml(text) {
  const entities = { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" };
  return String(text).replace(/[&<>"']/g, (c) => entities[c]);
}

// The API instructions, filled in with this server's address and limits so
// the examples can be pasted as they are.
function renderApiPage(req) {
  const values = {
    BASE_URL: baseUrl(req),
    MAX_URL_LENGTH: MAX_URL_LENGTH.toLocaleString("en-US"),
    MAX_BODY_KB: Math.round(MAX_BODY_BYTES / 1024).toLocaleString("en-US"),
    RATE_LIMIT:
      RATE_LIMIT_PER_MINUTE > 0
        ? `More than ${RATE_LIMIT_PER_MINUTE} links in a minute from one address. The Retry-After header says how many seconds to wait.`
        : "Never: this server has no rate limit.",
  };
  return API_PAGE.replace(/\{\{([A-Z_]+)\}\}/g, (match, key) => (key in values ? escapeHtml(values[key]) : match));
}

function serveStatic(req, res, asset) {
  // Revalidated on every load, so a deploy never leaves a browser running an
  // old app.js against a new page. An unchanged file costs a 304.
  const headers = { "Content-Type": asset.type, "Cache-Control": "no-cache", ETag: asset.etag };
  if (req.headers["if-none-match"] === asset.etag) {
    res.writeHead(304, headers);
    return res.end();
  }
  send(res, 200, asset.body, headers);
}

function redirect(req, res, code) {
  const link = findLink(code);
  if (!link) return send(res, 404, NOT_FOUND_PAGE, { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store" });
  // 302, not 301: browsers cache a 301 indefinitely, which would keep an
  // expired link working for anyone who had already followed it.
  res.writeHead(302, { Location: link.url, "Cache-Control": "no-store", "Content-Length": 0 });
  res.end();
}

async function readBody(req) {
  const tooLarge = () => new HttpError(413, `The request body is larger than ${MAX_BODY_BYTES} bytes.`, { Connection: "close" });
  if (Number(req.headers["content-length"]) > MAX_BODY_BYTES) throw tooLarge();
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > MAX_BODY_BYTES) throw tooLarge();
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}

function field(value) {
  return typeof value === "string" ? value : undefined;
}

async function readInput(req, query) {
  const contentType = String(req.headers["content-type"] || "");
  const type = contentType.split(";")[0].trim().toLowerCase();
  const body = await readBody(req);
  const text = body.toString("utf8");
  let fields;
  if (type === "application/json") {
    try {
      fields = JSON.parse(text);
    } catch {
      throw new HttpError(400, "The request body is not valid JSON.");
    }
    if (!fields || typeof fields !== "object" || Array.isArray(fields)) {
      throw new HttpError(400, 'The JSON body must be an object, such as {"url": "https://example.com/"}.');
    }
  } else if (type === "multipart/form-data") {
    let form;
    try {
      form = await new Request("http://localhost/", { method: "POST", headers: { "content-type": contentType }, body }).formData();
    } catch {
      throw new HttpError(400, "The multipart body could not be parsed.");
    }
    fields = { url: field(form.get("url")), expires_in: field(form.get("expires_in")) };
  } else if (/^\s*https?:\/\//i.test(text)) {
    // A bare URL as the whole body: text/plain, or `curl -d "$url"`, which
    // labels it form-encoded but would otherwise split it at every & and =.
    fields = { url: text };
  } else {
    const params = new URLSearchParams(text);
    fields = { url: params.get("url") ?? undefined, expires_in: params.get("expires_in") ?? undefined };
  }
  return { url: fields.url, expiresIn: fields.expires_in ?? query.get("expires_in") ?? undefined };
}

async function handleGen(req, res, query) {
  const contentType = String(req.headers["content-type"] || "").toLowerCase();
  const wantsJson = /application\/json/i.test(String(req.headers.accept || "")) || contentType.startsWith("application/json");
  const fail = (error) => {
    const headers = { ...CORS_HEADERS, ...error.headers };
    return wantsJson ? sendJson(res, error.status, { error: error.message }, headers) : sendText(res, error.status, error.message, headers);
  };

  if (req.method === "GET" || req.method === "HEAD") {
    return send(res, 200, renderApiPage(req), { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-cache" });
  }
  if (req.method === "OPTIONS") {
    res.writeHead(204, CORS_HEADERS);
    return res.end();
  }
  if (req.method !== "POST") {
    return fail(
      new HttpError(405, "Send a POST request with the URL to shorten in a field named url. GET this address for instructions.", {
        Allow: "GET, HEAD, POST, OPTIONS",
      }),
    );
  }

  // Checked before the body is read, so a refused client costs nothing.
  const allowance = limiter.take(rateLimitKey(clientIp(req)));
  if (!allowance.allowed) {
    const wait = `${allowance.retryAfter} second${allowance.retryAfter === 1 ? "" : "s"}`;
    return fail(
      new HttpError(429, `Too many links created from your address. Try again in ${wait}.`, {
        "Retry-After": String(allowance.retryAfter),
        Connection: "close",
      }),
    );
  }

  try {
    const input = await readInput(req, query);
    const url = normalizeUrl(input.url);
    const link = createLink(url, parseExpiry(input.expiresIn));
    const shortUrl = `${baseUrl(req)}/${link.code}`;
    if (!wantsJson) return sendText(res, 200, shortUrl, CORS_HEADERS);
    return sendJson(
      res,
      200,
      {
        short_url: shortUrl,
        code: link.code,
        url: link.url,
        created_at: new Date(link.createdAt).toISOString(),
        expires_at: link.expiresAt === null ? null : new Date(link.expiresAt).toISOString(),
      },
      CORS_HEADERS,
    );
  } catch (error) {
    if (error instanceof HttpError) return fail(error);
    throw error;
  }
}

export function createApp() {
  const server = createServer(async (req, res) => {
    for (const [name, value] of Object.entries(SECURITY_HEADERS)) res.setHeader(name, value);
    try {
      const queryAt = req.url.indexOf("?");
      const path = queryAt === -1 ? req.url : req.url.slice(0, queryAt);
      const query = new URLSearchParams(queryAt === -1 ? "" : req.url.slice(queryAt + 1));

      if (path === "/gen" || path === "/gen/") return await handleGen(req, res, query);
      if (req.method !== "GET" && req.method !== "HEAD") return sendText(res, 405, "Method not allowed.", { Allow: "GET, HEAD" });
      if (path === "/healthz") {
        ping.get();
        return sendText(res, 200, "ok");
      }
      const asset = STATIC.get(path);
      if (asset) return serveStatic(req, res, asset);
      const code = /^\/([A-Za-z0-9]{1,64})\/?$/.exec(path);
      if (code) return redirect(req, res, code[1]);
      return send(res, 404, NOT_FOUND_PAGE, { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store" });
    } catch (error) {
      console.error(error);
      if (res.headersSent) return res.destroy();
      sendText(res, 500, "Something went wrong.");
    }
  });
  // Longer than Traefik's 90-second idle timeout for backend connections.
  // Node's 5-second default lets it close a connection just as Traefik reuses
  // it, and the request on it fails with a 502.
  server.keepAliveTimeout = 120_000;
  return server;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const server = createApp();
  server.listen(PORT, "0.0.0.0", () => {
    console.log(`url-short is listening on port ${PORT}`);
  });

  const purge = () => {
    const removed = purgeExpired();
    if (removed) console.log(`Removed ${removed} expired link(s).`);
  };
  purge();
  setInterval(purge, 60 * 60 * 1000).unref();

  // As PID 1 in the container, Node ignores SIGTERM unless something handles
  // it, so `docker stop` would wait out its timeout and then kill it.
  for (const signal of ["SIGINT", "SIGTERM"]) {
    process.once(signal, () => {
      server.close(() => {
        closeDatabase();
        process.exit(0);
      });
      // In-flight requests have had their chance by now.
      setTimeout(() => server.closeAllConnections(), 8_000).unref();
    });
  }
}
