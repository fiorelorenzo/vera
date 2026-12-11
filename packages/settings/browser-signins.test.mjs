import test from "node:test";
import assert from "node:assert/strict";
import { detectSignIns } from "./browser-signins.mjs";

const NOW = new Date("2026-11-01T10:00:00Z");
const SOON = Math.floor(NOW.getTime() / 1000) + 86400;
const PAST = Math.floor(NOW.getTime() / 1000) - 60;
const cookie = (domain, name, over = {}) => ({ domain, name, path: "/", secure: true, httpOnly: true, expires: SOON, ...over });
const detect = (cookies, pages = [], previous = []) => detectSignIns({ cookies, pages, now: NOW, previous });
const keys = (items) => items.map((i) => `${i.key}:${i.account ?? ""}`);

test("a known service is signed in when one of its session cookies is live on one of its hosts", () => {
  const items = detect([cookie(".github.com", "user_session"), cookie(".github.com", "_octo", { httpOnly: false }), cookie(".google.com", "SAPISID")]);
  assert.deepEqual(keys(items), ["google:", "github:"]);
  assert.equal(items[0].known, true);
  assert.equal(items[0].site, "google.com");
  assert.equal(items[0].expiresAt, new Date(SOON * 1000).toISOString());
  assert.equal(items[0].since, NOW.toISOString());
});

test("signed out: tracking and preference cookies of a known service, and no cookies at all, are no sign-in", () => {
  assert.deepEqual(detect([cookie(".github.com", "_octo"), cookie(".github.com", "logged_in"), cookie(".google.com", "NID"), cookie(".google.com", "CONSENT")]), []);
  assert.deepEqual(detect([]), []);
});

test("an expired session cookie is no sign-in, a session cookie (no expiry) is", () => {
  assert.deepEqual(detect([cookie(".github.com", "user_session", { expires: PAST })]), []);
  const items = detect([cookie(".github.com", "user_session", { expires: null })]);
  assert.deepEqual(keys(items), ["github:"]);
  assert.equal(items[0].expiresAt, null);
  const mixed = detect([cookie(".slack.com", "d", { expires: PAST }), cookie(".slack.com", "d", { expires: SOON, path: "/x" })]);
  assert.deepEqual(keys(mixed), ["slack:"], "one live one is enough, the expired one is ignored");
});

test("an unknown site with a live HttpOnly session-like cookie is listed by its site as signed in, account unknown", () => {
  const items = detect([cookie("app.acme-tools.io", "sessionid"), cookie(".acme-tools.io", "auth_token"), cookie(".shop.example.co.uk", "PHPSESSID"), cookie(".acme-tools.io", "csrf_session", { httpOnly: true }), cookie(".news.example.org", "_ga"), cookie(".blog.example.org", "session", { httpOnly: false })]);
  assert.deepEqual(items.map((i) => [i.key, i.name, i.known, i.account]), [
    ["site:acme-tools.io", "acme-tools.io", false, null],
    ["site:example.co.uk", "example.co.uk", false, null],
  ]);
  assert.deepEqual(detect([cookie("localhost", "sessionid"), cookie("127.0.0.1", "sessionid")]), [], "an address with no site name is not a site");
});

test("the account shows only where an open tab shows it, and a service's other tabs say nothing", () => {
  const pages = [
    { url: "https://mail.google.com/mail/u/0/#inbox", title: "Inbox (12) - Lorenzo.Test@Example.com - Gmail" },
    { url: "https://example.org/", title: "mail me at stranger@example.net" },
    { url: "https://linear.app/acme/team/ENG/active", title: "Active - Linear" },
    { url: "https://linear.app/login", title: "Log in" },
  ];
  const items = detect([cookie(".google.com", "SID"), cookie(".linear.app", "linear_session"), cookie(".github.com", "user_session")], pages);
  assert.deepEqual(keys(items), ["google:lorenzo.test@example.com", "github:", "linear:acme"]);
});

test("an Atlassian site is read from the session cookie's domain, a Slack workspace from its tab's title", () => {
  const items = detect([cookie("acme.atlassian.net", "cloud.session.token"), cookie(".slack.com", "d")], [{ url: "https://app.slack.com/client/T0/C0", title: "general - Acme HQ - 3 new items - Slack" }]);
  assert.deepEqual([...keys(items)].sort(), ["atlassian:acme", "slack:Acme HQ"]);
});

test("an account seen before is kept while the service stays signed in with no tab open, and goes with the sign-in", () => {
  const first = detect([cookie(".google.com", "SID")], [{ url: "https://mail.google.com/", title: "Inbox - a@example.com - Gmail" }]);
  const later = new Date(NOW.getTime() + 600_000);
  const again = detectSignIns({ cookies: [cookie(".google.com", "SID")], pages: [], now: later, previous: first });
  assert.deepEqual(keys(again), ["google:a@example.com"]);
  assert.equal(again[0].since, NOW.toISOString(), "first seen stays first seen");
  assert.deepEqual(detectSignIns({ cookies: [], pages: [], now: later, previous: again }), []);
});

test("nothing odd gets through as an account: control characters are dropped and a long title segment is cut", () => {
  const items = detect([cookie(".slack.com", "d")], [{ url: "https://app.slack.com/x", title: `a - ${"W".repeat(200)}\u0007 - Slack` }]);
  assert.ok(items[0].account.length <= 80);
  assert.ok(!/[\u0000-\u001f]/.test(items[0].account));
});
