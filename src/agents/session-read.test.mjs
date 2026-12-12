import { test } from "node:test";
import assert from "node:assert/strict";
import { injectCookies } from "./cookie-inject.mjs";
import { startFakeChrome } from "./fake-cdp.fixture.mjs";
import { readSession, readSessionVia } from "./session-read.mjs";

const VALUE = "value-that-must-never-leave-the-browser";
const cookie = (over = {}) => ({ name: "sid", value: VALUE, domain: ".example.com", path: "/", secure: true, httpOnly: true, ...over });

test("a session read gives each cookie's name, domain and expiry and the open web tabs, and never a value", async (t) => {
  const chrome = await startFakeChrome({
    pages: [
      { url: "https://mail.google.com/", title: "Inbox - a@example.com - Gmail" },
      { url: "chrome://settings", title: "Settings" },
      { url: "https://x.example/", title: "bg", type: "service_worker" },
    ],
  });
  t.after(() => chrome.close());
  await injectCookies({ cdpUrl: chrome.url, cookies: [cookie({ expires: 1900000000 }), cookie({ name: "tmp", domain: "www.example.org" })] });
  const read = await readSession({ cdpUrl: chrome.url });
  assert.equal(read.up, true);
  assert.deepEqual(read.cookies.map((c) => [c.domain, c.name, c.expires]).sort(), [[".example.com", "sid", 1900000000], ["www.example.org", "tmp", null]].sort());
  assert.ok(read.cookies.every((c) => Object.keys(c).sort().join() === "domain,expires,httpOnly,name,path,secure"));
  assert.deepEqual(read.pages, [{ url: "https://mail.google.com/", title: "Inbox - a@example.com - Gmail" }]);
  assert.ok(!JSON.stringify(read).includes(VALUE));
});

test("a browser that will not list its cookies is an error, not an empty list; one that will not list its tabs gives no tabs", async () => {
  await assert.rejects(() => readSessionVia({ send: async () => ({ error: { message: "no" } }) }), /would not list its cookies/);
  const read = await readSessionVia({
    send: async (method) => {
      if (method === "Target.getTargets") throw new Error("door shut");
      return { result: { cookies: [{ name: "a", domain: "x.com", value: VALUE }] } };
    },
  });
  assert.deepEqual(read.pages, []);
  assert.equal(read.cookies.length, 1);
  assert.ok(!JSON.stringify(read).includes(VALUE));
});
