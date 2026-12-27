// The guard's read mode (`mcp-shim.mjs --read-only`) in front of the fake browser server: what it refuses, it refuses without
// the browser server ever hearing of it, and without the flag the shim is the one it was. What the mode does with a page is
// checked against a real Chrome (`read-mode-real-chrome.test.mjs`). The addresses rules are checked here too.
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createServer } from "node:http";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { freePort } from "./free-port.fixture.mjs";
import { onLines } from "./lines.mjs";
import { actsWhenOpened } from "./gate-rules.mjs";
import { bounded, withoutFrames } from "./read-mode.mjs";
import { refusedAddress } from "./read-rules.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));
const SHIM = join(HERE, "mcp-shim.mjs");
const FAKE = join(HERE, "fake-devtools.fixture.mjs");
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const START = "https://portal.client.example/inbox";

/** A shim with `flags` before the `--` in front of the fake browser server, and the service it asks. */
async function run(t, { flags = [], after = [], env = {} } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "vera-read-"));
  const linesFile = join(dir, "child-lines.txt");
  writeFileSync(linesFile, "");
  const control = { answer: { allowed: true, passwordChecked: true }, asked: [] };
  const service = createServer((req, res) => {
    let body = "";
    req.on("data", (d) => (body += d));
    req.on("end", () => {
      res.writeHead(200, { "content-type": "application/json" });
      if (req.url.endsWith("/control")) {
        control.asked.push(JSON.parse(body));
        return res.end(JSON.stringify(control.answer));
      }
      return res.end(JSON.stringify(req.url.endsWith("/policy") ? { classes: {}, risky: ["^[^/]*bank"] } : { ok: true }));
    });
  });
  await new Promise((r) => service.listen(0, "127.0.0.1", r));
  const cdp = await freePort();
  const shim = spawn(process.execPath, [SHIM, ...flags, "--", process.execPath, FAKE, "--browserUrl", `http://127.0.0.1:${cdp}`, ...after], {
    env: { ...process.env, BROWSER_GATE_URL: `http://127.0.0.1:${service.address().port}/browser-gate`, BROWSER_BROKER_URL: "http://127.0.0.1:1/ensure", BROWSER_BROKER_TIMEOUT_MS: "300", FAKE_LINES_FILE: linesFile, ...env },
    stdio: ["pipe", "pipe", "ignore"],
  });
  t.after(async () => {
    shim.kill();
    await new Promise((r) => (shim.exitCode !== null || shim.signalCode ? r() : shim.once("exit", r)));
    service.close();
    rmSync(dir, { recursive: true, force: true });
  });
  const replies = new Map();
  onLines(shim.stdout, (line) => replies.set(JSON.parse(line).id, line));
  const rpc = async (method, params, id) => {
    const line = JSON.stringify({ jsonrpc: "2.0", id, method, params });
    shim.stdin.write(`${line}\n`);
    for (const until = Date.now() + 10_000; !replies.has(id); await sleep(10)) if (Date.now() > until) throw new Error(`no reply to ${method}`);
    return { sent: line, got: replies.get(id), ...JSON.parse(replies.get(id)) };
  };
  let seq = 0;
  const call = async (name, args = {}) => {
    const { result } = await rpc("tools/call", { name, arguments: args }, ++seq);
    return { isError: result.isError === true, text: result.content[0].text };
  };
  const received = () => readFileSync(linesFile, "utf8").split("\n").filter(Boolean);
  return { rpc, call, control, received };
}

test("in read mode an action, a script or an unknown tool is refused and the browser server hears nothing", async (t) => {
  const s = await run(t, { flags: ["--read-only", "--read-start", START, "--secret-tools", "--workspace-tools", "--handoff-tools"] });
  const { result } = await s.rpc("tools/list", {}, "list");
  assert.deepEqual(result.tools.map((tool) => tool.name), ["open_page", "take_snapshot", "wait_for", "scroll_page", "close_page"]);
  for (const [name, args] of [
    ["click", { uid: "1_3" }],
    ["press_key", { key: "Enter" }],
    ["fill", { uid: "1_1", value: "x" }],
    ["evaluate_script", { function: "() => 1" }],
    ["upload_file", { uid: "1_1", filePath: "/etc/hostname" }],
    ["list_pages", {}],
    ["request_secret", { uid: "1_2", label: "x" }],
    ["a_tool_added_later", {}],
  ]) {
    const answer = await s.call(name, args);
    assert.equal(answer.isError, true, name);
    assert.match(answer.text, /not a tool/, name);
  }
  assert.match((await s.call("take_snapshot", { pageId: 1 })).text, /takes no `pageId`/);
  assert.match((await s.call("open_page", { url: START, initScript: "alert(1)" })).text, /takes no `initScript`/);
  assert.match((await s.call("open_page", { url: 7 })).text, /must be of type string/);
  // Judged before a tab is opened.
  for (const url of ["https://portal.client.example/logout", "https://portal.client.example/invite?action=approve", "https://www.bank.example/", "https://other.example/", "http://localhost:8321/"]) {
    assert.match((await s.call("open_page", { url })).text, /^Not opened/, url);
  }
  assert.equal((await s.rpc("tools/call", { name: "take_snapshot", arguments: {} }, "vera-secret-1")).result.isError, true);
  assert.deepEqual(s.received(), [], "not one line reached the browser server");
});

