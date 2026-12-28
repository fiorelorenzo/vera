// The desktop tools (`desktop-tools.mjs`) over the real service and guard, against a fake engine whose front plays an app: what is sent to it, what is not, and what the record says.
// The real LibreOffice is `desktop-tools-docker.test.mjs`.
import assert from "node:assert/strict";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import sharp from "sharp";
import { sandboxPolicyFromTenant, serve } from "../../install/docker-guard.mjs";
import { createDesktops } from "./desktop.mjs";
import { createDrafts } from "./desktop-drafts.mjs";
import { fakeEngine } from "./desktop-engine.fixture.mjs";
import { desktopRuntime } from "./desktop-runtime.mjs";
import { createDesktopTools } from "./desktop-tools.mjs";
import { dockerClient } from "./docker-api.mjs";
import { createWorkspace } from "./workspace.mjs";

const ANA = "a".repeat(24);
const OWNER = { userId: ANA, voice: "chat" };
const CHAT = "11111111-1111-4111-8111-111111111111";
const SECRET = "SALARIES OF EVERYBODY";
const SCREEN = await sharp({ create: { width: 1280, height: 800, channels: 3, background: "#fff" } }).jpeg().toBuffer();

const node = (ref, role, name, actions, x) => ({ ref, role, depth: 3, name: { status: "present", value: name }, states: [], actions, enabled: true, ...(x === undefined ? {} : { bounds: { x, y: 100, width: 20, height: 20 } }) });

/** An app behind the front: one document window, a few controls, and whatever a test makes it do with an action. */
function app() {
  const fake = {
    windows: [{ root_id: "w1", kind: "window", title: "report.ods — LibreOffice Calc", focused: true }],
    nodes: [node("@e1", "button", "Bold", ["focus", "press"], 40), node("@e2", "menu_item", "Bold", ["press"]), node("@e3", "text", SECRET, ["set_text"], 200)],
    /** Every transaction that reached the controller. */
    sent: [],
    /** The scope of every snapshot asked. */
    scopes: [],
    /** The windows cannot be asked. */
    blind: false,
    /** Answers the next transactions, else they are dispatched: (body, res, container) */
    onAction: [],
  };
  const json = (res, status, body) => {
    res.writeHead(status, { "content-type": "application/json" });
    res.end(JSON.stringify(body));
  };
  const data = (res, body) => json(res, 200, { ok: true, data: body });
  fake.behaviour = (engine) => (req, res, container) => {
    const url = new URL(req.url, "http://front");
    if (["/health", "/document", "/documents"].includes(url.pathname)) return engine.front(req, res, container);
    const chunks = [];
    req.on("data", (chunk) => chunks.push(chunk));
    req.on("end", () => {
      const body = chunks.length ? JSON.parse(Buffer.concat(chunks)) : undefined;
      if (url.pathname === "/accessibility/roots") {
        if (fake.blind) return res.destroy();
        const desktop = { root_id: "d", kind: "desktop", title: "Desktop", provider: "linux-x11", focused: false };
        return data(res, { roots: [desktop, ...fake.windows.flatMap((window) => [{ ...window, provider: "linux-x11" }, { ...window, root_id: `s${window.root_id}`, title: window.accessible ?? window.title, provider: "linux_atspi", focused: false, active: window.focused }])] });
      }
      if (url.pathname === "/accessibility/snapshot") {
        fake.scopes.push(body.scope);
        return data(res, { state: { header: { state_id: "semantic" }, outline: fake.nodes, truncation: { truncated: false } } });
      }
      if (url.pathname === "/accessibility/search") return data(res, { matches: fake.nodes.filter((n) => n.name.value.toLowerCase().includes(body.query.toLowerCase())).map((n) => ({ node: n })) });
      if (url.pathname === "/screenshot/") return data(res, { state: { header: { state_id: "visual" }, image: { media_type: "image/jpeg", base64: SCREEN.toString("base64") } } });
      if (url.pathname === "/actions") {
        fake.sent.push(body);
        const next = fake.onAction.shift();
        if (next) return next(body, res, container);
        return data(res, { results: body.actions.map(() => ({ execution: { status: "dispatched" } })) });
      }
      json(res, 404, { error: "not found" });
    });
  };
  fake.stale = (_body, res) => json(res, 409, { ok: false, error: { code: "state_stale" } });
  fake.dispatched = (body, res) => data(res, { results: body.actions.map(() => ({ execution: { status: "dispatched" } })) });
  return fake;
}

