import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

const testDir = await mkdtemp(join(tmpdir(), "url-short-test-"));
process.env.DATABASE_PATH = join(testDir, "test.sqlite");
process.env.PORT = "0";
process.env.RATE_LIMIT_PER_MINUTE = "0";
delete process.env.PUBLIC_BASE_URL;
delete process.env.TRUST_PROXY;
delete process.env.CODE_LENGTH;
delete process.env.MAX_URL_LENGTH;

const { createApp, closeDatabase, createLink, findLink, purgeExpired } = await import("../server.mjs");
const server = createApp();
await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
const baseUrl = `http://127.0.0.1:${server.address().port}`;

test.after(async () => {
  await new Promise((resolve) => server.close(resolve));
  closeDatabase();
  await rm(testDir, { recursive: true, force: true });
});

function gen(body, headers = {}) {
  return fetch(`${baseUrl}/gen`, { method: "POST", body, headers });
}

async function follow(shortUrl) {
  return fetch(shortUrl, { redirect: "manual" });
}

// A long URL shaped like the real ones: a deep path and a large query string
// full of characters that need percent-encoding.
function longUrl(length) {
  let url = "https://example.com/search/results?state=";
  for (let i = 0; url.length < length; i += 1) url += `&k${i}=v%20${i}-x`;
  return url.slice(0, length);
}

test("health check and page are served", async () => {
  const health = await fetch(`${baseUrl}/healthz`);
  assert.equal(health.status, 200);
  assert.equal(await health.text(), "ok");

  const page = await fetch(baseUrl);
  assert.equal(page.status, 200);
  assert.match(page.headers.get("content-type"), /text\/html/);
  assert.match(page.headers.get("content-security-policy"), /script-src 'self'/);
  assert.match(await page.text(), /<title>Short/);

  const etag = page.headers.get("etag");
  const again = await fetch(baseUrl, { headers: { "if-none-match": etag } });
  assert.equal(again.status, 304);

  for (const path of ["/app.js", "/style.css", "/favicon.svg", "/vendor/qrcode.mjs"]) {
    assert.equal((await fetch(baseUrl + path)).status, 200, path);
  }
});

test("a form post returns the short URL as plain text, and it redirects", async () => {
  const target = "https://example.com/some/page?a=1&b=two#section";
  const response = await gen(new URLSearchParams({ url: target }));
  assert.equal(response.status, 200);
  assert.match(response.headers.get("content-type"), /text\/plain/);
  assert.equal(response.headers.get("access-control-allow-origin"), "*");
  const shortUrl = await response.text();
  assert.match(shortUrl, new RegExp(`^${baseUrl}/[A-Za-z0-9]{8}$`));

  const redirect = await follow(shortUrl);
  assert.equal(redirect.status, 302);
  assert.equal(redirect.headers.get("location"), target);
  assert.equal(redirect.headers.get("cache-control"), "no-store");
  assert.equal(redirect.headers.get("referrer-policy"), "no-referrer");

  const withSlash = await follow(`${shortUrl}/`);
  assert.equal(withSlash.headers.get("location"), target);
});

test("JSON in gives JSON out, with an expiry", async () => {
  const before = Date.now();
  const response = await gen(JSON.stringify({ url: "https://example.com/json", expires_in: "7d" }), {
    "content-type": "application/json",
  });
  assert.equal(response.status, 200);
  const body = await response.json();
  assert.equal(body.url, "https://example.com/json");
  assert.match(body.code, /^[A-Za-z0-9]{8}$/);
  assert.equal(body.short_url, `${baseUrl}/${body.code}`);
  const expiresAt = Date.parse(body.expires_at);
  assert.ok(expiresAt >= before + 7 * 86400_000 && expiresAt <= Date.now() + 7 * 86400_000);

  const never = await (await gen(JSON.stringify({ url: "https://example.com/" }), { "content-type": "application/json" })).json();
  assert.equal(never.expires_at, null);
});

test("Accept: application/json gives JSON for a form post", async () => {
  const response = await gen(new URLSearchParams({ url: "https://example.com/accept", expires_in: "1h" }), {
    accept: "application/json",
  });
  const body = await response.json();
  assert.equal(body.url, "https://example.com/accept");
  assert.ok(body.expires_at);
});

test("multipart form data is accepted", async () => {
  const form = new FormData();
  form.set("url", "https://example.com/multipart?x=1&y=2");
  form.set("expires_in", "30m");
  const response = await gen(form, { accept: "application/json" });
  assert.equal(response.status, 200);
  const body = await response.json();
  assert.equal(body.url, "https://example.com/multipart?x=1&y=2");
  assert.ok(body.expires_at);
});

test("a bare URL as the whole body is accepted, even labelled form-encoded", async () => {
  const target = "https://example.com/raw?a=1&b=2&c=d=e";
  for (const type of ["text/plain", "application/x-www-form-urlencoded"]) {
    const shortUrl = await (await gen(target, { "content-type": type })).text();
    assert.equal((await follow(shortUrl)).headers.get("location"), target, type);
  }
  const query = await fetch(`${baseUrl}/gen?expires_in=1d`, {
    method: "POST",
    body: target,
    headers: { "content-type": "text/plain", accept: "application/json" },
  });
  assert.ok((await query.json()).expires_at);
});

// fetch here is Node's own client, with its default 16 KB header limit, so a
// pass at the maximum length also proves the redirect fits under that limit.
test("URLs near 8,000 characters, and up to the limit, round-trip exactly", async () => {
  for (const length of [7_990, 8_192, 15_000]) {
    const target = longUrl(length);
    assert.equal(target.length, length);
    const response = await gen(new URLSearchParams({ url: target }));
    assert.equal(response.status, 200, `length ${length}`);
    const redirect = await follow(await response.text());
    assert.equal(redirect.status, 302);
    assert.equal(redirect.headers.get("location"), target);
  }
});

