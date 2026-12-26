// A reading that cannot be had is given up in time and says why, nothing is reloaded or closed by itself, a call that
// comes while the browser server is held is answered at once, and `close_page` is the way out, only where it is safe
// (`mcp-shim.mjs`, `page-state.mjs`). A real shim in front of a fake browser server that holds one call at a time, as the
// real one does, and a fake debugging port whose pages are stuck the ways Chrome's are.
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createServer } from "node:http";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { onLines } from "./lines.mjs";
import { startFakeProfile } from "./fake-profile.fixture.mjs";

const SHIM = join(dirname(fileURLToPath(import.meta.url)), "mcp-shim.mjs");
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const LIMIT_MS = 1200;
const TREE = 'uid=7_0 RootWebArea "Shop"\n  uid=7_1 button "Paga ora"';
const SITE = "https://home.example.test/";
const OPENED = "https://shop.example.test/basket";

// One call at a time. `until` names a file: the call is held until it exists. `taken` names one written when it arrives.
// The shim's own `list_pages` lists what the port does: the second tab once a `new_page` opened it.
const FAKE_BROWSER = `
import { existsSync, writeFileSync } from "node:fs";
import { createInterface } from "node:readline";
let tail = Promise.resolve();
let opened = false;
// Gone with its shim: a held call would otherwise keep this process polling for good.
createInterface({ input: process.stdin }).on("close", () => process.exit(0)).on("line", (l) => {
  const m = JSON.parse(l);
  if (m.method !== "tools/call") return;
  const a = m.params.arguments ?? {};
  const own = String(m.id).startsWith("vera-secret-");
  if (a.taken) writeFileSync(a.taken, "");
  tail = tail.then(async () => {
    while (a.until && !existsSync(a.until)) await new Promise((r) => setTimeout(r, 20));
    opened ||= m.params.name === "new_page";
    let text = a.until ? ${JSON.stringify(TREE)} : "answer to " + m.params.name;
    if (m.params.name === "new_page") text = "## Pages\\n1: ${SITE}\\n2: ${OPENED} [selected]";
    if (own && m.params.name === "list_pages") text = "## Pages\\n1: ${SITE} [selected]\\n" + (opened ? "2: ${OPENED}\\n3" : "2") + ": chrome://settings/";
    if (own && m.params.name === "evaluate_script") text = "\`\`\`json\\n" + JSON.stringify({ ok: true, origin: "https://shop.example.test", type: "password", title: "Sign in" }) + "\\n\`\`\`";
    console.log(JSON.stringify({ jsonrpc: "2.0", id: m.id, result: { isError: false, content: [{ type: "text", text }] } }));
  });
});
`;