test("read mode does not start while a person holds the profile, and asks as an unattended caller", async (t) => {
  const s = await run(t, { flags: ["--read-only", "--read-start", START] });
  s.control.answer = { allowed: false, code: "HUMAN_HAS_CONTROL" };
  assert.match((await s.call("open_page")).text, /^Not read: a person/);
  // The session is over: a hand-back does not restart it.
  s.control.answer = { allowed: true, passwordChecked: true };
  assert.match((await s.call("open_page")).text, /^Not read: a person/);
  assert.deepEqual(s.received(), []);
  assert.deepEqual([s.control.asked[0].unattended, s.control.asked[0].mutating, s.control.asked[0].tool], [true, false, "browser_read"]);
});

test("without the flag before the -- the shim is the one it was: the same lines both ways", async (t) => {
  // The flag among the browser server's own arguments, or an environment variable, turns nothing on.
  const s = await run(t, { after: ["--read-only", "--read-start", START], env: { BROWSER_READ_ONLY: "1", FAKE_PAGE_ROUTING: "0" } });
  const listed = await s.rpc("tools/list", {}, "list");
  assert.ok(listed.result.tools.some((tool) => tool.name === "click"));
  assert.ok(!listed.result.tools.some((tool) => tool.name === "open_page"));
  const read = await s.rpc("tools/call", { name: "list_network_requests", arguments: {} }, "net");
  assert.equal(read.got, JSON.stringify({ jsonrpc: "2.0", id: "net", result: { content: [{ type: "text", text: "no requests" }] } }));
  assert.ok(s.received().includes(read.sent) && s.received().includes(listed.sent), "forwarded byte for byte");
});

test("an address that acts by being opened is told by whole words of its path and query", () => {
  for (const url of [
    "https://a.example/logout", "https://a.example/users/sign_out", "https://a.example/x?action=markAsRead", "https://a.example/email/unsubscribe?t=1",
    "https://a.example/invites/9/accept", "https://a.example/o/5?do=confirm", "https://a.example/posts/4/delete", "https://a.example/verify-email/abc", "https://a.example/checkout",
    "https://a.example/#/log-out",
    // Escapes are read one run at a time: a bad one elsewhere hides nothing.
    "https://a.example/%6Cogout?x=%ff", "https://a.example/x?do=%64elete&y=%ff", "https://a.example/%63heckout/%ff", "https://a.example/%6Cog%6Fut%ff",
  ]) assert.equal(actsWhenOpened(url), true, url);
  for (const url of ["https://a.example/inbox", "https://a.example/deleted", "https://a.example/blog/signal", "https://a.example/issues/12?sort=updated", "https://a.example/payslips"]) {
    assert.equal(actsWhenOpened(url), false, url);
  }
});

test("what is nested under a frame leaves the tree, a name over several lines with it", () => {
  const tree = [
    'uid=1_0 RootWebArea "Page" url="https://a.example/"',
    '  uid=1_1 Iframe "Widget"',
    '    uid=1_2 RootWebArea "Widget" url="https://b.example/"',
    '      uid=1_3 StaticText "a name',
    'that runs on"',
    '  uid=1_4 StaticText "after the frame"',
  ].join("\n");
  assert.equal(withoutFrames(tree), ['uid=1_0 RootWebArea "Page" url="https://a.example/"', '  uid=1_1 Iframe "Widget"', '  uid=1_4 StaticText "after the frame"'].join("\n"));
});

test("a round reads only the start's origin and the hosts code named, never a sign-in, money, password or account page", () => {
  const start = "https://app.client.example/inbox";
  const why = (url, of = {}) => refusedAddress(url, { start, ...of });
  assert.equal(why("https://app.client.example/a"), null);
  assert.equal(why("https://www.app.client.example/a"), null);
  assert.equal(why("https://files.client.example/a"), "site", "a domain says nothing");
  assert.equal(why("https://files.client.example/a", { hosts: ["files.client.example"] }), null);
  assert.equal(why("http://app.client.example/a"), "site", "never http from https");
  assert.equal(why("http://files.client.example/a", { hosts: ["files.client.example"] }), "site");
  assert.equal(why("https://app.client.example:8443/a"), "site", "never another port");
  assert.equal(why("https://app.client.example/%73ettings?x=%ff"), "closed");
  assert.equal(why("https://app.client.example/%6Cogin?x=%ff"), "signin");
  assert.equal(why("https://client.example.evil.test/"), "site");
  assert.equal(why("https://app.client.example/login?next=1"), "signin");
  assert.equal(why("https://accounts.other.example/"), "signin");
  assert.equal(why("ftp://app.client.example/"), "scheme");
  assert.equal(why("https://user:pw@app.client.example/"), "scheme");
  assert.equal(why("http://10.0.0.4/"), "local");
  assert.equal(why("https://app.client.example/settings/profile"), "closed");
  assert.equal(why("https://app.client.example/password/new"), "closed");
  assert.equal(why("https://billing.client.example/", { hosts: ["billing.client.example"] }), "closed");
  assert.equal(why("https://app.client.example/x", { title: "Home banking" }), "closed");
  assert.equal(why("https://app.client.example/conto", { money: [/\/conto/] }), "closed");
});

test("a page over the limit is cut at a line, and says how much was not read", () => {
  const tree = Array.from({ length: 5000 }, (_, i) => `  uid=1_${i} StaticText "row number ${i}"`).join("\n");
  const cut = bounded(tree);
  assert.ok(cut.length < 40_200);
  assert.match(cut, /\n\[left out: the last \d+ lines \(\d+ characters\) of this page were not read\.\]$/);
  assert.equal(bounded("short"), "short");
});
