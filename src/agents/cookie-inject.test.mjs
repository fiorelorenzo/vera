import { test } from "node:test";
import assert from "node:assert/strict";
import { injectCookies, toCdpCookie } from "./cookie-inject.mjs";
import { startFakeChrome } from "./fake-cdp.fixture.mjs";

const cookie = (over = {}) => ({ name: "sid", value: "v-1", domain: ".example.com", path: "/", secure: true, httpOnly: true, ...over });

test("sameSite: unspecified and non-secure None are sent with none, a secure None and Lax and Strict as they are", () => {
  assert.equal("sameSite" in toCdpCookie(cookie({ secure: false })), false);
  assert.equal("sameSite" in toCdpCookie(cookie({ secure: false, sameSite: "None" })), false);
  assert.equal(toCdpCookie(cookie({ sameSite: "None" })).sameSite, "None");
  assert.equal(toCdpCookie(cookie({ secure: false, sameSite: "Lax" })).sameSite, "Lax");
  assert.equal(toCdpCookie(cookie({ secure: false, sameSite: "Strict" })).sameSite, "Strict");
});

test("a __Host- cookie goes with a url, secure, path / and no domain; any other keeps its domain and its leading dot", () => {
  const host = toCdpCookie(cookie({ name: "__Host-s", secure: false, domain: ".example.com", path: "/app" }));
  assert.deepEqual(host, { name: "__Host-s", value: "v-1", path: "/", secure: true, httpOnly: true, url: "https://example.com/" });
  const plain = toCdpCookie(cookie({ domain: ".example.com", path: "/a", expires: 1900000000 }));
  assert.equal(plain.domain, ".example.com");
  assert.equal(plain.url, undefined);
  assert.equal(plain.path, "/a");
  assert.equal(plain.expires, 1900000000);
  assert.equal("expires" in toCdpCookie(cookie()), false, "a session cookie carries no expiry");
});

test("the store is read back: what landed is counted per domain, what Chrome silently dropped is named by its domain", async (t) => {
  const chrome = await startFakeChrome({ drop: ["ghost"] });
  t.after(() => chrome.close());
  const result = await injectCookies({
    cdpUrl: chrome.url,
    cookies: [cookie(), cookie({ name: "b", domain: ".example.com" }), cookie({ name: "c", domain: "www.example.org" }), cookie({ name: "ghost", domain: "lost.example.net" })],
  });
  const { cookies: stored, ...counts } = result;
  assert.ok(stored.length > 0 && stored.every((c) => !("value" in c)), "the whole store comes back as names, domains and expiry, never a value");
  assert.deepEqual(counts, { total: 4, landed: 3, rejectedDomains: ["lost.example.net"], domains: [{ domain: "example.com", count: 2 }, { domain: "www.example.org", count: 1 }] });
  assert.equal(chrome.setCalls.length, 1, "one batch when Chrome accepts it");
});

test("the real rules hold against a Chrome that enforces them: __Host- lands via url, a non-secure None lands without sameSite", async (t) => {
  const chrome = await startFakeChrome();
  t.after(() => chrome.close());
  const result = await injectCookies({
    cdpUrl: chrome.url,
    cookies: [cookie({ name: "__Host-s", domain: ".example.com" }), cookie({ name: "n", secure: false, sameSite: "None", domain: "example.com" }), cookie({ name: "u", secure: false, domain: "example.com" })],
  });
  assert.equal(result.landed, 3);
  assert.deepEqual(result.rejectedDomains, []);
  assert.equal(chrome.store.get("example.com|__Host-s|/").secure, true);
});

test("a refused batch is retried one cookie at a time: everything valid still lands, the refused one is reported", async (t) => {
  const chrome = await startFakeChrome({ refuse: ["bad"] });
  t.after(() => chrome.close());
  const result = await injectCookies({ cdpUrl: chrome.url, cookies: [cookie({ name: "a" }), cookie({ name: "bad", domain: "refused.example.com" }), cookie({ name: "c", domain: "other.example.com" })] });
  assert.equal(result.total, 3);
  assert.equal(result.landed, 2);
  assert.deepEqual(result.rejectedDomains, ["refused.example.com"]);
  assert.equal(chrome.setCalls.length, 1 + 3, "the batch, then one call each");
});

test("the same cookie twice is one cookie and the last wins; counts are of what the store can hold", async (t) => {
  const chrome = await startFakeChrome();
  t.after(() => chrome.close());
  const result = await injectCookies({ cdpUrl: chrome.url, cookies: [cookie({ value: "old" }), cookie({ value: "new" })] });
  assert.deepEqual({ total: result.total, landed: result.landed }, { total: 1, landed: 1 });
  assert.equal(chrome.store.get(".example.com|sid|/").value, "new");
});

test("nothing to import is a zero result and never touches the browser", async () => {
  assert.deepEqual(await injectCookies({ cdpUrl: "http://127.0.0.1:1", cookies: [] }), { total: 0, landed: 0, rejectedDomains: [], domains: [] });
});

test("a browser that is not there is an error that carries no cookie data", async () => {
  await assert.rejects(
    () => injectCookies({ cdpUrl: "http://127.0.0.1:1", cookies: [cookie({ value: "SECRET-VALUE-123" })] }),
    (err) => !/SECRET-VALUE-123/.test(String(err.message)) && !/SECRET-VALUE-123/.test(String(err.cause?.message ?? "")),
  );
});