/** `control` is mutable: `held` refuses every check, `heldAtClose` only the one asked right before a picture or a close, and `meanwhile` runs while that one is asked. */
async function boot(t, { stuck = {}, front = null, control = {}, brokerMs = 0, close = "works", secret = false } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "shim-unread-"));
  const until = join(dir, "freed");
  const pages = [{ id: "PAGE0001", url: SITE }];
  const profile = await startFakeProfile({ pages, stuck, front, close, onClose: () => writeFileSync(until, "") });
  const posts = [];
  const service = createServer((req, res) => {
    let body = "";
    req.on("data", (d) => (body += d));
    req.on("end", async () => {
      if (req.url.endsWith("/policy")) return void res.writeHead(404).end();
      const parsed = body ? JSON.parse(body) : {};
      posts.push({ url: req.url, body: parsed });
      if (req.url === "/ensure") await sleep(brokerMs);
      res.writeHead(200, { "content-type": "application/json" });
      if (req.url.endsWith("/control")) {
        if (parsed.tool === "browser_frame") await control.meanwhile?.();
        const held = control.held || (control.heldAtClose && parsed.tool === "browser_frame");
        return void res.end(JSON.stringify({ allowed: !held, code: "handoff_open", reason: "held" }));
      }
      res.end(JSON.stringify({ ok: true, approved: true, requestId: "0b9c6f1e-2222-4333-8444-555566667777", profile: "personal", status: "pending" }));
    });
  });
  await new Promise((r) => service.listen(0, "127.0.0.1", r));
  const fake = join(dir, "fake-browser.mjs");
  writeFileSync(fake, FAKE_BROWSER);
  const base = `http://127.0.0.1:${service.address().port}`;
  const shim = spawn(process.execPath, [SHIM, "--turn-tabs", ...(secret ? ["--secret-tools"] : []), "--", process.execPath, fake, "--browserUrl", profile.url], {
    env: { ...process.env, BROWSER_GATE_URL: `${base}/browser-gate`, BROWSER_BROKER_URL: `${base}/ensure`, BROWSER_READ_LIMIT_MS: String(LIMIT_MS), BROWSER_INTERNAL_LIST_TIMEOUT_MS: "2000", ...(front ? { BROWSER_TOKEN: front.token } : {}) },
    stdio: ["pipe", "pipe", "ignore"],
  });
  const replies = [];
  onLines(shim.stdout, (line) => replies.push({ msg: JSON.parse(line), at: Date.now() }));
  t.after(async () => {
    shim.kill();
    service.closeAllConnections();
    service.close();
    await profile.close();
    rmSync(dir, { recursive: true, force: true });
  });
  const write = (message) => shim.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", ...message })}\n`);
  let seq = 0;
  /** Sends a call; `answer()` waits for its reply. */
  const send = (name, args = {}, conversation = "conv-1") => {
    const id = ++seq;
    const sent = Date.now();
    write({ id, method: "tools/call", params: { name, arguments: args, _meta: { "librechat/conversationId": conversation } } });
    return {
      id,
      cancel: () => write({ method: "notifications/cancelled", params: { requestId: id } }),
      async answer(waitMs = 15_000) {
        const found = () => replies.find((r) => r.msg.id === id);
        for (const end = Date.now() + waitMs; !found(); await sleep(10)) if (Date.now() > end) throw new Error(`no reply to ${name}`);
        const { msg, at } = found();
        return { isError: msg.result.isError === true, text: msg.result.content.map((c) => c.text).join("\n"), ms: at - sent };
      },
    };
  };
  const seen = async (path) => {
    for (const end = Date.now() + 10_000; !existsSync(path); await sleep(10)) assert.ok(Date.now() < end, `${path} was never written`);
  };
  /** The conversation opens the tab the browser server numbers 2. */
  const openTab = async (conversation = "conv-1") => {
    const [taken, loaded] = [join(dir, "opening"), join(dir, "loaded")];
    const call = send("new_page", { url: OPENED, taken, until: loaded }, conversation);
    await seen(taken);
    pages.push({ id: "PAGE0002", url: OPENED });
    writeFileSync(loaded, "");
    assert.equal((await call.answer()).isError, false);
  };
  return { send, openTab, seen, profile, posts, replies, until, dir };
}

const nothingTouched = (s) => {
  assert.deepEqual(s.profile.closed, []);
  assert.ok(!s.profile.methods().includes("Page.reload"), "a page was reloaded");
};

for (const [state, said] of [["busy", /that page does not answer: a script keeps it busy, or it has a dialog open.*goes on by itself.*close_page with pageId 2/s], ["crashed", /that page has crashed.*does not come back.*close_page with pageId 2/s]]) {
  test(`a reading of a ${state} page is given up and says so, and nothing is touched`, { timeout: 60_000 }, async (t) => {
    const s = await boot(t, { stuck: { PAGE0002: state } });
    await s.openTab();
    const read = await s.send("take_snapshot", { pageId: 2, until: s.until }).answer();
    assert.equal(read.isError, true);
    assert.match(read.text, /`take_snapshot` was given up.*on `take_snapshot` on page 2/s);
    assert.match(read.text, said);
    assert.ok(read.ms >= LIMIT_MS && read.ms < 20_000, `answered after ${read.ms} ms`);
    nothingTouched(s);
  });
}

test("while the browser server is held a further call is answered at once, and all works again when the page answers", { timeout: 60_000 }, async (t) => {
  const s = await boot(t, { stuck: { PAGE0002: "busy" } });
  await s.openTab();
  await s.send("take_snapshot", { pageId: 2, until: s.until }).answer();
  for (const [name, args] of [["list_pages", {}], ["click", { pageId: 1, uid: "1" }], ["close_page", { pageId: 1 }]]) {
    const next = await s.send(name, args).answer();
    assert.match(next.text, new RegExp(`\`${name}\` was not run.*on \`take_snapshot\` on page 2 for \\d+ s.*goes on by itself`, "s"));
    assert.ok(next.ms < LIMIT_MS, `answered after ${next.ms} ms`);
  }
  nothingTouched(s);
  writeFileSync(s.until, "");
  await sleep(200);
  assert.equal((await s.send("list_pages").answer()).text, "answer to list_pages");
});

