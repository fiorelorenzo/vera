// The desktops switch in Settings: turning it on says their image is downloaded and why that failed, and turning it off restarts the workspace and removes nothing else.
import assert from "node:assert/strict";
import { test } from "node:test";
import { parse, stringify } from "yaml";
import { DESKTOP_IMAGE_NO_ROOM } from "../../install/desktop-image.mjs";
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

test("turning desktops on marks the job that downloads their image, and names a download that failed, on the retry too", async (t) => {
  const executor = fakeExecutor({ fail: { "apply:render": `${DESKTOP_IMAGE_NO_ROOM} (no space left on device). Nothing was restarted` } });
  const s = await makeSettings({ executor, tenantText: withWorkspace(false) });
  t.after(s.cleanup);
  const on = await s.settings.change(ADMIN, desktops(true));
  assert.equal(on.job.desktopOn, true);
  await s.jobs.idle();
  const failed = await s.settings.job(ADMIN, on.job.id);
  assert.deepEqual([failed.status, failed.reason], ["failed", "desktop-image-room"]);
  const again = await s.settings.retry(ADMIN, on.job.id);
  assert.equal(again.job.desktopOn, true);
  await s.jobs.idle();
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
