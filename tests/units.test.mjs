import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

const testDir = await mkdtemp(join(tmpdir(), "url-short-units-"));
process.env.DATABASE_PATH = join(testDir, "test.sqlite");
const { parseExpiry, randomCode, createRateLimiter, rateLimitKey, closeDatabase } = await import("../server.mjs");

test.after(async () => {
  closeDatabase();
  await rm(testDir, { recursive: true, force: true });
});

test("parseExpiry reads never, seconds and units", () => {
  for (const never of [undefined, null, "", " ", "never", "NEVER", "0", 0, "0d"]) assert.equal(parseExpiry(never), null, String(never));
  assert.equal(parseExpiry("3600"), 3600);
  assert.equal(parseExpiry(3600), 3600);
  assert.equal(parseExpiry("45s"), 45);
  assert.equal(parseExpiry("30m"), 1800);
  assert.equal(parseExpiry("12h"), 43200);
  assert.equal(parseExpiry("7d"), 604800);
  assert.equal(parseExpiry("7 D"), 604800);
  assert.equal(parseExpiry("2w"), 1209600);
  assert.equal(parseExpiry("1y"), 31536000);
  assert.equal(parseExpiry("100y"), 100 * 31536000);
  for (const bad of ["1.5h", "-1", "abc", "5x", "h", "1e3", "999999999999999999"]) {
    assert.throws(() => parseExpiry(bad), { status: 400 }, bad);
  }
});

test("randomCode uses only the 62-character alphabet, at the requested length", () => {
  const seen = new Set();
  for (let i = 0; i < 2000; i += 1) {
    const code = randomCode();
    assert.match(code, /^[A-Za-z0-9]{8}$/);
    for (const c of code) seen.add(c);
  }
  // 16,000 characters drawn: every one of the 62 should have turned up.
  assert.equal(seen.size, 62);
  assert.equal(randomCode(12).length, 12);
});

test("the rate limiter allows a burst, then refills evenly", () => {
  let now = 0;
  const limiter = createRateLimiter(3, () => now);
  assert.equal(limiter.take("a").allowed, true);
  assert.equal(limiter.take("a").allowed, true);
  assert.equal(limiter.take("a").allowed, true);
  const refused = limiter.take("a");
  assert.equal(refused.allowed, false);
  assert.equal(refused.retryAfter, 20);
  assert.equal(limiter.take("b").allowed, true, "clients have separate buckets");

  now += 20_000;
  assert.equal(limiter.take("a").allowed, true);
  assert.equal(limiter.take("a").allowed, false);

  now += 60_000;
  limiter.sweep();
  assert.equal(limiter.size, 0, "full buckets are forgotten");

  const off = createRateLimiter(0);
  for (let i = 0; i < 100; i += 1) assert.equal(off.take("a").allowed, true);
});

test("rate limit keys group IPv6 by /64", () => {
  assert.equal(rateLimitKey("203.0.113.9"), "203.0.113.9");
  assert.equal(rateLimitKey("::ffff:203.0.113.9"), "203.0.113.9");
  assert.equal(rateLimitKey("2001:db8:1:2:3:4:5:6"), "2001:db8:1:2::/64");
  assert.equal(rateLimitKey("2001:db8:1:2::9"), "2001:db8:1:2::/64");
  assert.equal(rateLimitKey("2001:DB8:0001:0002:ffff::1"), "2001:db8:1:2::/64");
  assert.equal(rateLimitKey("2001:db8::1"), "2001:db8:0:0::/64");
  assert.equal(rateLimitKey("::1"), "0:0:0:0::/64");
});
