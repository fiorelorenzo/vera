// The desktops switch in Settings: turning it on says their image is downloaded, the page is told why none opens and what is open or kept, and turning it off restarts the workspace and removes nothing else.
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { parse, stringify } from "yaml";
import { noteDesktopProblem } from "../../install/desktop-image.mjs";
import { desktopStatus } from "./desktop-status.mjs";
import { ADMIN, fakeExecutor, makeSettings } from "./test-support.mjs";

const withWorkspace = (desktop) => (text) => {
  const tenant = parse(text);
  tenant.features.workspace = true;
  tenant.features.desktop = desktop;
  tenant.credentials.WORKSPACE_API_KEY = "workspace.token";
  tenant.servers.push({ name: "workspace", chatMenu: false, timeout: 60000, identity: "homebase", transport: { kind: "streamable-http", url: "http://127.0.0.1:8330/mcp" }, auth: { kind: "header", header: "Authorization", ref: "WORKSPACE_API_KEY", scheme: "Bearer" }, healthcheck: { tool: "workspace_list", args: {} } });
  tenant.voices[0].servers.push("workspace");
  return stringify(tenant);
};
const desktops = (value) => ({ ops: [{ op: "set", path: ["features", "desktop"], value }] });

test("turning desktops on marks the job that downloads their image, on the retry too", async (t) => {
  const executor = fakeExecutor({ fail: { "apply:render": "boom" } });
  const s = await makeSettings({ executor, tenantText: withWorkspace(false) });
  t.after(s.cleanup);
  const on = await s.settings.change(ADMIN, desktops(true));
  assert.equal(on.job.desktopOn, true);
  await s.jobs.idle();
  const again = await s.settings.retry(ADMIN, on.job.id);
  assert.equal(again.job.desktopOn, true);
  await s.jobs.idle();
});

test("what the page is told of desktops: why none opens, how many are open and the drafts still kept", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "desktop-status-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const now = Date.parse("2026-01-02T12:00:00Z");
  const draft = (person, savedAt) => {
    mkdirSync(join(dir, "drafts", person, "acme", "chat"), { recursive: true });
    writeFileSync(join(dir, "drafts", person, "acme", "chat", "draft.json"), JSON.stringify({ savedAt }));
  };
  const status = () => desktopStatus({ outDir: dir, workspaceDir: dir, tenantId: "acme", now });
  assert.deepEqual(status(), { problem: null, open: 0, drafts: 0 });
  draft("u-a", "2026-01-02T11:00:00Z");
  draft("u-b", "2026-01-01T11:00:00Z");
  mkdirSync(join(dir, "desktops", "u-a", "chat", "1".repeat(32)), { recursive: true });
  noteDesktopProblem(dir, { reason: "room", why: "full" });
  assert.deepEqual(status(), { problem: "room", open: 1, drafts: 1 });
});

test("turning desktops off is accepted, renders and restarts the workspace, and downloads nothing", async (t) => {
  const s = await makeSettings({ tenantText: withWorkspace(true) });
  t.after(s.cleanup);
  const off = await s.settings.change(ADMIN, desktops(false));
  assert.equal(off.unchanged, false);
  assert.equal(off.restart, "render");
  assert.equal(off.job.desktopOn, undefined);
  await s.jobs.idle();
  assert.equal(s.jobs.get(off.job.id).status, "done");
  assert.equal((await s.settings.state(ADMIN)).config.features.desktop, false);
});
