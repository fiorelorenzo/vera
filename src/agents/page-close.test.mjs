import { test } from "node:test";
import assert from "node:assert/strict";
import { startFakeChrome } from "./fake-cdp.fixture.mjs";
import { closePages, closePagesVia, flowTargetIds } from "./page-close.mjs";

const STATE = "k3f9x0aB7q-Zr_1w";
const REDIRECT = `http://localhost:8123/oauth2callback?state=${STATE}&code=4%2F0AbCd&scope=email`;
const SIGN_IN_RAW = `https://accounts.google.com/o/oauth2/auth?response_type=code&state=${STATE}&login_hint=a%40example.com`;
const SIGN_IN_ENCODED = `https://accounts.google.com/v3/signin/identifier?continue=${encodeURIComponent(`https://accounts.google.com/o/oauth2/auth?state=${STATE}&scope=email`)}&flowName=GlifWebSignIn`;
const SIGN_IN_TWICE = `https://accounts.google.com/signin/oauth/consent?authuser=0&part=${encodeURIComponent(`https://accounts.google.com/x?continue=${encodeURIComponent(`https://accounts.google.com/o/oauth2/auth?state=${encodeURIComponent(STATE)}`)}`)}`;
const OTHER_FLOW = `https://accounts.google.com/o/oauth2/auth?state=${"Z".repeat(16)}&login_hint=a%40example.com`;
const target = (targetId, url, type = "page") => ({ targetId, type, url, title: "" });

test("the tabs of one flow are found by its state, raw, encoded and encoded twice; another Google tab, another flow and non-page targets are not", () => {
  const targets = [
    target("redirect", REDIRECT),
    target("raw", SIGN_IN_RAW),
    target("encoded", SIGN_IN_ENCODED),
    target("twice", SIGN_IN_TWICE),
    target("inbox", "https://mail.google.com/mail/u/0/#inbox"),
    target("chooser", "https://accounts.google.com/AccountChooser?service=mail"),
    target("other-flow", OTHER_FLOW),
    target("worker", REDIRECT, "service_worker"),
    target("devtools", `devtools://x/?${STATE}`),
    target("blank", "about:blank"),
  ];
  assert.deepEqual(flowTargetIds(targets, STATE), ["redirect", "raw", "encoded", "twice"]);
  assert.deepEqual(flowTargetIds(targets, "Z".repeat(16)), ["other-flow"]);
});

test("a missing or short state matches nothing, and a malformed answer is no tabs", () => {
  const targets = [target("a", REDIRECT), target("b", "https://example.com/?s=abc")];
  for (const state of [undefined, null, "", "abc", 7]) assert.deepEqual(flowTargetIds(targets, state), []);
  assert.deepEqual(flowTargetIds(undefined, STATE), []);
  assert.deepEqual(flowTargetIds([null, { type: "page", url: REDIRECT }, target("a", "%E0%A4%A")], STATE), []);
});

test("closing over CDP closes the flow's tabs and keeps every other one", async (t) => {
  const pages = [
    { url: "https://example.com/", title: "mine" },
    { url: SIGN_IN_ENCODED, title: "Sign in" },
    { url: "https://accounts.google.com/AccountChooser", title: "other Google tab" },
    { url: REDIRECT, title: "localhost" },
  ];
  const chrome = await startFakeChrome({ pages });
  t.after(() => chrome.close());
  assert.deepEqual(await closePages({ cdpUrl: chrome.url, state: STATE }), { up: true, closed: 2 });
  assert.deepEqual(pages.map((p) => p.title), ["mine", "other Google tab"]);
  assert.deepEqual(await closePages({ cdpUrl: chrome.url, state: STATE }), { up: true, closed: 0 });
  assert.equal(chrome.closeCalls.length, 2);
});

test("when the flow's tabs are all the browser has, a blank tab is opened first so the window stays", async (t) => {
  const pages = [{ url: REDIRECT, title: "localhost" }];
  const chrome = await startFakeChrome({ pages });
  t.after(() => chrome.close());
  assert.deepEqual(await closePages({ cdpUrl: chrome.url, state: STATE }), { up: true, closed: 1 });
  assert.deepEqual(pages.map((p) => p.url), ["about:blank"]);
});

test("a tab that will not close is not counted; a browser that will not list its tabs is an error", async () => {
  const answers = {
    "Target.getTargets": { result: { targetInfos: [target("a", REDIRECT), target("b", SIGN_IN_RAW), target("c", "https://example.com/")] } },
    "Target.closeTarget": null,
  };
  const closing = [];
  const send = async (method, params) => {
    if (method === "Target.closeTarget") {
      closing.push(params.targetId);
      return params.targetId === "a" ? { error: { message: "no" } } : { result: { success: true } };
    }
    return answers[method];
  };
  assert.deepEqual(await closePagesVia({ send, state: STATE }), { up: true, closed: 1 });
  assert.deepEqual(closing, ["a", "b"], "the next tab is still tried");
  await assert.rejects(closePagesVia({ send: async () => ({ error: { message: "x" } }), state: STATE }), /would not list its tabs/);
});