async function installation(t, { enabled = true } = {}) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "desk-tools-")));
  const engine = fakeEngine();
  const fake = app();
  engine.behaviour = fake.behaviour(engine);
  const daemon = join(root, "d.sock");
  await engine.listen(daemon);
  const socket = join(root, "g.sock");
  const policy = sandboxPolicyFromTenant({ id: "acme", workspace: { jobs: { cpus: 1, memoryMb: 256, outputMb: 1 } }, features: { desktop: true }, desktop: { memoryMb: 1536 } }, { desktopImage: "vera-desktop:test", workspaceRoot: root });
  const guard = serve({ policy, socket, upstream: daemon, log: () => {} });
  await new Promise((resolve) => guard.once("listening", resolve));
  const workspace = createWorkspace({ dir: root });
  await workspace.save(OWNER, { path: "report.ods", buffer: Buffer.from("the report") });
  const desktops = createDesktops({ runs: desktopRuntime({ client: dockerClient({ socketPath: socket }), root, hostRoot: root, tenantId: "acme" }), workspace, drafts: createDrafts({ dir: root, tenantId: "acme" }), tenantId: "acme", image: "vera-desktop:test", memoryMb: 1536, idleMinutes: 10, atOnce: 1, availableMemoryGB: () => 8, tickMs: 3_600_000, pollMs: 10, openMs: 5000 });
  t.after(async () => {
    await desktops.stopAll();
    await new Promise((resolve) => guard.close(resolve));
    await engine.close();
    rmSync(root, { recursive: true, force: true });
  });
  const records = [];
  const tools = createDesktopTools({ desktops, enabled, authorize: () => ({ ok: true, caller: OWNER }), log: (event) => records.push(event), settleMs: 1 });
  const call = (name, args = {}, conversationId = CHAT) => tools.call(name, args, { conversationId });
  return { tools, call, fake, engine, workspace, records };
}

async function open(installed) {
  const opened = await installed.call("desktop_open", { path: "report.ods" });
  assert.equal(opened.isError, undefined, opened.text);
}

test("a control is pressed by its name, the one on screen, and the record holds no word of the document", async (t) => {
  const installed = await installation(t);
  const { call, fake, records } = installed;
  await open(installed);
  const looked = await call("desktop_look", { find: "salaries" });
  assert.match(looked.text, /text "SALARIES OF EVERYBODY"/);
  assert.deepEqual(await call("desktop_act", { action: "press", name: "Bold" }), { text: "Done." });
  assert.deepEqual(fake.sent.map((body) => body.actions), [[{ action: "press", target: { ref: "@e1" } }]]);
  await call("desktop_act", { action: "type", name: SECRET, text: SECRET });
  const recorded = records.filter((event) => event.msg === "a desktop action");
  assert.deepEqual(recorded.map((event) => [event.tool, event.action, event.control, event.by, event.result, event.userId, event.voice]), [
    ["desktop_open", undefined, undefined, undefined, "done", ANA, "chat"],
    ["desktop_act", "press", "button", "name", "done", ANA, "chat"],
    ["desktop_act", "type", "text", "name", "done", ANA, "chat"],
  ]);
  assert.ok(!JSON.stringify(records).includes("SALARIES") && !JSON.stringify(records).includes("report"), JSON.stringify(records));
});

test("when the window changed since it was looked at, nothing is sent and what is there now comes back", async (t) => {
  const installed = await installation(t);
  const { call, fake } = installed;
  await open(installed);
  await call("desktop_look", { find: "Bold" });
  fake.windows = [{ ...fake.windows[0], focused: false }, { root_id: "w2", kind: "dialog", title: "Find and Replace", focused: true }];
  const acted = await call("desktop_act", { action: "press", name: "Bold" });
  assert.match(acted.text, /^Not done: the window changed/);
  assert.match(acted.text, /"Find and Replace"/);
  assert.ok(acted.image, "with a picture of it");
  assert.deepEqual(fake.sent, []);
});

test("a dialog whose accessible name is not its title is still the one that is read", async (t) => {
  const installed = await installation(t);
  const { call, fake } = installed;
  fake.windows = [{ root_id: "w9", kind: "dialog", title: "Confirm File Format", accessible: "Question", focused: true }];
  fake.nodes = [node("@e1", "button", "Use Text CSV Format!", ["press"], 10)];
  await open(installed);
  await call("desktop_act", { action: "press", name: "Use Text CSV Format!" });
  assert.deepEqual(fake.scopes.at(-1), { type: "root", root_id: "sw9" });
});

test("an action whose answer was lost is sent once and never again, and the next one has to look first", async (t) => {
  const installed = await installation(t);
  const { call, fake, records } = installed;
  await open(installed);
  fake.onAction.push((_body, res) => res.destroy());
  const lost = await call("desktop_act", { action: "press", name: "Bold" });
  assert.equal(lost.isError, true);
  assert.match(lost.text, /not known.*not repeated/);
  assert.equal(records.at(-1).result, "unknown");
  assert.match((await call("desktop_act", { action: "press", name: "Bold" })).text, /^Not done: look first/);
  assert.equal(fake.sent.length, 1);
});

test("an action that was done and could not be looked at after is said done, and is not sent again from what was read before", async (t) => {
  const installed = await installation(t);
  const { call, fake } = installed;
  await open(installed);
  fake.onAction.push((body, res) => {
    fake.blind = true;
    fake.dispatched(body, res);
  });
  const done = await call("desktop_act", { action: "keys", keys: "down" });
  assert.match(done.text, /^Done, but the window could not be read.*Do not send it again: look first\.$/);
  fake.blind = false;
  assert.match((await call("desktop_act", { action: "keys", keys: "down" })).text, /^Not done: look first/);
  assert.equal(fake.sent.length, 1);
});

