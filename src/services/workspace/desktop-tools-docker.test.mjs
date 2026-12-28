// The desktop tools on a real LibreOffice, behind the real service and guard, with no model: each call is what a voice would send. A sheet gets a chart and is saved, the import dialog of a
// CSV is answered before there is any window, and a window that opens between a look and an action stops the action. Off unless VERA_TEST_DESKTOP_IMAGE names a built image
// (deploy/desktop-container/Dockerfile). One desktop at a time.
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { promisify } from "node:util";
import { ods, row, textCell, unzip } from "../../../deploy/desktop-container/ods.fixture.mjs";
import { optIn } from "../../../deploy/test-sandbox/prerequisites.mjs";
import { sandboxPolicyFromTenant, serve } from "../../install/docker-guard.mjs";
import { createDesktops } from "./desktop.mjs";
import { createDrafts } from "./desktop-drafts.mjs";
import { desktopRuntime } from "./desktop-runtime.mjs";
import { createDesktopTools } from "./desktop-tools.mjs";
import { dockerClient } from "./docker-api.mjs";
import { createWorkspace } from "./workspace.mjs";

const IMAGE = process.env.VERA_TEST_DESKTOP_IMAGE;
const run = promisify(execFile);
const docker = async (...args) => (await run("docker", args, { maxBuffer: 32 * 1024 * 1024 })).stdout.trim();
const OWNER = { userId: "a".repeat(24), voice: "chat" };
const CHAT = "11111111-1111-4111-8111-111111111111";
const MEMORY_MB = 1536;

const number = (v) => `<table:table-cell office:value-type="float" office:value="${v}"><text:p>${v}</text:p></table:table-cell>`;
const EXPENSES = ods(
  `<table:table table:name="Expenses">${row(textCell("Month") + textCell("Amount"))}${[["January", 120], ["February", 95], ["March", 180], ["April", 60]].map(([m, v]) => row(textCell(m) + number(v))).join("")}</table:table>`,
);

async function installation(t) {
  const tenant = `dtt-${process.pid}`;
  const root = realpathSync(mkdtempSync(join(tmpdir(), "desktop-tools-")));
  const socket = join(root, "g.sock");
  const policy = sandboxPolicyFromTenant({ id: tenant, workspace: { jobs: { cpus: 1, memoryMb: 256, outputMb: 1 } }, features: { desktop: true }, desktop: { memoryMb: MEMORY_MB } }, { desktopImage: IMAGE, workspaceRoot: root });
  const guard = serve({ policy, socket, upstream: "/var/run/docker.sock", log: () => {} });
  await new Promise((resolve) => guard.once("listening", resolve));
  const workspace = createWorkspace({ dir: root });
  const desktops = createDesktops({ runs: desktopRuntime({ client: dockerClient({ socketPath: socket }), root, hostRoot: root, tenantId: tenant }), workspace, drafts: createDrafts({ dir: root, tenantId: tenant }), tenantId: tenant, image: IMAGE, memoryMb: MEMORY_MB, idleMinutes: 10, atOnce: 1, floorGb: 0 });
  t.after(async () => {
    await desktops.stopAll().catch(() => {});
    const left = (await docker("ps", "--all", "--quiet", "--filter", `label=com.vera.desktop.tenant=${tenant}`)).split("\n").filter(Boolean);
    if (left.length) await docker("rm", "--force", ...left);
    await new Promise((resolve) => guard.close(resolve));
    rmSync(root, { recursive: true, force: true });
  });
  const records = [];
  const tools = createDesktopTools({ desktops, enabled: true, authorize: () => ({ ok: true, caller: OWNER }), log: (event) => records.push(event) });
  /** One tool call, with what it answered and how long it took kept in the test's output. */
  const call = async (name, args = {}) => {
    const started = Date.now();
    const answer = await tools.call(name, args, { conversationId: CHAT });
    t.diagnostic(`${name} ${JSON.stringify(args)} (${Date.now() - started} ms${answer.image ? `, picture ${Math.round(answer.image.data.length / 1024)} KB` : ""})${answer.isError ? " ERROR" : ""}\n${answer.text.slice(0, 2500)}`);
    return answer;
  };
  const file = async (path) => (await workspace.readFile(OWNER, { path, maxBytes: 5 * 1024 ** 2 }));
  return { workspace, desktops, call, records, file };
}

