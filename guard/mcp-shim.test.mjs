// The challenge route and the audit log at the shim itself: a real shim process in front of a fake browser server,
// talking to a fake escalation service. What is asserted is what leaves the process: the requests
// the service receives and the tool results the model reads.
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createServer } from "node:http";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const SHIM = join(dirname(fileURLToPath(import.meta.url)), "mcp-shim.mjs");

// Answers every tools/call with the text its `pageHex` argument carries (hex, so a rendered page may hold line breaks the
// shim refuses in a real argument): the page it "renders".
const FAKE_CHROME = `
import { createInterface } from "node:readline";
createInterface({ input: process.stdin }).on("line", (l) => {
  const m = JSON.parse(l);
  const a = m.params?.arguments ?? {};
  console.log(JSON.stringify({ jsonrpc: "2.0", id: m.id, result: { isError: a.fail === true, content: [{ type: "text", text: a.echo === true ? JSON.stringify(a) : a.pageHex ? Buffer.from(a.pageHex, "hex").toString() : "ok" }] } }));
});
`;

// `pages`: the open pages the fake debugging port lists (`/json/list`); none by default. The shim is always pointed at that fake port, never at the default 9391 of a real Chrome.
async function withShim(t, env, fn, { pages = [] } = {}) {
  const cdp = createServer((req, res) => {
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify(pages.map((p, i) => ({ id: `p${i}`, type: "page", url: p.url, title: p.title ?? "" }))));
  });
  await new Promise((r) => cdp.listen(0, "127.0.0.1", r));
  const dir = mkdtempSync(join(tmpdir(), "shim-test-"));
  const child = join(dir, "fake-chrome.mjs");
  writeFileSync(child, FAKE_CHROME);
  const seen = [];
  const answers = { challenge: { raised: true, message: "A handoff was raised. Wait for the owner." } };
  const service = createServer((req, res) => {
    let body = "";
    req.on("data", (d) => (body += d));
    req.on("end", () => {
      if (req.url.endsWith("/health")) {
        if (answers.healthDown) return void res.destroy();
        res.writeHead(200, { "content-type": "application/json" });
        return void res.end(JSON.stringify(answers.health ?? { ok: true }));
      }
      if (req.url.endsWith("/policy")) {
        if (!answers.policy) return void res.writeHead(404).end();
        res.writeHead(200, { "content-type": "application/json" });
        return void res.end(JSON.stringify(answers.policy));
      }
      const parsed = JSON.parse(body);
      seen.push({ url: req.url, body: parsed });
      if (parsed.snapshot && answers.failSnapshot > 0) {
        answers.failSnapshot--;
        return void res.writeHead(500).end();
      }
      res.writeHead(200, { "content-type": "application/json" });
      if (req.url.endsWith("/challenge")) res.end(JSON.stringify(answers.challenge));
      else if (req.url.endsWith("/outcome")) res.end(JSON.stringify({ ok: true }));
      else if (req.url.endsWith("/browser-gate") && answers.gate) res.end(JSON.stringify(answers.gate));
      else res.end(JSON.stringify({ gated: false, approved: true, decisionId: "dec-1" }));
    });
  });
  await new Promise((r) => service.listen(0, "127.0.0.1", r));
  const port = service.address().port;
  const shim = spawn(process.execPath, [SHIM, "--", process.execPath, child, "--browserUrl", `http://127.0.0.1:${cdp.address().port}`], {
    env: { ...process.env, BROWSER_GATE_URL: `http://127.0.0.1:${port}/browser-gate`, BROWSER_BROKER_URL: "http://127.0.0.1:1/ensure", BROWSER_BROKER_TIMEOUT_MS: "300", ...env },
    stdio: ["pipe", "pipe", "ignore"],
  });
  const replies = new Map();
  let buf = "";
  shim.stdout.on("data", (d) => {
    buf += d;
    let i;
    while ((i = buf.indexOf("\n")) >= 0) {
      const msg = JSON.parse(buf.slice(0, i));
      buf = buf.slice(i + 1);
      replies.set(msg.id, msg);
    }
  });
  t.after(() => {
    shim.kill();
    service.close();
    cdp.close();
    rmSync(dir, { recursive: true, force: true });
  });
  const call = async (id, name, rawArgs) => {
    const { page, ...rest } = rawArgs ?? {};
    const args = page === undefined ? rest : { ...rest, pageHex: Buffer.from(page).toString("hex") };
    shim.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id, method: "tools/call", params: { name, arguments: args } })}\n`);
    const deadline = Date.now() + 8000;
    while (!replies.has(id)) {
      if (Date.now() > deadline) throw new Error(`no reply to ${name}`);
      await new Promise((r) => setTimeout(r, 25));
    }
    return replies.get(id).result;
  };
  return fn({ call, seen, answers, port, cdpPort: cdp.address().port });
}

const textOf = (result) => result.content.map((c) => c.text).join("\n");

test("a page that serves a challenge raises a handoff request without the model asking, and the model is told to wait", async (t) => {
  await withShim(t, { BROWSER_INITIATOR: "worker", BROWSER_RUN_ID: "run-5" }, async ({ call, seen, cdpPort }) => {
    const result = await call(1, "take_snapshot", { page: 'uid=1_0 RootWebArea "Just a moment..."\n  uid=1_2 StaticText "Verifica che sei un essere umano"' });
    const requests = seen.filter((s) => s.url.endsWith("/challenge"));
    assert.equal(requests.length, 1);
    assert.equal(requests[0].body.cdpPort, cdpPort);
    assert.equal(requests[0].body.tool, "take_snapshot");
    assert.match(requests[0].body.signal, /^(marker|phrase):/);
    assert.equal(requests[0].body.initiator, "worker");
    assert.equal(requests[0].body.runId, "run-5");
    assert.match(textOf(result), /Verifica che sei un essere umano/, "the page content must still reach the model");
    assert.match(textOf(result), /A handoff was raised\. Wait for the owner\./);
  });
});

test("a normal page, and a challenge-shaped string from a tool that does not render pages, raise nothing", async (t) => {
  await withShim(t, {}, async ({ call, seen }) => {
    const normal = await call(1, "take_snapshot", { page: 'uid=1_0 RootWebArea "Inbox"\n  uid=1_1 link "Compose"' });
    assert.equal(textOf(normal), 'uid=1_0 RootWebArea "Inbox"\n  uid=1_1 link "Compose"');
    await call(2, "take_screenshot", { page: "Verify you are human" });
    await call(3, "take_snapshot", { page: "Verify you are human", fail: true });
    assert.equal(seen.filter((s) => s.url.endsWith("/challenge")).length, 0);
  });
});

test("a challenge when the service cannot answer still tells the model to stop, and returns the page", async (t) => {
  await withShim(t, {}, async ({ call, answers }) => {
    answers.challenge = "not an object";
    const result = await call(1, "navigate_page", { page: "Verifying you are human" });
    assert.match(textOf(result), /Verifying you are human/);
    assert.match(textOf(result), /no handoff could be raised/);
  });
});

test("the initiator is the launcher's environment and the outcome of an allowed call is reported against its decision", async (t) => {
  await withShim(t, { BROWSER_INITIATOR: "scheduled" }, async ({ call, seen }) => {
    await call(1, "fill", { uid: "1", value: "x", initiator: "person" });
    await call(2, "click", { uid: "2", fail: true, initiator: "person" });
    const gateCalls = seen.filter((s) => s.url.endsWith("/browser-gate"));
    assert.deepEqual(gateCalls.map((s) => s.body.initiator), ["scheduled", "scheduled"], "a tool argument relabelled the initiator");
    // The outcome reports are fire-and-forget; give them a beat.
    await new Promise((r) => setTimeout(r, 200));
    const outcomes = seen.filter((s) => s.url.endsWith("/browser-gate/outcome")).map((s) => [s.body.tool, s.body.ok, s.body.decisionId]).sort();
    assert.deepEqual(outcomes, [["click", false, "dec-1"], ["fill", true, "dec-1"]]);
  });
});

const SNAP = (...buttons) => ['uid=4_0 RootWebArea "Billing" url="https://example.test/billing"', ...buttons.map(([uid, role, name]) => `  uid=${uid} ${role} "${name}"`)].join("\n");

test("the pre-filter judges a click by the label its uid had in the last snapshot, and folds the typographic apostrophe", async (t) => {
  const { browserPolicy } = await import("../src/services/escalation/browser-gate.mjs");
  await withShim(t, { BROWSER_INITIATOR: "person" }, async ({ call, seen, answers }) => {
    answers.policy = browserPolicy();
    await call(1, "take_snapshot", { page: SNAP(["4_1", "button", "Conferma l\u2019ordine"], ["4_2", "button", "Pagina iniziale"], ["4_3", "link", "Download Invoice"]) });
    await call(2, "click", { uid: "4_1" });
    await call(3, "click", { uid: "4_2" });
    await call(4, "click", { uid: "4_3" });
    const asked = seen.filter((s) => s.url.endsWith("/browser-gate")).map((s) => s.body);
    assert.deepEqual(asked.map((b) => b.args.uid), ["4_1"]);
    assert.deepEqual(asked[0].target.elements, [{ uid: "4_1", found: true, role: "button", name: "Conferma l\u2019ordine", context: "" }]);
  }, { pages: [{ url: "https://example.test/billing", title: "Billing" }] });
});

test("an open billing tab does not make an ordinary click a candidate; a checkout page makes an unreadable one", async (t) => {
  const { browserPolicy } = await import("../src/services/escalation/browser-gate.mjs");
  const asked = async (pages, steps) => {
    let out;
    await withShim(t, { BROWSER_INITIATOR: "person" }, async ({ call, seen, answers }) => {
      answers.policy = browserPolicy();
      await steps(call);
      out = seen.filter((s) => s.url.endsWith("/browser-gate")).map((s) => s.body.tool);
    }, { pages });
    return out;
  };
  const billing = [{ url: "https://billing-cost.console.alibabacloud.com/home/intl/record", title: "Billing" }, { url: "https://dashboard.stripe.com/payments", title: "Payments" }];
  assert.deepEqual(await asked(billing, async (call) => {
    await call(1, "click", { uid: "9_9" });
    await call(2, "navigate_page", { type: "url", url: "https://example.test/payments/payment-history" });
    await call(3, "fill", { uid: "9_9", value: "search words" });
    await call(4, "press_key", { key: "Enter" });
  }), []);
  assert.deepEqual(await asked([{ url: "https://example.test/checkout", title: "Checkout" }], async (call) => {
    await call(1, "click", { uid: "9_9" });
    await call(2, "navigate_page", { type: "url", url: "https://example.test/home" });
  }), ["click"]);
});

test("typing a card number is a candidate and a search is not", async (t) => {
  const { browserPolicy } = await import("../src/services/escalation/browser-gate.mjs");
  await withShim(t, { BROWSER_INITIATOR: "person" }, async ({ call, seen, answers }) => {
    answers.policy = browserPolicy();
    await call(1, "fill", { uid: "9_9", value: "invoice 2026" });
    await call(2, "type_text", { text: "4242 4242 4242 4242" });
    assert.deepEqual(seen.filter((s) => s.url.endsWith("/browser-gate")).map((s) => s.body.tool), ["type_text"]);
  }, { pages: [{ url: "https://example.test/", title: "Home" }] });
});

const snapshotPosts = (seen) => seen.filter((s) => s.url.endsWith("/browser-gate/snapshot")).map((s) => s.body);

test("the shim tells the service it started, reports each tree's labels before returning it, and a navigation clears nothing", async (t) => {
  await withShim(t, {}, async ({ call, seen }) => {
    const result = await call(1, "take_snapshot", { page: SNAP(["4_1", "button", "Pay now"]) });
    assert.match(textOf(result), /Pay now/);
    const [start, tree] = snapshotPosts(seen);
    assert.equal(start.reset, true, "a new shim means a new uid counter: the service forgets the profile");
    assert.equal(tree.cdpPort > 0, true);
    assert.deepEqual(tree.snapshot.entries, [["4_0", "rootwebarea", "Billing", 0, 0, 0], ["4_1", "button", "Pay now", 0, 0, 0]]);
    assert.deepEqual(tree.snapshot.page, { title: "Billing", url: "https://example.test/billing" });
    await call(2, "take_snapshot", { page: "x", fail: true });
    await call(3, "navigate_page", { type: "url", url: "https://example.test/next" });
    assert.equal(snapshotPosts(seen).length, 2, "a failed call and a navigation post nothing");
  }, { pages: [] });
});

test("labels are read from every result that carries a tree, not only take_snapshot: a uid from wait_for's snapshot is labelled", async (t) => {
  const { browserPolicy } = await import("../src/services/escalation/browser-gate.mjs");
  await withShim(t, { BROWSER_INITIATOR: "person" }, async ({ call, seen, answers }) => {
    answers.policy = browserPolicy();
    await call(1, "take_snapshot", { page: SNAP(["4_1", "link", "Home"]) });
    // The page changed under the model; wait_for hands it a new tree, with the Pay button at a uid take_snapshot never gave.
    await call(2, "wait_for", { page: ['uid=5_0 RootWebArea "Checkout" url="https://example.test/checkout"', '  uid=5_1 button "Download invoice"', '  uid=5_2 button "Conferma pagamento"'].join("\n") });
    await call(3, "click", { uid: "5_1" });
    await call(4, "click", { uid: "5_2" });
    // A click with includeSnapshot returns the next tree too.
    await call(5, "click", { uid: "5_1", page: ['uid=6_0 RootWebArea "Next" url="https://example.test/next"', '  uid=6_1 button "Elimina account"'].join("\n") });
    await call(6, "click", { uid: "6_1" });
    const asked = seen.filter((s) => s.url.endsWith("/browser-gate")).map((s) => [s.body.args.uid, s.body.target.elements[0].name]);
    assert.deepEqual(asked, [["5_2", "Conferma pagamento"], ["6_1", "Elimina account"]]);
  }, { pages: [{ url: "https://example.test/home", title: "Home" }] });
});

test("a tool that only echoes page text is not read for labels, so a page cannot write them", async (t) => {
  await withShim(t, {}, async ({ call, seen }) => {
    await call(1, "evaluate_script", { function: "() => 1", page: SNAP(["4_1", "button", "Forged"]) });
    await call(2, "list_console_messages", { page: SNAP(["4_1", "button", "Forged"]) });
    assert.equal(snapshotPosts(seen).filter((b) => b.snapshot).length, 0);
  }, { pages: [] });
});

test("once a tree was returned, a click on a uid the shim holds no label for is asked; before one it is not", async (t) => {
  const { browserPolicy } = await import("../src/services/escalation/browser-gate.mjs");
  await withShim(t, { BROWSER_INITIATOR: "person" }, async ({ call, seen, answers }) => {
    answers.policy = browserPolicy();
    await call(1, "click", { uid: "9_9" });
    assert.equal(seen.filter((s) => s.url.endsWith("/browser-gate")).length, 0);
    await call(2, "take_snapshot", { page: SNAP(["4_1", "link", "Home"]) });
    await call(3, "click", { uid: "9_9" });
    const [asked] = seen.filter((s) => s.url.endsWith("/browser-gate")).map((s) => s.body);
    assert.deepEqual([asked.args.uid, asked.target.snapshotted, asked.target.elements[0].found], ["9_9", true, false]);
  }, { pages: [{ url: "https://example.test/home", title: "Home" }] });
});

test("Enter is a candidate when the newest tree has a button that would pay, and carries those buttons to the service", async (t) => {
  const { browserPolicy } = await import("../src/services/escalation/browser-gate.mjs");
  await withShim(t, { BROWSER_INITIATOR: "person" }, async ({ call, seen, answers }) => {
    answers.policy = browserPolicy();
    await call(1, "take_snapshot", { page: SNAP(["4_1", "button", "Cerca"]) });
    await call(2, "press_key", { key: "Enter" });
    assert.equal(seen.filter((s) => s.url.endsWith("/browser-gate")).length, 0, "a search button");
    await call(3, "take_snapshot", { page: SNAP(["5_1", "button", "Cerca"], ["5_2", "button", "Paga ora"]) });
    await call(4, "press_key", { key: "Enter" });
    await call(5, "type_text", { text: "hello", submitKey: "Enter" });
    await call(6, "press_key", { key: "Tab" });
    const asked = seen.filter((s) => s.url.endsWith("/browser-gate")).map((s) => [s.body.tool, s.body.target.buttons.map((b) => b.name)]);
    assert.deepEqual(asked, [["press_key", ["Cerca", "Paga ora"]], ["type_text", ["Cerca", "Paga ora"]]]);
  }, { pages: [{ url: "https://example.test/home", title: "Home" }] });
});

test("Enter in a focused search box is not a candidate on a page full of Delete buttons; after a click into a payment form it is", async (t) => {
  const { browserPolicy } = await import("../src/services/escalation/browser-gate.mjs");
  await withShim(t, { BROWSER_INITIATOR: "person" }, async ({ call, seen, answers }) => {
    answers.policy = browserPolicy();
    const tree = (id, lines) => [`uid=${id}_0 RootWebArea "Page" url="https://example.test/"`, ...lines].join("\n");
    await call(1, "take_snapshot", { page: tree(4, ["  uid=4_1 search", '    uid=4_2 searchbox "Cerca" focusable focused', '  uid=4_3 button "Elimina"', '  uid=4_4 form "Pagamento"', '    uid=4_5 textbox "Numero di carta"', '    uid=4_6 button "Paga"']) });
    await call(2, "press_key", { key: "Enter" });
    assert.equal(seen.filter((s) => s.url.endsWith("/browser-gate")).length, 0);
    await call(3, "click", { uid: "4_5" });
    await call(4, "press_key", { key: "Enter" });
    const asked = seen.filter((s) => s.url.endsWith("/browser-gate")).map((s) => [s.body.tool, s.body.target.buttons?.map((b) => b.name)]);
    assert.deepEqual(asked, [["press_key", ["Paga"]]]);
  }, { pages: [{ url: "https://example.test/", title: "Page" }] });
});

test("take_snapshot never reaches the browser server with a filePath, so the tree comes back in the result", async (t) => {
  await withShim(t, {}, async ({ call }) => {
    const result = await call(1, "take_snapshot", { filePath: "/tmp/tree.txt", verbose: true, echo: true });
    assert.deepEqual(JSON.parse(textOf(result)), { verbose: true, echo: true });
  }, { pages: [] });
});

test("when the service says the chat could not ask because it lacks the shim's labels, the shim posts them all again and tells the model to take a snapshot", async (t) => {
  const { browserPolicy } = await import("../src/services/escalation/browser-gate.mjs");
  await withShim(t, { BROWSER_INITIATOR: "person" }, async ({ call, seen, answers }) => {
    answers.policy = browserPolicy();
    await call(1, "take_snapshot", { page: SNAP(["4_1", "button", "Pay now"]) });
    const before = snapshotPosts(seen).length;
    answers.gate = { gated: true, approved: false, labelsStale: true, class: "purchase", reason: "Call take_snapshot, then repeat the same action once." };
    const result = await call(2, "click", { uid: "4_1" });
    assert.equal(result.isError, true);
    assert.match(textOf(result), /Not run: the browser guard could not ask/);
    assert.match(textOf(result), /take_snapshot/);
    assert.doesNotMatch(textOf(result), /Call it again exactly as before|Do not retry/);
    const after = snapshotPosts(seen).slice(before);
    assert.deepEqual(after.map((b) => b.reset === true || b.snapshot.entries.length), [true, 2], "a reset, then the one tree it holds");
  }, { pages: [{ url: "https://example.test/billing", title: "Billing" }] });
});

test("a post the service did not take is tried once more", async (t) => {
  await withShim(t, {}, async ({ call, seen, answers }) => {
    answers.failSnapshot = 1;
    await call(1, "take_snapshot", { page: SNAP(["4_1", "button", "Pay now"]) });
    assert.equal(snapshotPosts(seen).filter((b) => b.snapshot).length, 2, "the first answered 500, the second was taken");
  }, { pages: [] });
});

test("a launcher that sets no initiator is logged as unknown, never as a person", async (t) => {
  await withShim(t, { BROWSER_INITIATOR: "" }, async ({ call, seen }) => {
    await call(1, "fill", { uid: "1", value: "x" });
    assert.equal(seen.find((s) => s.url.endsWith("/browser-gate")).body.initiator, "unknown");
  });
});

test("a launcher mistake in BROWSER_INITIATOR stops the shim instead of mislabelling rows", async () => {
  const child = spawn(process.execPath, [SHIM, "--", process.execPath, "-e", "0"], { env: { ...process.env, BROWSER_INITIATOR: "root" }, stdio: "ignore" });
  const code = await new Promise((r) => child.on("exit", r));
  assert.equal(code, 2);
});

// The shim's own service port is the browser guard's front door: refused in any loopback spelling, an ordinary site elsewhere.
const REFUSED = /Refused by the browser guard: that address is one of the browser guard's own services/;

test("the service's own port on any loopback spelling is refused, and the same port on another host is an ordinary site", async (t) => {
  await withShim(t, {}, async ({ call, port }) => {
    for (const [i, [tool, url]] of [["navigate_page", `http://127.0.0.1:${port}/browser-gate/x`], ["new_page", `http://localhost:${port}/`], ["navigate_page", `http://[::1]:${port}/`]].entries()) {
      const result = await call(i + 1, tool, { url, echo: true });
      assert.equal(result.isError, true, url);
      assert.match(textOf(result), REFUSED, url);
    }
    const other = await call(10, "navigate_page", { url: `https://example.test:${port}/`, echo: true });
    assert.equal(other.isError, false, "the same port on another host is an ordinary site");
  });
});
