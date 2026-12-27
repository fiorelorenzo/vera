// The picture of each page the agent changed. A real shim process in front of a fake browser server and a
// fake escalation service; what is asserted is what leaves the process (the model's tool results and tools/list), what
// the browser server was asked on the shim's own behalf, and what is on disk afterwards.
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createServer } from "node:http";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, symlinkSync, writeFileSync, utimesSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { FRAME_ID, FRAME_LINE, createFrameStore, discardSavedShot, frameLine, frameRecord, imageKind, probeSite, selectedPageId, probeText } from "./frames.mjs";
import { freePort } from "./free-port.fixture.mjs";

const SHIM = join(dirname(fileURLToPath(import.meta.url)), "mcp-shim.mjs");
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const JPEG = Buffer.from("/9j/4AAQSkZJRgABAQEASABIAAD/2wBDAP//////////////////////////////////////////////////////////////////////////////////////wgALCAABAAEBAREA/8QAFBABAAAAAAAAAAAAAAAAAAAAAP/aAAgBAQABPxA=", "base64");
const PNG = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==", "base64");
const CLEAN_PAGE = { title: "Trattoria Luna", text: "Prenota un tavolo\nVenerdi 9 ottobre", extras: "", passwordFilled: false };

// A page-routing browser server (chrome-devtools-mcp 1.9+: every page tool names its pageId). `state.json` in the test's
// directory says what the page is and how the screenshot goes; `calls.jsonl` records every tools/call it receives. With
// `strictFront` it behaves as the real one does (measured on 1.9.0, Chrome 155): a screenshot of a page that is not the one
// in front is never answered, and the tool lock it holds means no later call is either.
const FAKE_BROWSER = `
import { createInterface } from "node:readline";
import { readFileSync, appendFileSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createServer } from "node:http";
const dir = process.env.FAKE_DIR;
const ORIGIN = "https://portal.client.example";
let tab = 1;
let front = 1;
let selected = 1;
let stuck = false;
if (process.env.FAKE_CDP_PORT) createServer((req, res) => {
  res.writeHead(200, { "content-type": "application/json" });
  res.end(JSON.stringify(req.url === "/json/list" ? [{ type: "page", id: "P" + tab, url: ORIGIN + "/login", title: "T" }] : {}));
}).listen(Number(process.env.FAKE_CDP_PORT), "127.0.0.1");
createInterface({ input: process.stdin }).on("close", () => process.exit(0));
const state = () => JSON.parse(readFileSync(dir + "/state.json", "utf8"));
const text = (t) => ({ content: [{ type: "text", text: t }] });
createInterface({ input: process.stdin }).on("line", async (l) => {
  const m = JSON.parse(l);
  if (m.id === undefined) return;
  const a = m.params?.arguments ?? {};
  const name = m.params?.name;
  const reply = (result) => console.log(JSON.stringify({ jsonrpc: "2.0", id: m.id, result }));
  if (m.method === "tools/list") { const props = state().noRouting ? {} : { pageId: { type: "number" } }; return reply({ tools: [{ name: "evaluate_script", inputSchema: { type: "object", properties: props } }, { name: "click", inputSchema: { type: "object", properties: props } }] }); }
  if (m.method !== "tools/call") return;
  const isInternal = String(m.id).startsWith("vera-secret-");
  appendFileSync(dir + "/calls.jsonl", JSON.stringify({ name, args: a, internal: isInternal }) + "\\n");
  const s = state();
  if (s.strictFront && stuck) return;
  if (name === "evaluate_script" && String(a.function).includes("cf-turnstile")) {
    if (s.probeDelayMs) await new Promise((r) => setTimeout(r, s.probeDelayMs));
    if (s.probe === "hang") return;
    if (s.probe === "error") return reply({ isError: true, content: [{ type: "text", text: "boom" }] });
    return reply(text("Script ran on page and returned:\\n\`\`\`json\\n" + JSON.stringify(s.probe) + "\\n\`\`\`"));
  }
  if (name === "evaluate_script" && String(a.function).includes("getRegistrations")) return reply(text('\`\`\`json\\n{"ok":true,"registered":0,"controlled":false}\\n\`\`\`'));
  if (name === "evaluate_script" && String(a.function).includes("HTMLInputElement")) return reply(text('\`\`\`json\\n{"ok":true,"origin":"https://portal.client.example","title":"T","type":"password","connected":true,"editable":true}\\n\`\`\`'));
  if (name === "evaluate_script" && String(a.function).includes("getOwnPropertySymbols")) return reply(text('\`\`\`json\\n{"found":0,"cleared":0}\\n\`\`\`'));
  if (name === "take_screenshot") {
    if (s.strictFront && a.pageId !== undefined && a.pageId !== front) { stuck = true; return; }
    if (s.moveSelectedOnShot) selected = s.moveSelectedOnShot; // the model's own select_page, landing while the picture is taken
    if (s.shotDelayMs) await new Promise((r) => setTimeout(r, s.shotDelayMs));
    if (s.shot === "big") {
      // chrome-devtools-mcp keeps a screenshot of 2,000,000 bytes or more in a file of its own and says where.
      const d = mkdtempSync(join(tmpdir(), "chrome-devtools-mcp-"));
      writeFileSync(join(d, "screenshot.jpeg"), Buffer.from(s.jpeg, "base64"));
      return reply(text("Took a screenshot of the current page's viewport.\\nSaved screenshot to " + join(d, "screenshot.jpeg") + "."));
    }
    if (s.shot === "decoy") return reply(text("Saved screenshot to " + s.decoy + "."));
    if (s.shot === "hang") return;
    if (s.shot === "error") return reply({ isError: true, content: [{ type: "text", text: "no page" }] });
    if (s.shot === "text") return reply(text("Took a screenshot"));
    const data = s.shot === "png" ? s.png : s.shot === "notimage" ? Buffer.from("<html>hi</html>").toString("base64") : s.jpeg;
    return reply({ content: [{ type: "text", text: "Took a screenshot of the current page's viewport." }, { type: "image", data, mimeType: s.shot === "png" ? "image/png" : "image/jpeg" }] });
  }
  if (name === "list_pages") return reply(text("## Pages\\n" + selected + ": T (" + ORIGIN + "/login) [selected]"));
  if (s.failTool === name) return reply({ isError: true, content: [{ type: "text", text: "Element not found" }] });
  if (name === "select_page") { selected = a.pageId; if (a.bringToFront) front = a.pageId; return reply(text(s.result ?? "Successfully done")); }
  if (name === "new_page") { tab += 1; front = tab; selected = tab; return reply(text(s.newPage ?? "## Pages\\n" + tab + ": T (" + ORIGIN + "/login) [selected]")); }
  if (name === "navigate_page" && s.navText) return reply(text(s.navText));
  return reply(text(s.result ?? "Successfully done"));
});
`;

const baseState = () => ({ probe: CLEAN_PAGE, shot: "jpeg", jpeg: JPEG.toString("base64"), png: PNG.toString("base64") });