test("a refusal with nothing sent is repeated only for the same control at the same place", async (t) => {
  const installed = await installation(t);
  const { call, fake } = installed;
  await open(installed);
  fake.onAction.push(fake.stale);
  assert.deepEqual(await call("desktop_act", { action: "press", name: "Bold" }), { text: "Done." });
  assert.equal(fake.sent.length, 2);

  fake.sent.length = 0;
  fake.onAction.push((body, res) => {
    fake.nodes = [node("@e9", "button", "Bold", ["press"], 640)];
    fake.stale(body, res);
  });
  const moved = await call("desktop_act", { action: "press", name: "Bold" });
  assert.match(moved.text, /^Not done: what you chose changed/);
  assert.equal(fake.sent.length, 1);
});

test("with no window listed it looks at the whole screen, and acts on what is there by name", async (t) => {
  const installed = await installation(t);
  const { call, fake } = installed;
  fake.windows = [];
  fake.nodes = [{ ...node("@e1", "dialog", "Text Import", []), depth: 2 }, node("@e2", "button", "OK", ["press"], 10)];
  const opened = await call("desktop_open", { path: "report.ods" });
  assert.match(opened.text, /No window is listed yet: "Text Import" is on the screen\./);
  assert.match(opened.text, /button "OK"/);
  assert.ok(opened.image);
  await call("desktop_act", { action: "press", name: "OK" });
  assert.deepEqual(fake.sent[0].actions, [{ action: "press", target: { ref: "@e2" } }]);
});

test("a point is one of a picture shown since the last action", async (t) => {
  const installed = await installation(t);
  const { call, fake } = installed;
  await open(installed);
  assert.match((await call("desktop_act", { action: "press", x: 50, y: 110 })).text, /^Not done: a point is one of a picture/);
  assert.deepEqual(fake.sent, []);
  assert.deepEqual(await call("desktop_act", { action: "press", x: 50, y: 110 }), { text: "Done." });
  assert.deepEqual(fake.sent[0].actions, [{ action: "click", target: { point: { space: "capture_px", x: 50, y: 110 } }, button: "left", count: 1 }]);
  assert.match((await call("desktop_act", { action: "press", x: 50, y: 110 })).text, /^Not done/, "the picture is of before that press");
  assert.equal(fake.sent.length, 1);
});

test("saving presses Ctrl+S in the app and copies what it wrote into the folder, beside the original", async (t) => {
  const installed = await installation(t);
  const { call, fake, workspace } = installed;
  await open(installed);
  fake.onAction.push((body, res, container) => {
    container.save("report.ods", "the report, edited");
    fake.dispatched(body, res);
  });
  const saved = await call("desktop_save");
  assert.match(saved.text, /^Saved as 2-report\.ods/);
  assert.deepEqual(fake.sent[0].actions, [{ action: "hotkey", keys: ["ctrl", "s"], target: { focused: true } }]);
  assert.equal((await workspace.readFile(OWNER, { path: "2-report.ods", maxBytes: 100 })).buffer.toString(), "the report, edited");
  assert.equal((await workspace.readFile(OWNER, { path: "report.ods", maxBytes: 100 })).buffer.toString(), "the report");
  assert.equal((await call("desktop_close")).text, "Closed.");
});

test("a desktop is the chat's that opened it: another chat neither sees it nor acts on it, and can only close it", async (t) => {
  const installed = await installation(t);
  const { call, fake } = installed;
  await open(installed);
  const other = "22222222-2222-4222-8222-222222222222";
  for (const [name, args] of [["desktop_look", {}], ["desktop_act", { action: "press", name: "Bold" }], ["desktop_save", {}], ["desktop_open", { path: "report.ods" }]]) {
    const refused = await call(name, args, other);
    assert.match(refused.text, /open in another chat/, name);
  }
  assert.deepEqual(fake.sent, []);
  assert.equal((await call("desktop_close", {}, other)).text, "Closed.");
});

test("a tool takes no desktop, person or voice, and with desktops off there is none", async (t) => {
  const installed = await installation(t);
  const { tools, call } = installed;
  assert.deepEqual(tools.definitions.map((tool) => tool.name), ["desktop_open", "desktop_look", "desktop_act", "desktop_save", "desktop_close"]);
  for (const argument of ["id", "desktop", "userId", "person", "voice", "url", "address"]) {
    assert.ok(tools.definitions.every((tool) => !(argument in tool.inputSchema.properties)), argument);
    assert.match((await call("desktop_look", { [argument]: "x" })).text, /unknown argument/);
  }
  const off = await installation(t, { enabled: false });
  assert.deepEqual(off.tools.definitions, []);
  assert.match((await off.call("desktop_open", { path: "report.ods" })).text, /not turned on/);
  assert.equal(off.engine.containers.size, 0);
});
