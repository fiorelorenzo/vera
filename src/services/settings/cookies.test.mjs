import test from "node:test";
import assert from "node:assert/strict";
import { ChangeError } from "./changes.mjs";
import { MAX_COOKIES, domainsOf, parseCookies } from "./cookies.mjs";

const NOW = Date.UTC(2026, 9, 20); // 2026-10-20
const FUTURE = Math.floor(NOW / 1000) + 86400 * 30;
const PAST = Math.floor(NOW / 1000) - 86400;
const SECRET = "s3cr3t-VALUE-0123456789";
const SECRET_NAME = "sessionNAMEtoken";

const row = (...cols) => cols.join("\t");
const refuses = (text, pattern) =>
  assert.throws(
    () => parseCookies(text, { now: NOW }),
    (err) => {
      assert.ok(err instanceof ChangeError);
      assert.equal(err.code, "bad_cookie_file");
      assert.equal(err.status, 422);
      assert.match(err.message, pattern);
      assert.ok(!err.message.includes(SECRET) && !err.message.includes(SECRET_NAME), "no name or value in the message");
      assert.deepEqual(err.problems, []);
      return true;
    },
  );

test("a Netscape cookies.txt: header and comments ignored, #HttpOnly_ marks httpOnly, the flags and expiry are read", () => {
  const text = [
    "# Netscape HTTP Cookie File",
    "# This is a generated file!  Do not edit.",
    "",
    row(".example.com", "TRUE", "/", "TRUE", String(FUTURE), SECRET_NAME, SECRET),
    row("#HttpOnly_.example.com", "TRUE", "/app", "FALSE", String(FUTURE), "h", "1"),
    row("www.example.org", "FALSE", "/", "FALSE", "0", "session", ""),
  ].join("\n");
  const out = parseCookies(text, { now: NOW });
  assert.equal(out.format, "netscape");
  assert.deepEqual([out.total, out.expired, out.skipped, out.problems], [3, 0, 0, []]);
  assert.deepEqual(out.cookies[0], { name: SECRET_NAME, value: SECRET, domain: ".example.com", path: "/", secure: true, httpOnly: false, expires: FUTURE });
  assert.deepEqual(out.cookies[1], { name: "h", value: "1", domain: ".example.com", path: "/app", secure: false, httpOnly: true, expires: FUTURE });
  assert.deepEqual(out.cookies[2], { name: "session", value: "", domain: "www.example.org", path: "/", secure: false, httpOnly: false });
});

test("a Netscape file needs no header, takes CRLF, and the include-subdomains flag decides the leading dot", () => {
  const text = [row("example.com", "TRUE", "/", "FALSE", "0", "a", "1"), row(".example.net", "FALSE", "/", "FALSE", "0", "b", "2")].join("\r\n");
  const out = parseCookies(text, { now: NOW });
  assert.deepEqual(out.cookies.map((c) => c.domain), [".example.com", "example.net"]);
});

test("Netscape: expired rows are dropped and counted, a six-column row (no value) and a short row are skipped with a plain problem", () => {
  const text = [
    row(".example.com", "TRUE", "/", "TRUE", String(PAST), "old", "x"),
    row(".example.com", "TRUE", "/", "TRUE", String(FUTURE), "no-value"),
    "garbage line with no tabs",
    row(".example.com", "TRUE", "/", "TRUE", String(FUTURE), "keep", SECRET),
  ].join("\n");
  const out = parseCookies(text, { now: NOW });
  assert.deepEqual([out.cookies.length, out.total, out.expired, out.skipped], [1, 4, 1, 2]);
  assert.equal(out.problems.length, 2);
  assert.match(out.problems[0], /^Line 2 /);
  for (const p of out.problems) assert.ok(!p.includes(SECRET) && !p.includes("no-value") && !p.includes("keep"));
});