for (const front of [null, { token: `front-token-${"x".repeat(24)}` }]) {
  test(`close_page of the page that holds the server closes it${front ? " through a container front's raw door" : ""}, and the next call works`, { timeout: 60_000 }, async (t) => {
    const s = await boot(t, { stuck: { PAGE0002: "busy" }, front });
    await s.openTab();
    await s.send("take_snapshot", { pageId: 2, until: s.until }).answer();
    const closed = await s.send("close_page", { pageId: 2 }).answer();
    assert.match(closed.text, /Closed page 2\. What was typed or half done on that tab is lost/);
    assert.equal(closed.isError, false);
    assert.deepEqual(s.profile.closed, ["PAGE0002"]);
    assert.equal((await s.send("list_pages").answer()).text, "answer to list_pages");
  });
}

/** Holds the server with a reading of tab 2 and asks for its close. */
async function closeHeldTab(s, conversation) {
  await s.send("take_snapshot", { pageId: 2, until: s.until }, conversation).answer();
  return s.send("close_page", { pageId: 2 }, conversation).answer();
}

test("a close is not carried out once the server has moved on to an action queued behind the held reading", { timeout: 60_000 }, async (t) => {
  const control = {};
  const s = await boot(t, { stuck: { PAGE0002: "busy" }, control });
  await s.openTab();
  const [reading, clicked] = [join(s.dir, "reading"), join(s.dir, "clicked")];
  const read = s.send("take_snapshot", { pageId: 2, until: s.until, taken: reading });
  await s.seen(reading);
  const click = s.send("click", { pageId: 2, uid: "1", until: join(s.dir, "click-done"), taken: clicked });
  await s.seen(clicked);
  await read.answer();
  // The held reading is answered while the close is being checked, and the click behind it starts.
  control.meanwhile = async () => {
    writeFileSync(s.until, "");
    await sleep(300);
  };
  assert.match((await s.send("close_page", { pageId: 2 }).answer()).text, /Not closed: the browser server has moved on/);
  nothingTouched(s);
  writeFileSync(join(s.dir, "click-done"), "");
  await click.answer();
});

test("a reading that is only slow, on a page that answers, is not told to close the page", { timeout: 60_000 }, async (t) => {
  const s = await boot(t);
  await s.openTab();
  const read = await s.send("take_snapshot", { pageId: 2, until: s.until }).answer();
  assert.match(read.text, /that page answers/);
  assert.doesNotMatch(read.text, /close_page/);
  assert.doesNotMatch((await s.send("list_pages").answer()).text, /close_page/);
});

test("a tab another chat opened is not closed", { timeout: 60_000 }, async (t) => {
  const s = await boot(t, { stuck: { PAGE0002: "busy" } });
  await s.openTab("conv-2");
  const answer = await closeHeldTab(s, "conv-1");
  assert.match(answer.text, /Not closed: this chat did not open that tab/);
  nothingTouched(s);
});

test("nothing is closed once a person holds the screen", { timeout: 60_000 }, async (t) => {
  const control = {};
  const s = await boot(t, { stuck: { PAGE0002: "busy" }, control });
  await s.openTab();
  control.heldAtClose = true;
  const answer = await closeHeldTab(s);
  assert.match(answer.text, /Not closed: a person holds the screen/);
  assert.match((await s.send("list_pages").answer()).text, /was not run/);
  nothingTouched(s);
});

test("nothing is closed while a password is held or asked for", { timeout: 60_000 }, async (t) => {
  const s = await boot(t, { stuck: { PAGE0002: "busy" }, secret: true });
  await s.openTab();
  const asked = await s.send("request_secret", { pageId: 2, uid: "1_1", label: "Shop", reason: "sign in" }).answer();
  assert.match(asked.text, /Asked the person/);
  assert.match((await closeHeldTab(s)).text, /Not closed: a password is held or being asked for/);
  nothingTouched(s);
});

test("a cancelled action still holds its tab: neither it nor the tab it is queued behind is closed", { timeout: 60_000 }, async (t) => {
  const s = await boot(t, { stuck: { PAGE0002: "busy" } });
  await s.openTab();
  const taken = join(s.dir, "clicked");
  const click = s.send("click", { pageId: 2, uid: "1", until: s.until, taken });
  await s.seen(taken);
  click.cancel();
  const read = await s.send("take_snapshot", { pageId: 2 }).answer();
  assert.match(read.text, /on `click` on page 2.*may or may not have happened/s);
  assert.match((await s.send("close_page", { pageId: 2 }).answer()).text, /Not closed: an action may still be happening/);
  nothingTouched(s);
});