test("a voice's desktop tools on a real LibreOffice", { skip: optIn("VERA_TEST_DESKTOP_IMAGE", "a built desktop image (deploy/desktop-container/Dockerfile)"), timeout: 600_000 }, async (t) => {
  const { workspace, desktops, call, records, file } = await installation(t);
  await workspace.save(OWNER, { path: "expenses.ods", buffer: EXPENSES });
  await workspace.save(OWNER, { path: "expenses.csv", buffer: Buffer.from("Month,Amount\nJanuary,120\nFebruary,95\n") });
  const done = async (name, args) => {
    const answer = await call(name, args);
    assert.ok(!answer.isError, answer.text);
    return answer;
  };

  /** A subtest that fails leaves no desktop for the next one. */
  t.afterEach(async () => {
    await desktops.close(OWNER);
  });

  await t.test("a sheet gets a chart and is saved beside the original", async () => {
    await done("desktop_open", { path: "expenses.ods" });
    await done("desktop_look");
    await done("desktop_look", { find: "chart" });
    const wizard = await done("desktop_act", { action: "press", name: "Chart", role: "button" });
    assert.match(wizard.text, /window changed/);
    assert.ok(wizard.image);
    const finished = await done("desktop_act", { action: "press", name: "Finish" });
    assert.match(finished.text, /^Done/);
    await done("desktop_look");
    const saved = await done("desktop_save");
    assert.match(saved.text, /^Saved as 2-expenses\.ods/);
    const kept = await file("2-expenses.ods");
    assert.match(unzip(kept.buffer, "Object 1/content.xml"), /<chart:chart /);
    assert.equal((await file("expenses.ods")).buffer.equals(EXPENSES), true, "the original is as it was");
    await done("desktop_close");
  });

  await t.test("a window that opens between a look and an action stops the action", async () => {
    await done("desktop_open", { path: "expenses.ods" });
    await done("desktop_look", { find: "Bold" });
    // What a person at the screen, or the app by itself, does behind the voice's back: Find and Replace opens.
    const shot = JSON.parse((await desktops.call(OWNER, { path: "/screenshot/?format=jpeg" })).body).data.state.header.state_id;
    const keyed = await desktops.call(OWNER, { method: "POST", path: "/actions", type: "application/json", body: JSON.stringify({ state_id: shot, actions: [{ action: "hotkey", keys: ["ctrl", "h"], target: { focused: true } }] }) });
    assert.equal(keyed.status, 200);
    await new Promise((resolve) => setTimeout(resolve, 2000));
    const acted = await done("desktop_act", { action: "press", name: "Bold", role: "button" });
    assert.match(acted.text, /^Not done: the window changed/);
    assert.match(acted.text, /Find and Replace|Find & Replace/);
    assert.ok(acted.image);
    assert.equal(records.filter((event) => event.tool === "desktop_act").at(-1).result, "changed");
    // The dialog is answered by name, and the sheet was not touched: nothing to save.
    await done("desktop_act", { action: "press", name: "Close" });
    const saved = await call("desktop_save");
    // Whatever the app wrote, nothing in it is bold: the press that was not done never reached it.
    const kept = /^(?:Saved as|Updated) (\S+)/.exec(saved.text)?.[1];
    if (kept) assert.doesNotMatch(unzip((await file(kept)).buffer, "content.xml"), /fo:font-weight="bold"/);
    await done("desktop_close");
  });

  await t.test("the import dialog of a CSV, which comes before the main window, is read, answered by name, and the file saved as CSV", async () => {
    const opened = await done("desktop_open", { path: "expenses.csv" });
    assert.match(opened.text, /asks something first/);
    assert.match(opened.text, /Window: "Text Import - \[expenses\.csv\]"/);
    assert.match(opened.text, /checkbox "Comma"/);
    assert.ok(opened.image);
    const imported = await done("desktop_act", { action: "press", name: "OK" });
    assert.match(imported.text, /window changed/);
    assert.match(imported.text, /Window: "expenses\.csv/);
    await done("desktop_look", { find: "Bold" });
    await done("desktop_act", { action: "type", text: "Total\n" });
    const asking = await done("desktop_save");
    assert.match(asking.text, /asks something before it saves/);
    await done("desktop_act", { action: "press", name: "Use Text CSV Format" });
    const saved = await done("desktop_save");
    assert.match(saved.text, /^Saved as 2-expenses\.csv/);
    assert.match((await file("2-expenses.csv")).buffer.toString(), /^Total,Amount\n/);
    await done("desktop_close");
  });
});