test("JSON as EditThisCookie, Cookie-Editor and Get cookies.txt LOCALLY write it: a top-level array", () => {
  const text = JSON.stringify([
    { domain: ".example.com", expirationDate: FUTURE + 0.5, hostOnly: false, httpOnly: true, name: SECRET_NAME, path: "/", sameSite: "no_restriction", secure: true, session: false, value: SECRET },
    { domain: "app.example.com", hostOnly: true, httpOnly: false, name: "b", path: "/x", sameSite: "lax", secure: false, session: true, value: "2" },
    { domain: ".example.com", name: "c", path: "/", sameSite: "unspecified", secure: false, value: "3", expirationDate: FUTURE },
    { domain: ".example.com", name: "d", path: "/", sameSite: "Strict", secure: true, value: "4" },
    { domain: ".example.com", name: "e", path: "/", sameSite: "None", secure: true, value: "5" },
  ]);
  const out = parseCookies(text, { now: NOW });
  assert.equal(out.format, "json");
  assert.equal(out.cookies.length, 5);
  assert.deepEqual(out.cookies[0], { name: SECRET_NAME, value: SECRET, domain: ".example.com", path: "/", secure: true, httpOnly: true, sameSite: "None", expires: FUTURE + 0.5 });
  assert.deepEqual(out.cookies[1], { name: "b", value: "2", domain: "app.example.com", path: "/x", secure: false, httpOnly: false, sameSite: "Lax" });
  assert.equal("sameSite" in out.cookies[2], false, "unspecified stays unspecified");
  assert.equal(out.cookies[3].sameSite, "Strict");
  assert.equal(out.cookies[4].sameSite, "None");
});

test("JSON as a Playwright storage state: { cookies } with expires, -1 meaning a session cookie; origins are ignored", () => {
  const text = JSON.stringify({
    cookies: [
      { name: "a", value: "1", domain: ".example.com", path: "/", expires: FUTURE, httpOnly: true, secure: true, sameSite: "Lax" },
      { name: "b", value: "2", domain: "example.com", path: "/", expires: -1, httpOnly: false, secure: false, sameSite: "None" },
    ],
    origins: [{ origin: "https://example.com", localStorage: [] }],
  });
  const out = parseCookies(text, { now: NOW });
  assert.equal(out.cookies.length, 2);
  assert.equal(out.cookies[0].expires, FUTURE);
  assert.equal("expires" in out.cookies[1], false);
  assert.equal(out.cookies[1].sameSite, "None");
});

test("JSON: expired dropped and counted, Selenium's `expiry` read, milliseconds recognised, non-objects and odd fields skipped", () => {
  const text = JSON.stringify([
    { domain: ".example.com", name: "zgone", value: "x", path: "/", expirationDate: PAST },
    { domain: ".example.com", name: "zsel", value: "x", path: "/", expiry: FUTURE },
    { domain: ".example.com", name: "ms", value: "x", path: "/", expires: FUTURE * 1000 },
    "a string",
    null,
    { domain: ".example.com", name: "zflag", value: "x", path: "/", secure: "yes" },
    { domain: ".example.com", name: "zhas space", value: "x", path: "/" },
    { name: "znodomain", value: "x" },
  ]);
  const out = parseCookies(text, { now: NOW });
  assert.deepEqual(out.cookies.map((c) => [c.name, c.expires]), [["zsel", FUTURE], ["ms", FUTURE]]);
  assert.deepEqual([out.total, out.expired, out.skipped], [8, 1, 5]);
  assert.ok(out.problems.length <= 5);
  for (const p of out.problems) assert.ok(!/zgone|zsel|zflag|zhas|znodomain/.test(p.replace(/Entry \d+/g, "")), p);
});

test("at most five problems, the rest summarised", () => {
  const text = Array.from({ length: 12 }, (_, i) => `junk ${i}`).concat(row(".example.com", "TRUE", "/", "TRUE", "0", "ok", "1")).join("\n");
  const out = parseCookies(text, { now: NOW });
  assert.equal(out.skipped, 12);
  assert.equal(out.problems.length, 5);
  assert.match(out.problems[4], /^8 more rows/);
});

test("refused: empty or blank text, text over 2 MB, binary", () => {
  refuses("", /empty/);
  refuses("   \n\t\n", /empty/);
  refuses(undefined, /empty/);
  refuses(`${"a".repeat(2 * 1024 * 1024)}x`, /2 MB/);
  refuses("PK\u0003\u0004\u0000\u0000binary", /binary/);
  refuses("\u0000".repeat(10), /binary/);
});

test("refused: neither format, JSON of the wrong shape, JSON that does not parse", () => {
  refuses("hello, this is not a cookie file", /does not look like/);
  refuses("# just a comment\n", /does not look like/);
  refuses('{"cookie": "a=b"}', /neither a list of cookies/);
  refuses("[1, 2", /not valid JSON/);
  refuses("[1, 2, 3]", /None of the entries/);
  refuses("{ not json", /not valid JSON/);
});