test("an action cancelled while queued behind the held reading keeps the tab open too", { timeout: 60_000 }, async (t) => {
  const s = await boot(t, { stuck: { PAGE0002: "busy" } });
  await s.openTab();
  const [reading, clicked] = [join(s.dir, "reading"), join(s.dir, "clicked")];
  const read = s.send("take_snapshot", { pageId: 2, until: s.until, taken: reading });
  await s.seen(reading);
  const click = s.send("click", { pageId: 2, uid: "1", taken: clicked });
  await s.seen(clicked);
  click.cancel();
  await read.answer();
  assert.match((await s.send("close_page", { pageId: 2 }).answer()).text, /Not closed: an action may still be happening/);
  nothingTouched(s);
});

for (const close of ["refused", "ignored"]) {
  test(`a close the browser ${close === "refused" ? "answers with an error" : "answers and does not do"} is not reported as closed`, { timeout: 60_000 }, async (t) => {
    const s = await boot(t, { stuck: { PAGE0002: "busy" }, close });
    await s.openTab();
    const answer = await closeHeldTab(s);
    assert.equal(answer.isError, true);
    assert.match(answer.text, /Not closed: the browser did not close the tab/);
    assert.doesNotMatch(answer.text, /Closed page/);
  });
}

test("a late answer to a reading given up reaches nobody and is not a read page; its labels still reach the gate", { timeout: 60_000 }, async (t) => {
  const s = await boot(t);
  const call = s.send("take_snapshot", { until: s.until });
  assert.match((await call.answer()).text, /every tab answers/);
  writeFileSync(s.until, "");
  await sleep(200);
  // The uid is one only the late tree holds: the guard has it, so the click is judged and runs.
  assert.equal((await s.send("click", { uid: "7_1" }).answer()).text, "answer to click");
  assert.equal(s.posts.find((p) => p.url.endsWith("/control") && p.body.tool === "click").body.lastSnapshotAt, null);
  assert.equal(s.replies.filter((r) => r.msg.id === call.id).length, 1);
  assert.ok(!s.replies.some((r) => JSON.stringify(r.msg).includes("Paga ora")), "the late tree went to nobody");
  for (const end = Date.now() + 5000; !s.posts.some((p) => p.url.endsWith("/snapshot") && JSON.stringify(p.body).includes("Paga ora")); await sleep(10)) assert.ok(Date.now() < end, "the late labels were not posted");
});

test("a reading behind an action that is still running is given up, and the action is left alone", { timeout: 60_000 }, async (t) => {
  const s = await boot(t, { stuck: { PAGE0002: "busy" } });
  await s.openTab();
  const taken = join(s.dir, "clicked");
  const click = s.send("click", { pageId: 2, uid: "1", until: s.until, taken });
  await s.seen(taken);
  const read = await s.send("take_snapshot", { pageId: 2 }).answer();
  assert.match(read.text, /on `click` on page 2.*may or may not have happened/s);
  assert.match((await s.send("close_page", { pageId: 2 }).answer()).text, /Not closed: an action may still be happening/);
  nothingTouched(s);
  assert.equal(s.replies.filter((r) => r.msg.id === click.id).length, 0, "the action was not given up");
  writeFileSync(s.until, "");
  assert.equal((await click.answer()).isError, false);
});

test("a reading whose profile is still starting is given up and never sent", { timeout: 60_000 }, async (t) => {
  const s = await boot(t, { brokerMs: LIMIT_MS + 1000 });
  const read = await s.send("take_snapshot", { until: s.until }).answer();
  assert.match(read.text, /still starting/);
  await sleep(1500);
  writeFileSync(s.until, "");
  // Had the call been forwarded when the profile came up, it would be answered before this one.
  await s.send("list_pages").answer();
  assert.ok(!s.posts.some((p) => p.url.endsWith("/snapshot") && JSON.stringify(p.body).includes("Paga ora")));
});

test("wait_for waits as long as it says, and a call behind it is not taken for a hung browser", { timeout: 60_000 }, async (t) => {
  const s = await boot(t);
  const call = s.send("wait_for", { text: ["x"], timeout: 4000, until: s.until });
  await sleep(100);
  for (let i = 0; i < 2; i++) {
    const behind = await s.send("list_pages").answer();
    assert.match(behind.text, /was given up.*on `wait_for`.*Call the tool again in a moment/s);
  }
  writeFileSync(s.until, "");
  const read = await call.answer();
  assert.deepEqual({ isError: read.isError, hasTree: read.text.includes("Paga ora") }, { isError: false, hasTree: true });
});