test("URLs are normalised to what a browser would request", async () => {
  const response = await gen(JSON.stringify({ url: "  HTTPS://Example.COM:443/a b/../ü?q=x y\n" }), {
    "content-type": "application/json",
  });
  const body = await response.json();
  assert.equal(body.url, "https://example.com/%C3%BC?q=x%20y");
  assert.equal((await follow(body.short_url)).headers.get("location"), body.url);
});

test("bad input is refused with a reason", async () => {
  const cases = [
    [new URLSearchParams({}), /Missing url/],
    [new URLSearchParams({ url: "   " }), /Missing url/],
    [new URLSearchParams({ url: "not a url" }), /not a valid absolute URL/],
    [new URLSearchParams({ url: "example.com/no-scheme" }), /not a valid absolute URL/],
    [new URLSearchParams({ url: "javascript:alert(1)" }), /Only http/],
    [new URLSearchParams({ url: "ftp://example.com/file" }), /Only http/],
    [new URLSearchParams({ url: "data:text/html,hi" }), /Only http/],
    [new URLSearchParams({ url: longUrl(15_001) }), /limit is 15000/],
    [new URLSearchParams({ url: "https://example.com/", expires_in: "soon" }), /expires_in must be/],
    [new URLSearchParams({ url: "https://example.com/", expires_in: "-5" }), /expires_in must be/],
    [new URLSearchParams({ url: "https://example.com/", expires_in: "101y" }), /at most 100 years/],
  ];
  for (const [body, message] of cases) {
    const response = await gen(body);
    assert.equal(response.status, 400, String(body).slice(0, 80));
    assert.match(await response.text(), message);
  }

  const json = await gen("{not json", { "content-type": "application/json" });
  assert.equal(json.status, 400);
  assert.match((await json.json()).error, /not valid JSON/);

  const array = await gen("[]", { "content-type": "application/json" });
  assert.equal(array.status, 400);
});

test("an oversized body is refused with 413", async () => {
  const response = await gen("url=" + "a".repeat(15_000 * 4 + 20_000), { "content-type": "application/x-www-form-urlencoded" });
  assert.equal(response.status, 413);
});

test("GET /gen serves the instructions, filled in for this server", async () => {
  const page = await fetch(`${baseUrl}/gen`);
  assert.equal(page.status, 200);
  assert.match(page.headers.get("content-type"), /text\/html/);
  const html = await page.text();
  assert.match(html, /<title>API · Short<\/title>/);
  assert.ok(html.includes(`curl --data-urlencode 'url=https://example.com/?a=1&amp;b=2' ${baseUrl}/gen`), "examples use this server's address");
  assert.match(html, /at most 15,000 characters/);
  assert.match(html, /More than 60 links|no rate limit/);
  assert.doesNotMatch(html, /\{\{[A-Z_]+\}\}/, "every placeholder is filled");

  const head = await fetch(`${baseUrl}/gen`, { method: "HEAD" });
  assert.equal(head.status, 200);
  assert.equal(await head.text(), "");

  const put = await fetch(`${baseUrl}/gen`, { method: "PUT", body: "url=https://example.com/" });
  assert.equal(put.status, 405);
  assert.match(put.headers.get("allow"), /GET, HEAD, POST, OPTIONS/);
  assert.match(await put.text(), /GET this address for instructions/);
});

test("the main page points to the instructions", async () => {
  const html = await (await fetch(baseUrl)).text();
  assert.match(html, /<a href="\/gen">/);
  assert.doesNotMatch(html, /curl /, "the instructions live at /gen, not here");
});

test("CORS preflight is answered", async () => {

  const preflight = await fetch(`${baseUrl}/gen`, {
    method: "OPTIONS",
    headers: { origin: "https://other.example", "access-control-request-method": "POST" },
  });
  assert.equal(preflight.status, 204);
  assert.equal(preflight.headers.get("access-control-allow-origin"), "*");
  assert.match(preflight.headers.get("access-control-allow-headers"), /Content-Type/);
});

test("unknown and expired codes are 404", async () => {
  const unknown = await fetch(`${baseUrl}/ZZZZZZZZ`, { redirect: "manual" });
  assert.equal(unknown.status, 404);
  assert.match(await unknown.text(), /Link not found/);

  const now = Date.now();
  const link = createLink("https://example.com/expiring", 60, now - 61_000);
  assert.equal(findLink(link.code), null);
  const expired = await fetch(`${baseUrl}/${link.code}`, { redirect: "manual" });
  assert.equal(expired.status, 404);

  const live = createLink("https://example.com/live", 3600);
  assert.ok(findLink(live.code));
  assert.ok(purgeExpired() >= 1);
  assert.ok(findLink(live.code), "purging must keep links that have not expired");

  for (const path of ["/not-a-code!", "/a/b", "/index.html"]) {
    assert.equal((await fetch(baseUrl + path, { redirect: "manual" })).status, 404, path);
  }
});

test("codes are case-sensitive", async () => {
  const link = createLink("https://example.com/case");
  const swapped = [...link.code].map((c) => (c === c.toLowerCase() ? c.toUpperCase() : c.toLowerCase())).join("");
  if (swapped !== link.code) assert.equal(findLink(swapped), null);
  assert.ok(findLink(link.code));
});

test("HEAD on a short link redirects without a body", async () => {
  const link = createLink("https://example.com/head");
  const response = await fetch(`${baseUrl}/${link.code}`, { method: "HEAD", redirect: "manual" });
  assert.equal(response.status, 302);
  assert.equal(response.headers.get("location"), "https://example.com/head");
});