async function withShim(t, { flags = ["--page-frames"], env = {}, cdp = false, state = {} } = {}, fn) {
  const dir = mkdtempSync(join(tmpdir(), "shim-frames-"));
  const frameDir = join(dir, "frames");
  writeFileSync(join(dir, "fake-browser.mjs"), FAKE_BROWSER);
  writeFileSync(join(dir, "state.json"), JSON.stringify({ ...baseState(), ...state }));
  writeFileSync(join(dir, "calls.jsonl"), "");
  const seen = [];
  const answers = { control: { allowed: true } };
  const service = createServer((req, res) => {
    let body = "";
    req.on("data", (d) => (body += d));
    req.on("end", () => {
      const send = (o, status = 200) => {
        res.writeHead(status, { "content-type": "application/json" });
        res.end(JSON.stringify(o));
      };
      if (req.url.endsWith("/policy")) return void res.writeHead(404).end();
      const parsed = body ? JSON.parse(body) : {};
      seen.push({ url: req.url, body: parsed });
      if (req.url.endsWith("/control")) {
        // Only the frame's own check is scripted; the check every other call makes always allows (a real handoff would
        // refuse those too, which is what the first assertions of the secret flow and the races below do not need).
        if (parsed.tool !== "browser_frame") return send({ allowed: true });
        const answer = typeof answers.control === "function" ? answers.control() : answers.control;
        return answer === "down" ? void res.destroy() : answer === "garbage" ? void res.end("not json") : send(answer);
      }
      if (req.url.endsWith("/browser-gate") && answers.gate) return send(answers.gate);
      if (req.url.endsWith("/challenge")) return send({ raised: true, message: "A handoff was raised. Wait for the owner." });
      if (req.url.endsWith("/secret/request")) return send({ ok: true, requestId: "11111111-2222-3333-4444-555555555555", status: "pending", profile: "personal" });
      if (req.url.endsWith("/secret/status")) return send({ ok: true, status: "pending", nonce: "0".repeat(32) });
      if (req.url.endsWith("/outcome")) return send({ ok: true });
      send({ gated: false, approved: true, decisionId: "dec-1" });
    });
  });
  await new Promise((r) => service.listen(0, "127.0.0.1", r));
  const port = service.address().port;
  // The shim is pointed at a debugging port of its own. With the secret tools on it reads that port for which tabs exist, and the fake serves it.
  const cdpPort = await freePort();
  const shim = spawn(process.execPath, [SHIM, ...flags, "--", process.execPath, join(dir, "fake-browser.mjs"), "--browserUrl", `http://127.0.0.1:${cdpPort}`], {
    env: {
      ...process.env, BROWSER_GATE_URL: `http://127.0.0.1:${port}/browser-gate`, BROWSER_BROKER_URL: "http://127.0.0.1:1/ensure", BROWSER_BROKER_TIMEOUT_MS: "300",
      BROWSER_INITIATOR: "person", FAKE_DIR: dir, ...(cdp ? { FAKE_CDP_PORT: String(cdpPort) } : {}), BROWSER_FRAME_DIR: frameDir, BROWSER_SECRET_WAIT_MS: "300", ...env,
    },
    stdio: ["pipe", "pipe", "pipe"],
  });
  const stderr = [];
  shim.stderr.on("data", (d) => stderr.push(String(d)));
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
  let closed = false;
  const exited = new Promise((r) => shim.on("exit", r));
  t.after(() => {
    if (!closed) shim.kill();
    service.close();
    rmSync(dir, { recursive: true, force: true });
  });
  let seq = 0;
  const rpc = async (method, params) => {
    const id = ++seq;
    shim.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`);
    const deadline = Date.now() + 15000;
    while (!replies.has(id)) {
      if (Date.now() > deadline) throw new Error(`no reply to ${method} ${params?.name ?? ""}`);
      await sleep(15);
    }
    return replies.get(id);
  };
  await rpc("tools/list", {}); // how a client starts: the shim learns that the browser server routes by pageId
  const call = async (name, args = { pageId: 1 }) => (await rpc("tools/call", { name, arguments: args })).result;
  const calls = () => readFileSync(join(dir, "calls.jsonl"), "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l));
  const setState = (patch) => writeFileSync(join(dir, "state.json"), JSON.stringify({ ...JSON.parse(readFileSync(join(dir, "state.json"), "utf8")), ...patch }));
  const files = () => (existsSync(frameDir) ? readdirSync(frameDir).sort() : []);
  const pics = () => files().filter((n) => /\.(jpg|png)$/.test(n));
  const records = () => Object.fromEntries(files().filter((n) => n.endsWith(".json")).map((n) => [n.slice(0, 32), JSON.parse(readFileSync(join(frameDir, n), "utf8"))]));
  const end = async () => {
    closed = true;
    shim.stdin.end();
    return exited;
  };
  return fn({ call, calls, seen, answers, setState, files, pics, records, frameDir, rpc, end, stderr, dir, cdpPort });
}

const texts = (result) => result.content.filter((c) => c.type === "text").map((c) => c.text);
const frameOf = (result) => texts(result).map((l) => FRAME_LINE.exec(l)?.[1]).find(Boolean);
const internalCalls = (calls) => calls.filter((c) => c.internal).map((c) => c.name);

test("a page-changing call gets a frame: one extra line, a 0600 file in a 0700 directory, and no image for the model", async (t) => {
  await withShim(t, {}, async ({ call, calls, files, records, frameDir, seen, cdpPort }) => {
    const result = await call("click", { pageId: 1, uid: "1_4" });
    assert.equal(result.isError ?? false, false);
    assert.deepEqual(texts(result).slice(0, -1), ["Successfully done"], "the browser server's own text is untouched");
    const id = frameOf(result);
    assert.match(id, FRAME_ID);
    assert.equal(texts(result).at(-1), `frame: ${id} page: 1`, "the id line, with the page it shows, is the last line");
    assert.equal(result.content.length, 2, "one line added, and nothing else");
    assert.equal(result.content.some((c) => c.type === "image"), false, "no picture in the model's context");
    assert.equal(JSON.stringify(result).includes(JPEG.toString("base64").slice(0, 40)), false);
    assert.deepEqual(files(), [`${id}.jpg`, `${id}.json`]);
    assert.equal(statSync(join(frameDir, `${id}.jpg`)).mode & 0o777, 0o600);
    assert.equal(statSync(join(frameDir, `${id}.json`)).mode & 0o777, 0o600);
    assert.equal(statSync(frameDir).mode & 0o777, 0o700);
    assert.deepEqual(readFileSync(join(frameDir, `${id}.jpg`)), JPEG);
    // The record of the tab the picture shows: the page number, the profile's port, the site and title, the tool and the time.
    const record = records()[id];
    assert.deepEqual({ ...record, ts: typeof record.ts }, { v: 1, port: cdpPort, pageId: 1, title: "Trattoria Luna", tool: "click", ts: "number" });
    assert.ok(Math.abs(record.ts - Date.now()) < 10_000);
    // What the shim asked the browser server for on its own behalf: which page is selected, the page brought to the front (a
    // screenshot of a page that is not in front is never answered), a screenshot of it, and a page read.
    const mine = calls().filter((c) => c.internal);
    assert.deepEqual(mine.map((c) => c.name), ["list_pages", "select_page", "take_screenshot", "evaluate_script"]);
    assert.deepEqual(mine[1].args, { pageId: 1, bringToFront: true });
    assert.equal(mine[2].args.pageId, 1);
    assert.equal(mine[2].args.format, "jpeg");
    // The handoff check was asked as a read (it is no mutation), for this profile.
    const control = seen.filter((s) => s.url.endsWith("/control") && s.body.tool === "browser_frame").at(-1).body;
    assert.equal(control.mutating, false);
    assert.equal(control.cdpPort, cdpPort);
  });
});

test("every page-changing tool is framed and no read is", async (t) => {
  await withShim(t, {}, async ({ call, calls, setState }) => {
    for (const name of ["navigate_page", "click", "drag", "fill", "fill_form", "type_text", "press_key", "upload_file", "handle_dialog", "select_page"]) {
      const result = await call(name, { pageId: 1 });
      assert.match(frameOf(result) ?? "", FRAME_ID, `${name} has a frame`);
    }
    const before = calls().length;
    const captures = (c) => c.internal && ["take_screenshot", "select_page"].includes(c.name);
    for (const name of ["take_snapshot", "list_pages", "list_console_messages", "get_console_message", "list_network_requests", "get_network_request", "wait_for", "evaluate_script", "resize_page"]) {
      const result = await call(name, { pageId: 1, function: "() => 1" });
      assert.equal(frameOf(result), undefined, `${name} has none`);
      assert.equal(texts(result).some((l) => l.startsWith("frame:")), false);
    }
    assert.deepEqual(calls().slice(before).filter(captures), [], "a read is never captured");
    setState({});
  });
});

test("a new tab is framed from the page its own result marks selected, and none when that is not exactly one", async (t) => {
  await withShim(t, {}, async ({ call, calls, setState }) => {
    const result = await call("new_page", { url: "https://trattoria.example/" });
    assert.match(frameOf(result), FRAME_ID);
    assert.equal(calls().filter((c) => c.internal && c.name === "take_screenshot").at(-1).args.pageId, 2, "the tab the call opened, not the first");
    setState({ newPage: "## Pages\n1: A (https://a.example/) [selected]\n2: B (https://b.example/) [selected]" });
    assert.equal(frameOf(await call("new_page", { url: "https://b.example/" })), undefined);
    setState({ newPage: "opened it" });
    assert.equal(frameOf(await call("new_page", { url: "https://b.example/" })), undefined);
  });
});

test("a mount without the flag gets nothing: no line, no call on its own behalf, no file, an unchanged tool list", async (t) => {
  await withShim(t, { flags: [] }, async ({ call, calls, files, rpc }) => {
    const result = await call("click", { pageId: 1, uid: "1_4" });
    assert.deepEqual(texts(result), ["Successfully done"]);
    assert.deepEqual(calls().filter((c) => c.internal), []);
    assert.deepEqual(files(), []);
    const list = await rpc("tools/list", {});
    assert.deepEqual(list.result.tools.map((x) => x.name), ["evaluate_script", "click"], "no tool added: the flag has none");
  });
  // Spellings that are not the flag.
  for (const flags of [["--page-frame"], ["--frames"], ["--secret-tools"]]) {
    await withShim(t, { flags, cdp: flags.includes("--secret-tools") }, async ({ call }) => {
      assert.equal(frameOf(await call("click", { pageId: 1 })), undefined, flags.join(" "));
    });
  }
});

test("a result that is an error, or a call the guard refused, has no frame and no extra call", async (t) => {
  await withShim(t, {}, async ({ call, calls, setState, files }) => {
    setState({ failTool: "click" });
    const result = await call("click", { pageId: 1, uid: "x" });
    assert.equal(result.isError, true);
    assert.equal(frameOf(result), undefined);
    assert.deepEqual(calls().filter((c) => c.internal), []);
    assert.deepEqual(files(), []);
  });
});

test("a handoff that is open, or a service that cannot be asked, or answers anything but allowed, withholds the frame", async (t) => {
  await withShim(t, {}, async ({ call, calls, answers, files }) => {
    for (const control of [{ allowed: false, code: "HUMAN_HAS_CONTROL", reason: "he is driving" }, "down", "garbage", {}, { allowed: "true" }, { allowed: 1 }]) {
      answers.control = control;
      const result = await call("click", { pageId: 1 });
      assert.equal(frameOf(result), undefined, JSON.stringify(control));
      assert.equal(texts(result)[0], "Successfully done", "the call's own result still arrives");
    }
    assert.deepEqual(calls().filter((c) => c.internal && c.name === "take_screenshot"), [], "no picture was even taken");
    assert.deepEqual(files(), []);
    answers.control = { allowed: true };
    assert.match(frameOf(await call("click", { pageId: 1 })), FRAME_ID, "and it comes back when he hands the profile over");
  });
});

test("a handoff that opens while the picture is being taken withholds it, and nothing is written", async (t) => {
  await withShim(t, {}, async ({ call, answers, files, setState, seen }) => {
    // The second check (after the shot) is the one that sees the handoff open.
    let asked = 0;
    answers.control = () => (++asked === 1 ? { allowed: true } : { allowed: false, code: "HUMAN_HAS_CONTROL", reason: "he opened it" });
    const result = await call("click", { pageId: 1 });
    assert.equal(frameOf(result), undefined);
    assert.equal(asked, 2);
    assert.deepEqual(files(), []);
    setState({});
    assert.equal(seen.filter((s) => s.url.endsWith("/control") && s.body.tool === "browser_frame").length, 2);
  });
});

test("a bot challenge on the page itself withholds the frame", async (t) => {
  await withShim(t, {}, async ({ call, calls, setState, files }) => {
    // The page the call landed on is a wall, though the call's own text says nothing of it.
    setState({ probe: { title: "Just a moment...", text: "Verify you are human\nChecking your browser", extras: "" } });
    assert.equal(frameOf(await call("click", { pageId: 1 })), undefined);
    setState({ probe: { title: "Login", text: "Accedi", extras: 'iframe "reCAPTCHA" https://www.google.com/recaptcha/api2/anchor?k=x' } });
    assert.equal(frameOf(await call("click", { pageId: 1 })), undefined, "a widget on a short page");
    // A navigation to a wall also raises the handoff.
    setState({ probe: { title: "Just a moment...", text: "Verifying you are human. This may take a few seconds.", extras: "" } });
    const nav = await call("navigate_page", { pageId: 1, url: "https://x.example/" });
    assert.equal(frameOf(nav), undefined);
    assert.match(texts(nav).join("\n"), /A handoff was raised/);
    assert.deepEqual(files(), []);
    // Another tab's title in the listing a call returns is not this page.
    setState({ probe: CLEAN_PAGE, result: "Clicked.\n## Pages\n1: Portal (https://portal.client.example/) [selected]\n2: Just a moment... (https://dash.cloudflare.com/x)" });
    assert.match(frameOf(await call("click", { pageId: 1 })), FRAME_ID);
    // A long ordinary page that happens to carry a captcha badge is not a wall.
    setState({ result: "ok", probe: { title: "Blog", text: `${"Lorem ipsum dolor sit amet. ".repeat(200)}`, extras: 'iframe "reCAPTCHA" https://www.google.com/recaptcha/api2/anchor?k=x', passwordFilled: false } });
    assert.match(frameOf(await call("click", { pageId: 1 })), FRAME_ID);
  });
});

test("a page that cannot be read, a shot that is not a picture, and one that never comes back, give the result without a frame", async (t) => {
  await withShim(t, { env: { BROWSER_FRAME_TIMEOUT_MS: "1200" } }, async ({ call, setState, files }) => {
    for (const patch of [{ probe: "error" }, { probe: { title: 1 } }, { probe: CLEAN_PAGE, shot: "error" }, { shot: "text" }, { shot: "notimage" }]) {
      setState({ probe: CLEAN_PAGE, shot: "jpeg", ...patch });
      const result = await call("click", { pageId: 1 });
      assert.equal(texts(result)[0], "Successfully done", JSON.stringify(patch));
      assert.equal(frameOf(result), undefined, JSON.stringify(patch));
    }
    assert.deepEqual(files(), []);
    for (const patch of [{ probe: "hang", shot: "jpeg" }, { probe: CLEAN_PAGE, shot: "hang" }]) {
      setState(patch);
      const started = Date.now();
      const result = await call("click", { pageId: 1 });
      assert.equal(frameOf(result), undefined);
      assert.equal(texts(result)[0], "Successfully done");
      assert.ok(Date.now() - started < 5000, "bounded by the frame deadline");
    }
    assert.deepEqual(files(), [], "a shot that arrives after the deadline is not written");
  });
});

test("a PNG is kept as a PNG, and a body that is neither is refused whatever its mime type said", async (t) => {
  await withShim(t, {}, async ({ call, setState, files }) => {
    setState({ shot: "png" });
    const id = frameOf(await call("click", { pageId: 1 }));
    assert.deepEqual(files(), [`${id}.json`, `${id}.png`]);
  });
});

test("the store keeps at most BROWSER_FRAME_MAX, drops the oldest, and nothing outlives its time to live", async (t) => {
  await withShim(t, { env: { BROWSER_FRAME_MAX: "3", BROWSER_FRAME_TTL_MS: "1500" } }, async ({ call, files, pics }) => {
    const ids = [];
    for (let i = 0; i < 5; i += 1) {
      ids.push(frameOf(await call("click", { pageId: 1 })));
      await sleep(15);
    }
    assert.deepEqual(pics(), ids.slice(2).map((id) => `${id}.jpg`).sort(), "the three newest");
    assert.equal(files().length, 6, "each with its record, and no record of a picture that went");
    await sleep(1700);
    const last = frameOf(await call("click", { pageId: 1 }));
    assert.deepEqual(files(), [`${last}.jpg`, `${last}.json`], "the three that were left had expired and went when the next was written");
  });
});

test("a graceful end removes the frames it wrote", async (t) => {
  await withShim(t, {}, async ({ call, files, pics, end }) => {
    await call("click", { pageId: 1 });
    await call("fill", { pageId: 1 });
    assert.equal(pics().length, 2);
    await end();
    assert.deepEqual(files(), []);
  });
});

test("a frame is judged by the whole tree, not by the shorter one the model is given", async (t) => {
  const page = ['## Latest page snapshot', 'uid=1_0 RootWebArea "Booking" url="https://portal.client.example/login"', '  uid=1_1 button "Book"', '    uid=1_2 StaticText "Book"'];
  const tree = page.join("\n");
  await withShim(t, { state: { result: tree } }, async ({ call, setState, pics }) => {
    const framed = await call("click", { pageId: 1, uid: "1_1" });
    assert.ok(!texts(framed)[0].includes("uid=1_2"), "the model is given the short reading");
    assert.match(frameOf(framed), FRAME_ID);
    const kept = pics().length;
    // A password field of the page holds a value: no picture, whatever the model was shown.
    setState({ probe: { ...CLEAN_PAGE, passwordFilled: true } });
    assert.equal(frameOf(await call("click", { pageId: 1, uid: "1_1" })), undefined);
    // A wall told only by what the short reading leaves out.
    setState({ probe: CLEAN_PAGE, result: `${tree}\n  uid=1_3 image url="https://portal.client.example/cdn-cgi/challenge-platform/x"` });
    const walled = await call("press_key", { pageId: 1, key: "Tab" });
    assert.ok(!walled.isError, texts(walled).join("\n"));
    assert.ok(!texts(walled)[0].includes("challenge-platform"));
    assert.equal(frameOf(walled), undefined);
    assert.equal(pics().length, kept);
  });
});

test("a typed password that is held, or a request for one that is open, withholds every frame", async (t) => {
  await withShim(t, { flags: ["--secret-tools", "--page-frames"], cdp: true, env: { } }, async ({ call, calls, files }) => {
    await call("new_page", { url: "https://portal.client.example/login" }); // a tab this session opened, which is what a request needs
    // Control: before any password request the very same call is framed.
    const before = frameOf(await call("click", { pageId: 2, uid: "1_1" }));
    assert.match(before, FRAME_ID);
    const kept = files();
    const asked = await call("request_secret", { pageId: 2, uid: "1_2", label: "Portal password", reason: "login" });
    assert.match(texts(asked).join("\n"), /Asked the person/);
    const shots = calls().filter((c) => c.name === "take_screenshot").length;
    for (const name of ["click", "fill", "press_key", "navigate_page"]) {
      const result = await call(name, { pageId: 2, uid: "1_1", url: "https://portal.client.example/login" });
      assert.equal(result.isError ?? false, false, `${name} itself is allowed`);
      assert.equal(frameOf(result), undefined, `${name}: no picture of the page while a password is being asked for`);
    }
    assert.equal(calls().filter((c) => c.name === "take_screenshot").length, shots, "it was not even photographed");
    assert.deepEqual(files(), kept, "and nothing was written");
  });
});

test("a call the gate refused has no frame, and costs the browser server nothing on the shim's behalf", async (t) => {
  await withShim(t, {}, async ({ call, calls, answers, files }) => {
    answers.gate = { approved: false, gated: true, reason: "he said no" };
    const result = await call("click", { pageId: 1, uid: "x" });
    assert.equal(result.isError, true);
    assert.match(texts(result)[0], /Refused by the browser guard/);
    assert.equal(frameOf(result), undefined);
    assert.deepEqual(calls(), [], "it never reached the browser server");
    assert.deepEqual(files(), []);
  });
});

test("a control answer that did not look (verified: false, or an allowed that is not true) is not a clear handoff", async (t) => {
  await withShim(t, {}, async ({ call, calls, answers }) => {
    answers.control = { allowed: true, verified: false };
    assert.equal(frameOf(await call("click", { pageId: 1 })), undefined);
    assert.deepEqual(calls().filter((c) => c.internal && c.name === "take_screenshot"), [], "not even photographed");
    answers.control = { allowed: true, verified: true };
    assert.match(frameOf(await call("click", { pageId: 1 })), FRAME_ID);
    answers.control = { allowed: true };
    assert.match(frameOf(await call("click", { pageId: 1 })), FRAME_ID, "an answer that carries no `verified` is a clear one");
  });
});

test("a page whose password field holds a value, or a probe that does not say, gets no frame", async (t) => {
  await withShim(t, {}, async ({ call, setState, files }) => {
    setState({ probe: { ...CLEAN_PAGE, passwordFilled: true } });
    assert.equal(frameOf(await call("fill", { pageId: 1, uid: "pw", value: "x" })), undefined);
    const { passwordFilled, ...older } = CLEAN_PAGE;
    setState({ probe: older });
    assert.equal(frameOf(await call("click", { pageId: 1 })), undefined, "an answer without the field is not known to be clean");
    assert.deepEqual(files(), []);
    setState({ probe: CLEAN_PAGE });
    assert.match(frameOf(await call("click", { pageId: 1 })), FRAME_ID);
  });
});

test("a screenshot too large for the browser server to return is deleted from where it left it, and only if it is where it leaves them", async (t) => {
  await withShim(t, {}, async ({ call, setState, files, dir }) => {
    const before = readdirSync(tmpdir()).filter((n) => n.startsWith("chrome-devtools-mcp-"));
    setState({ shot: "big" });
    const result = await call("click", { pageId: 1 });
    assert.equal(frameOf(result), undefined);
    assert.equal(texts(result)[0], "Successfully done");
    assert.deepEqual(readdirSync(tmpdir()).filter((n) => n.startsWith("chrome-devtools-mcp-")), before, "its temporary directory is gone");
    assert.deepEqual(files(), []);
    // A result that names some other file is not the shim's to delete: not under a chrome-devtools-mcp- directory, not named
    // screenshot.*, not a regular file, not under the temporary directory.
    const keep = join(dir, "keep");
    mkdirSync(keep);
    const decoys = [join(keep, "screenshot.jpeg"), join(dir, "state.json")];
    writeFileSync(decoys[0], "mine");
    const shaped = mkdtempSync(join(dir, "chrome-devtools-mcp-"));
    writeFileSync(join(shaped, "screenshot.jpeg"), "not under the temporary directory");
    for (const target of [...decoys, join(shaped, "screenshot.jpeg"), "/etc/hostname"]) {
      setState({ shot: "decoy", decoy: target });
      assert.equal(frameOf(await call("click", { pageId: 1 })), undefined);
      if (target !== "/etc/hostname") assert.ok(existsSync(target), `${target} survives`);
    }
    assert.ok(existsSync("/etc/hostname"));
  });
});

test("a picture that arrives after the deadline is not written, and a password request that opens during the shot withholds it", async (t) => {
  await withShim(t, { env: { BROWSER_FRAME_TIMEOUT_MS: "1000" } }, async ({ call, setState, files }) => {
    // The page read and the shot each fit in the deadline's time (the shot's own timer is a second long) but together they
    // do not: the picture comes back after the whole step gave up, and is dropped rather than written.
    setState({ probeDelayMs: 600, shotDelayMs: 500 });
    const started = Date.now();
    assert.equal(frameOf(await call("click", { pageId: 1 })), undefined);
    assert.ok(Date.now() - started < 1400, "the result did not wait for the picture");
    await sleep(1200);
    assert.deepEqual(files(), [], "the late picture was dropped, not written");
    setState({ probeDelayMs: 0, shotDelayMs: 0 });
    assert.match(frameOf(await call("click", { pageId: 1 })), FRAME_ID, "the same call with no delay is framed");
  });
  await withShim(t, { flags: ["--secret-tools", "--page-frames"], cdp: true, env: { } }, async ({ call, setState, files }) => {
    await call("new_page", { url: "https://portal.client.example/login" });
    const kept = files();
    setState({ shotDelayMs: 700 });
    const click = call("click", { pageId: 2, uid: "1_1" });
    await sleep(250);
    setState({ shotDelayMs: 0 });
    const asked = await call("request_secret", { pageId: 2, uid: "1_2", label: "Portal password", reason: "login" });
    assert.match(texts(asked).join("\n"), /Asked the person/);
    assert.equal(frameOf(await click), undefined, "the request opened while the page was being photographed");
    assert.deepEqual(files(), kept, "and nothing was written");
  });
});

test("the page read looks for a field that is a password under another type, and runs it in the page", async (t) => {
  // The probe is real page code: run it against a small object model with a toggled-to-text password field.
  const { frameProbeFn } = await import("./frames.mjs");
  const vm = await import("node:vm");
  const field = (over) => ({ type: "text", value: "", autocomplete: "", name: "", id: "", placeholder: "", getAttribute: () => "", ...over });
  const run = (inputs, location = { protocol: "https:", host: "Portal.Client.example:8443" }) => vm.runInNewContext(`(${frameProbeFn})()`, { location, document: { title: "t", body: { innerText: "x" }, querySelectorAll: (q) => (q === "input" ? inputs : []) } });
  assert.equal(run([field({ type: "password", value: "hunter2" })]).passwordFilled, true);
  assert.equal(run([field({ type: "text", value: "hunter2", name: "user_password" })]).passwordFilled, true, "toggled to text, named for what it is");
  assert.equal(run([field({ type: "text", value: "hunter2", placeholder: "Password" })]).passwordFilled, true);
  assert.equal(run([field({ type: "text", value: "hunter2", autocomplete: "current-password" })]).passwordFilled, true);
  assert.equal(run([field({ type: "password", value: "" })]).passwordFilled, false, "an empty field is a form, not a login in progress");
  assert.equal(run([field({ type: "text", value: "Mario", name: "username" })]).passwordFilled, false);
  assert.equal(run([]).passwordFilled, false);
  // The site of the page rides along for the frame's record: a host (and port) of a web page, nothing for any other address.
  assert.equal(run([]).host, "Portal.Client.example:8443");
  assert.equal(run([], { protocol: "about:", host: "" }).host, "");
  assert.equal(run([], { protocol: "file:", host: "" }).host, "");
});

test("a late answer to a screenshot too large to return still has its temporary file removed", async (t) => {
  await withShim(t, { env: { BROWSER_FRAME_TIMEOUT_MS: "1000" } }, async ({ call, setState, files }) => {
    const before = readdirSync(tmpdir()).filter((n) => n.startsWith("chrome-devtools-mcp-"));
    setState({ shot: "big", shotDelayMs: 1400 });
    assert.equal(frameOf(await call("click", { pageId: 1 })), undefined);
    await sleep(1200);
    assert.deepEqual(readdirSync(tmpdir()).filter((n) => n.startsWith("chrome-devtools-mcp-")), before, "the file the slow browser server wrote is gone");
    assert.deepEqual(files(), []);
  });
});

test("discardSavedShot does not follow a symlinked directory", () => {
  const root = mkdtempSync(join(tmpdir(), "discard-"));
  try {
    mkdirSync(join(root, "elsewhere"));
    writeFileSync(join(root, "elsewhere", "screenshot.jpeg"), "not the shim's");
    symlinkSync(join(root, "elsewhere"), join(root, "chrome-devtools-mcp-link"));
    const result = { content: [{ type: "text", text: `Saved screenshot to ${join(root, "chrome-devtools-mcp-link", "screenshot.jpeg")}.` }] };
    assert.equal(discardSavedShot(result, root), false);
    assert.ok(existsSync(join(root, "elsewhere", "screenshot.jpeg")));
    mkdirSync(join(root, "chrome-devtools-mcp-real"));
    writeFileSync(join(root, "chrome-devtools-mcp-real", "screenshot.png"), "x");
    assert.equal(discardSavedShot({ content: [{ type: "text", text: `Saved screenshot to ${join(root, "chrome-devtools-mcp-real", "screenshot.png")}.` }] }, root), true);
    assert.ok(!existsSync(join(root, "chrome-devtools-mcp-real")));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("the environment switch is exactly BROWSER_PAGE_FRAMES=1, and a stale frame goes by the timer without a write", async (t) => {
  await withShim(t, { flags: [], env: { BROWSER_PAGE_FRAMES: "1" } }, async ({ call }) => {
    assert.match(frameOf(await call("click", { pageId: 1 })), FRAME_ID);
  });
  for (const value of ["0", "true", "yes", ""]) {
    await withShim(t, { flags: [], env: { BROWSER_PAGE_FRAMES: value } }, async ({ call }) => {
      assert.equal(frameOf(await call("click", { pageId: 1 })), undefined, `BROWSER_PAGE_FRAMES=${value}`);
    });
  }
  await withShim(t, { env: { BROWSER_FRAME_TTL_MS: "1000" } }, async ({ call, files, pics }) => {
    await call("click", { pageId: 1 });
    assert.equal(pics().length, 1);
    await sleep(2600);
    assert.deepEqual(files(), [], "the one-minute timer (here half the time to live) removed it with no write to prompt it");
  });
});

test("frames.mjs: kinds by magic bytes, the line a result carries, the page a new tab opened", () => {
  assert.equal(imageKind(JPEG), "jpg");
  assert.equal(imageKind(PNG), "png");
  assert.equal(imageKind(Buffer.from("<svg onload=alert(1)>")), null);
  assert.equal(imageKind(Buffer.from([0xff, 0xd8])), null, "too short to be one");
  assert.match("frame: 0123456789abcdef0123456789abcdef", FRAME_LINE);
  for (const bad of ["frame: 0123456789ABCDEF0123456789abcdef", "frame: ../../etc/passwd", "frame: 0123456789abcdef0123456789abcde", "frame: 0123456789abcdef0123456789abcdef0", " frame: 0123456789abcdef0123456789abcdef"]) assert.doesNotMatch(bad, FRAME_LINE);
  // The page the call acted on, when the shim knew it.
  const id = "0123456789abcdef0123456789abcdef";
  assert.deepEqual(FRAME_LINE.exec(`frame: ${id} page: 12`).slice(1), [id, "12"]);
  assert.equal(frameLine(id), `frame: ${id}`);
  assert.equal(frameLine(id, 0), `frame: ${id} page: 0`);
  assert.equal(frameLine(id, 7), `frame: ${id} page: 7`);
  for (const bad of [-1, 1.5, "2", NaN, 1_000_000, null, undefined, {}]) assert.equal(frameLine(id, bad), `frame: ${id}`, `a page of ${String(bad)} is no page`);
  for (const bad of [`frame: ${id} page: `, `frame: ${id} page: -1`, `frame: ${id} page: 1234567`, `frame: ${id} page: 3 `, `frame: ${id}  page: 3`, `frame: ${id} page: 3x`, `frame: ${id} page: 3\nx`, `frame: ${id} pageId: 3`]) assert.doesNotMatch(bad, FRAME_LINE, JSON.stringify(bad));
  assert.equal(selectedPageId("ok\n## Pages\n1: A (https://a/) [selected]"), 1);
  assert.equal(selectedPageId("## Pages\n1: A (https://a/)\n2: B (https://b/) [selected] isolatedContext=work"), 2);
  assert.equal(selectedPageId("## Pages\n1: A [selected]\n2: B [selected]"), undefined);
  assert.equal(selectedPageId("no pages"), undefined);
  assert.equal(probeText({ title: "t", address: "https://a.example/", text: "x", extras: "" }), "t\nhttps://a.example/\nx\n");
  assert.equal(probeText({ title: "t" }), null);
  assert.equal(probeText(null), null);
});

test("the store refuses what is not a picture, what is too large, and a directory that is not this user's", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "frame-store-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const store = createFrameStore({ dir: join(root, "d"), ttlMs: 60_000, max: 5, maxBytes: 400 });
  assert.throws(() => store.put(Buffer.from("<html>")), /JPEG or a PNG/);
  assert.throws(() => store.put(Buffer.alloc(0)), /size/);
  assert.throws(() => store.put(Buffer.concat([JPEG, Buffer.alloc(1000)])), /size/);
  assert.throws(() => store.put("not a buffer"), /size/);
  assert.match(store.put(JPEG), FRAME_ID);
  // A directory of someone else's, a symlink in its place, and a plain file.
  assert.throws(() => createFrameStore({ dir: join(root, "d"), ttlMs: 1, max: 1, maxBytes: 400, uid: process.getuid() + 1 }).put(JPEG), /owns/);
  mkdirSync(join(root, "real"), { mode: 0o700 });
  symlinkSync(join(root, "real"), join(root, "link"));
  assert.throws(() => createFrameStore({ dir: join(root, "link"), ttlMs: 1, max: 1, maxBytes: 400 }).put(JPEG), /owns/);
  writeFileSync(join(root, "file"), "x");
  assert.throws(() => createFrameStore({ dir: join(root, "file"), ttlMs: 1, max: 1, maxBytes: 400 }).put(JPEG));
  // Not 0700 to begin with: made so.
  mkdirSync(join(root, "open"), { mode: 0o755 });
  createFrameStore({ dir: join(root, "open"), ttlMs: 60_000, max: 1, maxBytes: 400 }).put(JPEG);
  assert.equal(statSync(join(root, "open")).mode & 0o777, 0o700);
});

test("the sweep removes the expired and the oldest over the cap, and touches only names it made", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "frame-sweep-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const clock = Date.now();
  let skew = 0;
  const store = createFrameStore({ dir: root, ttlMs: 1000, max: 2, maxBytes: 4000, now: () => clock + skew });
  const stamp = (id, ext, at) => utimesSync(join(root, `${id}.${ext}`), new Date(at), new Date(at));
  writeFileSync(join(root, "notes.txt"), "mine");
  writeFileSync(join(root, "0123456789abcdef0123456789abcdef.svg"), "not ours");
  const old = store.put(JPEG);
  stamp(old, "jpg", clock - 5000);
  const a = store.put(JPEG);
  stamp(a, "jpg", clock - 30);
  const b = store.put(PNG);
  stamp(b, "png", clock - 20);
  const c = store.put(JPEG);
  stamp(c, "jpg", clock - 10);
  assert.deepEqual(readdirSync(root).sort(), ["0123456789abcdef0123456789abcdef.svg", `${b}.json`, `${b}.png`, `${c}.jpg`, `${c}.json`, "notes.txt"].sort(), `expired ${old} and the oldest ${a} are gone with their records, the strangers stay`);
  // A temporary file a crashed writer left is removed after a minute, not served.
  writeFileSync(join(root, "ffffffffffffffffffffffffffffffff.tmp"), "half");
  stamp("ffffffffffffffffffffffffffffffff", "tmp", clock - 120_000);
  store.sweep();
  assert.equal(existsSync(join(root, "ffffffffffffffffffffffffffffffff.tmp")), false);
  // Time moves on: both that are left expire.
  skew = 2000;
  store.sweep();
  assert.deepEqual(readdirSync(root).sort(), ["0123456789abcdef0123456789abcdef.svg", "notes.txt"]);
});

test("the sweep keeps the newest picture of each tab and spends the older ones first, whatever their age", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "frame-tabs-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const clock = Date.now();
  const store = createFrameStore({ dir: root, ttlMs: 600_000, max: 4, maxBytes: 4000, now: () => clock });
  let age = 5000;
  const put = (port, pageId) => {
    const id = store.put(JPEG, { port, pageId, tool: "click" });
    for (const ext of ["jpg", "json"]) utimesSync(join(root, `${id}.${ext}`), new Date(clock - age), new Date(clock - age));
    age -= 100;
    return id;
  };
  const left = () => readdirSync(root).filter((n) => n.endsWith(".jpg")).map((n) => n.slice(0, 32));
  // The oldest picture of the store is the only one of its tab, and a busy tab fills the rest: the busy tab's older pictures go.
  const lone = put(9391, 1);
  const busy = [put(9391, 2), put(9391, 2), put(9391, 2)];
  assert.deepEqual(left().sort(), [lone, ...busy].sort());
  busy.push(put(9391, 2));
  assert.deepEqual(left().sort(), [lone, ...busy.slice(1)].sort(), "the oldest of the busy tab went, not the lone tab's only picture");
  // The same page number on another profile is another tab.
  const other = put(9392, 2);
  assert.deepEqual(left().sort(), [lone, ...busy.slice(2), other].sort());
  assert.equal(readdirSync(root).filter((n) => n.endsWith(".json")).length, 4, "a record goes with its picture");
  // Every tab holds its newest and a new tab is still stored: the busy tab's one older picture makes room.
  const fresh = put(9391, 3);
  assert.deepEqual(left().sort(), [lone, busy.at(-1), other, fresh].sort(), "every tab still has its newest picture");
  // A picture without a record is of no known tab: it goes before any tab's newest, and then the oldest newest goes.
  const bare = join(root, "ffffffffffffffffffffffffffffffff.jpg");
  writeFileSync(bare, JPEG);
  utimesSync(bare, new Date(clock - 100), new Date(clock - 100));
  const next = put(9391, 4);
  assert.equal(existsSync(bare), false);
  assert.deepEqual(left().sort(), [busy.at(-1), other, fresh, next].sort(), "the lone picture was the oldest of the tabs' newest");
});

test("the record of a frame holds a host and a title and no address, and what is not of the expected shape is left out", () => {
  assert.deepEqual(probeSite({ host: "Portal.Client.example:8443", title: "  Prenota\u0000 un tavolo \n" }), { host: "portal.client.example:8443", title: "Prenota un tavolo" });
  // Chrome names an untitled page by its address, which carries the path.
  for (const title of ["portal.client.example/account/12345", "https://portal.client.example/account?token=abc", "portal.client.example", "portal.client.example:8443/x", "about:blank", "file:///home/user/secret.txt", "data:text/html,hi", "example.org/a?b=c"]) {
    assert.equal(probeSite({ host: "portal.client.example:8443", title }).title, "", title);
  }
  // An ordinary title that merely contains a colon or a dot is kept.
  for (const title of ["Re: invoice 12", "Dashboard 2.0", "Fatture: ottobre", "Shop - example.org"]) assert.equal(probeSite({ host: "portal.client.example", title }).title, title);
  for (const host of ["portal.client.example/path", "a b", "x?y=1", "user@evil.example", "", 5, null, undefined, "[::1]:8080", "a".repeat(300)]) assert.equal(probeSite({ host, title: "t" }).host, undefined, JSON.stringify(host));
  assert.equal(probeSite({ host: "x".repeat(60) + ".example", title: "t".repeat(200) }).title.length, 80);
  const record = frameRecord({ port: 9391, pageId: 4, host: "a.example", title: "T", tool: "click", url: "https://a.example/secret?token=1", text: "page text" }, 1234);
  assert.deepEqual(record, { v: 1, port: 9391, pageId: 4, host: "a.example", title: "T", tool: "click", ts: 1234 });
  assert.deepEqual(JSON.parse(JSON.stringify(frameRecord({ port: -1, pageId: 1.5, host: "a.example", tool: "Click Now!" }, 1))), { v: 1, host: "a.example", ts: 1 }, "a port or page of the wrong shape and a tool that is no name are dropped");
});

test("a click on a tab that is not in front is photographed with its page brought to the front, and the next call is not held", async (t) => {
  // The browser server of the real one: a screenshot of a page that is not in front is never answered and holds the lock.
  await withShim(t, { state: { strictFront: true, probe: { ...CLEAN_PAGE, host: "portal.client.example" } } }, async ({ call, calls, records, pics }) => {
    const first = await call("new_page", { url: "https://portal.client.example/a" }); // page 2, now in front
    assert.match(frameOf(first), FRAME_ID);
    const started = Date.now();
    const click = await call("click", { pageId: 1, uid: "1_1" }); // page 1 is behind it
    assert.match(frameOf(click), FRAME_ID, "a picture of the tab the click acted on");
    assert.ok(Date.now() - started < 2500, "not the 8 seconds of a screenshot nobody answers");
    assert.equal(texts(click).at(-1), `frame: ${frameOf(click)} page: 1`);
    const mine = calls().filter((c) => c.internal).slice(-6);
    assert.deepEqual(mine.map((c) => [c.name, c.args.pageId]), [["list_pages", undefined], ["select_page", 1], ["take_screenshot", 1], ["list_pages", undefined], ["select_page", 2], ["evaluate_script", 1]]);
    assert.equal(mine[1].args.bringToFront, true);
    assert.equal(mine[4].args.bringToFront, undefined, "the selection is put back without moving the front");
    assert.deepEqual(Object.values(records()).map((r) => [r.pageId, r.host]).sort(), [[1, "portal.client.example"], [2, "portal.client.example"]]);
    // And the model's own next call is answered at once: nothing was left holding the browser server's lock.
    const next = await call("list_pages", {});
    assert.match(texts(next).join("\n"), /## Pages/);
    assert.equal(pics().length, 2);
  });
});

test("two clicks on two tabs at once are each photographed, one capture at a time", async (t) => {
  await withShim(t, { state: { strictFront: true } }, async ({ call, calls, records }) => {
    await call("new_page", { url: "https://portal.client.example/a" });
    const before = calls().length;
    const [a, b] = await Promise.all([call("click", { pageId: 1, uid: "1_1" }), call("click", { pageId: 2, uid: "2_1" })]);
    assert.match(frameOf(a), FRAME_ID);
    assert.match(frameOf(b), FRAME_ID);
    assert.match(texts(a).at(-1), /page: 1$/);
    assert.match(texts(b).at(-1), /page: 2$/);
    // A capture is the page to the front, its picture and its read, and the next capture starts after it: the front is never
    // taken away between a page's two calls.
    const own = (c) => c.internal && c.name !== "list_pages" && !(c.name === "select_page" && !c.args.bringToFront);
    const mine = calls().slice(before).filter(own).map((c) => [c.name, c.args.pageId]);
    assert.equal(mine.length, 6);
    for (const [i, name] of ["select_page", "take_screenshot", "evaluate_script"].entries()) {
      assert.equal(mine[i][0], name);
      assert.equal(mine[i + 3][0], name);
      assert.equal(mine[i][1], mine[0][1], "the first capture is of one page");
      assert.equal(mine[i + 3][1], mine[3][1], "the second is of the other");
    }
    assert.notEqual(mine[0][1], mine[3][1]);
    assert.equal(Object.keys(records()).length, 3);
  });
});

test("a frame that is withheld brings nothing to the front, and one whose page cannot be brought there has none", async (t) => {
  await withShim(t, {}, async ({ call, calls, answers, setState, files }) => {
    answers.control = { allowed: false, code: "HUMAN_HAS_CONTROL", reason: "he is driving" };
    assert.equal(frameOf(await call("click", { pageId: 1 })), undefined);
    setState({ probe: { title: "Just a moment...", text: "Verify you are human\nChecking your browser", extras: "" } });
    answers.control = { allowed: true };
    assert.equal(frameOf(await call("click", { pageId: 1 })), undefined, "the result is not a wall, the page is: still read first");
    assert.deepEqual(calls().filter((c) => c.internal && c.name === "select_page" && c.args.bringToFront).length, 1, "only the one whose page was looked at ran its capture that far");
    setState({ probe: CLEAN_PAGE, result: "ok", failTool: "select_page" });
    const failed = await call("click", { pageId: 1 });
    assert.equal(frameOf(failed), undefined);
    assert.equal(texts(failed)[0], "ok", "the call's own result still arrives");
    assert.deepEqual(files(), [], "and nothing was written");
  });
});

test("a browser server that does not route by page gets a frame with no page, and nothing is brought to the front", async (t) => {
  await withShim(t, { state: { noRouting: true } }, async ({ call, calls, records }) => {
    const result = await call("click", { uid: "1_1" });
    const id = frameOf(result);
    assert.match(id, FRAME_ID);
    assert.equal(texts(result).at(-1), `frame: ${id}`, "no page to name");
    assert.deepEqual(calls().filter((c) => c.internal).map((c) => c.name), ["take_screenshot", "evaluate_script"]);
    assert.deepEqual(Object.keys(records()[id]).sort(), ["port", "title", "tool", "ts", "v"]);
  });
});

test("the record carries the host the page is on and never its path, and the busy tab does not push out another tab's newest picture", async (t) => {
  await withShim(t, { env: { BROWSER_FRAME_MAX: "3" }, state: { probe: { ...CLEAN_PAGE, title: "portal.client.example/account/12345", host: "portal.client.example" } } }, async ({ call, records, pics }) => {
    const id = frameOf(await call("click", { pageId: 1 }));
    assert.deepEqual(records()[id], { ...records()[id], host: "portal.client.example", pageId: 1 });
    assert.equal(records()[id].title, undefined, "a title that is the address is no title");
    assert.equal(JSON.stringify(records()).includes("account"), false);
    // Three pictures of page 1, one of page 2, then page 1 again, with room for three: page 2's only picture stays.
    await call("click", { pageId: 1 });
    await call("click", { pageId: 1 });
    const two = frameOf(await call("new_page", { url: "https://portal.client.example/b" }));
    await call("click", { pageId: 1 });
    const kept = Object.entries(records()).map(([k, r]) => [r.pageId, k]);
    assert.equal(pics().length, 3);
    assert.ok(kept.some(([page, k]) => page === 2 && k === two), "the tab opened between the clicks kept its picture");
    assert.equal(kept.filter(([page]) => page === 1).length, 2);
  });
});

// bringing a page to the front makes the browser server select it. With page routing on, a page tool without a `pageId`
// is refused by the server's own input check (measured on 1.9.0: "Required at pageId"), so no call of the model can land on the
// page the shim selected; what the model can read is the `[selected]` line of its page lists, and that is put back.
test("the page the browser server had selected is put back after a frame, unless the model moved it meanwhile", async (t) => {
  await withShim(t, {}, async ({ call, calls, setState }) => {
    await call("new_page", { url: "https://portal.client.example/a" }); // page 2 selected and in front
    assert.match(frameOf(await call("click", { pageId: 1, uid: "1_1" })), FRAME_ID);
    const after = await call("list_pages", {});
    assert.match(texts(after).join("\n"), /^2: T .*\[selected\]$/m, "the model's page list still says page 2 is selected");
    // A select_page of the model's own that lands while the picture is taken is not undone.
    setState({ moveSelectedOnShot: 3 });
    const before = calls().length;
    assert.match(frameOf(await call("click", { pageId: 1, uid: "1_1" })), FRAME_ID);
    const internal = calls().slice(before).filter((c) => c.internal);
    assert.equal(internal.filter((c) => c.name === "select_page").length, 1, "only the bringing to the front: nothing put back over the model's choice");
    assert.match(texts(await call("list_pages", {})).join("\n"), /^3: T .*\[selected\]$/m);
  });
});

test("the model's own screenshot of a tab that is not in front is taken with its page brought forward, and its selection put back first", async (t) => {
  await withShim(t, { state: { strictFront: true } }, async ({ call, calls }) => {
    await call("new_page", { url: "https://portal.client.example/a" }); // page 2 in front, page 1 behind it
    const before = calls().length;
    const started = Date.now();
    const shot = await call("take_screenshot", { pageId: 1 });
    assert.equal(shot.content.some((c) => c.type === "image"), true, "a picture, not the hang of a page nobody draws");
    assert.ok(Date.now() - started < 2500);
    assert.deepEqual(calls().slice(before).map((c) => [c.internal, c.name, c.args.pageId, c.args.bringToFront]), [
      [true, "list_pages", undefined, undefined],
      [true, "select_page", 1, true],
      [false, "take_screenshot", 1, undefined],
      [true, "list_pages", undefined, undefined],
      [true, "select_page", 2, undefined],
    ]);
    // The answer came after the selection was put back, so the very next page list is not a step behind, and nothing is held.
    assert.match(texts(await call("list_pages", {})).join("\n"), /^2: T .*\[selected\]$/m);
  });
});

test("a screenshot of the model's and a frame's capture at once take the front in turn", async (t) => {
  await withShim(t, { state: { strictFront: true } }, async ({ call }) => {
    await call("new_page", { url: "https://portal.client.example/a" });
    const [click, shot] = await Promise.all([call("click", { pageId: 1, uid: "1_1" }), call("take_screenshot", { pageId: 2 })]);
    assert.match(frameOf(click), FRAME_ID);
    assert.equal(shot.content.some((c) => c.type === "image"), true);
    assert.match(texts(await call("list_pages", {})).join("\n"), /## Pages/, "and the next call is answered");
  });
});

test("the model's screenshot while a person drives the profile, or with the flag off, brings nothing to the front", async (t) => {
  await withShim(t, {}, async ({ call, calls, answers }) => {
    answers.control = { allowed: false, code: "HUMAN_HAS_CONTROL", reason: "he is driving" };
    const shot = await call("take_screenshot", { pageId: 1 });
    assert.equal(shot.content.some((c) => c.type === "image"), true, "a read is still answered");
    assert.deepEqual(calls().filter((c) => c.internal), [], "his screen is not moved");
  });
  await withShim(t, { flags: [] }, async ({ call, calls }) => {
    await call("take_screenshot", { pageId: 1 });
    assert.deepEqual(calls().filter((c) => c.internal), []);
  });
  await withShim(t, { state: { noRouting: true } }, async ({ call, calls }) => {
    await call("take_screenshot", {});
    assert.deepEqual(calls().filter((c) => c.internal), [], "no page to name on a server that does not route by page");
  });
});

// 2026-10-14: the model's own screenshots were PNGs of 0.5 to 1.2 MB, which the head's runtime drops on the way to the
// model (model-screenshot.mjs). The shim now asks for a JPEG, and says so when one is still too large.
test("the model's screenshot is asked for as a JPEG, and one still too large becomes a sentence instead of vanishing", async (t) => {
  await withShim(t, { flags: [] }, async ({ call, calls, setState }) => {
    const small = await call("take_screenshot", { pageId: 1 });
    assert.equal(small.content.some((c) => c.type === "image"), true, "a picture that fits reaches the model");
    const asked = calls().filter((c) => c.name === "take_screenshot" && !c.internal).map((c) => c.args);
    assert.deepEqual(asked, [{ pageId: 1, format: "jpeg", quality: 75 }]);

    await call("take_screenshot", { pageId: 1, fullPage: true, format: "png" });
    assert.deepEqual(calls().filter((c) => c.name === "take_screenshot" && !c.internal).at(-1).args, { pageId: 1, fullPage: true, format: "jpeg", quality: 50 });

    setState({ jpeg: "A".repeat(360_000) });
    const big = await call("take_screenshot", { pageId: 1 });
    assert.equal(big.isError ?? false, false);
    assert.equal(big.content.some((c) => c.type === "image"), false, "no image the runtime would drop in silence");
    assert.match(texts(big).join("\n"), /more than the \d+ KB a picture can be to reach you/);
  });
});