test("refused: more than 5000 cookies, in both formats", () => {
  const entry = { domain: ".example.com", name: "n", value: "v", path: "/" };
  refuses(JSON.stringify(Array.from({ length: MAX_COOKIES + 1 }, () => entry)), /more than 5000/);
  refuses(Array.from({ length: MAX_COOKIES + 1 }, () => row(".example.com", "TRUE", "/", "TRUE", "0", "n", "v")).join("\n"), /more than 5000/);
  assert.equal(parseCookies(JSON.stringify(Array.from({ length: MAX_COOKIES }, () => entry)), { now: NOW }).cookies.length, MAX_COOKIES);
});

test("refused: a name with a line break (an injected header line), a control character in a value or a domain, an empty name", () => {
  refuses(JSON.stringify([{ domain: ".example.com", name: `${SECRET_NAME}\nSet-Cookie: x=y`, value: "v", path: "/" }]), /control character or a line break/);
  refuses(JSON.stringify([{ domain: ".example.com", name: "n", value: `${SECRET}\r\nHost: evil`, path: "/" }]), /control character or a line break/);
  refuses(JSON.stringify([{ domain: ".example.com\n", name: "n", value: "v", path: "/" }]), /control character or a line break/);
  refuses(JSON.stringify([{ domain: ".example.com", name: "", value: SECRET, path: "/" }]), /no name/);
  refuses(JSON.stringify([{ domain: ".example.com", name: "n", value: `a${String.fromCharCode(1)}b`, path: "/" }]), /control character/);
});

test("refused: a domain that is not a host name or an IP, a path that does not start with a slash", () => {
  for (const domain of ["exa mple.com", "example.com/path", "http://example.com", "exämple.com", "-bad.example.com", "a..b.com", "[::1]", ".", "ex;ample.com"]) {
    refuses(JSON.stringify([{ domain, name: SECRET_NAME, value: SECRET, path: "/" }]), /not a host name or an IP/);
  }
  refuses(JSON.stringify([{ domain: ".example.com", name: SECRET_NAME, value: SECRET, path: "login" }]), /does not start with a slash/);
  assert.equal(parseCookies(JSON.stringify([{ domain: "127.0.0.1", name: "n", value: "v", path: "/" }, { domain: "localhost", name: "n", value: "v" }]), { now: NOW }).cookies.length, 2);
});

test("refused: a file in which nothing is usable, whether expired or unreadable", () => {
  refuses(row(".example.com", "TRUE", "/", "TRUE", String(PAST), "old", SECRET), /already expired/);
  refuses(JSON.stringify([{ domain: ".example.com", name: SECRET_NAME, value: SECRET, expirationDate: PAST }]), /already expired/);
  refuses(`${row(".example.com", "TRUE", "/", "TRUE", "0", SECRET_NAME)}\nother`, /does not look like/);
});

test("no value or name ever appears in a problem or an error, whatever is wrong", () => {
  const text = JSON.stringify([
    { domain: ".example.com", name: `bad ${SECRET_NAME}`, value: SECRET, path: "/" },
    { domain: ".example.com", name: "ok", value: "v", path: "/", secure: SECRET },
    { domain: ".example.com", name: "fine", value: "v", path: "/" },
  ]);
  const out = parseCookies(text, { now: NOW });
  assert.equal(out.cookies.length, 1);
  assert.ok(!JSON.stringify(out.problems).includes(SECRET));
  assert.ok(!JSON.stringify(out.problems).includes(SECRET_NAME));
});

test("a byte order mark is tolerated; the clock is the one given, a Date works too", () => {
  const out = parseCookies(`\ufeff${JSON.stringify([{ domain: ".example.com", name: "n", value: "v", expirationDate: FUTURE }])}`, { now: new Date(NOW) });
  assert.equal(out.cookies.length, 1);
  assert.throws(() => parseCookies(JSON.stringify([{ domain: ".example.com", name: "n", value: "v", expirationDate: FUTURE }]), { now: (FUTURE + 10) * 1000 }), /already expired/);
});

test("domainsOf counts per domain without the leading dot, most first", () => {
  const c = (domain) => ({ domain });
  assert.deepEqual(domainsOf([c(".a.example.com"), c("a.example.com"), c("b.example.org"), c(".a.example.com"), c("b.example.org")]), [{ domain: "a.example.com", count: 3 }, { domain: "b.example.org", count: 2 }]);
  assert.deepEqual(domainsOf([]), []);
});
