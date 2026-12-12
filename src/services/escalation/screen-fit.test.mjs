// LOR-756: the remote window follows the full-screen layer, and goes back. Fakes stand in for `xrandr` and the debugging port;
// the same module was also run against a throwaway Xtigervnc and Chrome (see the pull request).
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, existsSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createScreenFit, parseXrandr } from "./screen-fit.mjs";

const LISTING = (w, h, mode) => `Screen 0: minimum 32 x 32, current ${w} x ${h}, maximum 32768 x 32768\nVNC-0 connected ${w}x${h}+0+0 0mm x 0mm\n   ${mode}     59.87*+\n   1920x1200     59.88  \n`;

function rig(t, { cdpFails = false } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "screen-fit-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const world = { desktop: { w: 1600, h: 1000, mode: "1600x1000" }, window: { left: -127, top: -67, width: 1599, height: 999, windowState: "normal" }, x: [], cdp: [] };
  const xrandr = async (display, args) => {
    world.x.push([display, ...args]);
    if (args.length === 0) return LISTING(world.desktop.w, world.desktop.h, world.desktop.mode);
    if (args[0] === "--output") {
      const mode = args[3];
      const m = /^fit-(\d+)x(\d+)$/.exec(mode) ?? /^(\d+)x(\d+)$/.exec(mode);
      world.desktop = { w: Number(m[1]), h: Number(m[2]), mode };
    }
    return "";
  };
  const openCdp = async () => ({
    send: async (method, params) => {
      world.cdp.push([method, params]);
      if (cdpFails) throw new Error("no browser");
      if (method === "Target.getTargets") return { targetInfos: [{ type: "page", targetId: "T" }] };
      if (method === "Browser.getWindowForTarget") return { windowId: 7, bounds: { ...world.window } };
      if (method === "Browser.setWindowBounds") world.window = { ...world.window, ...params.bounds };
      return {};
    },
    close() {},
  });
  const fit = createScreenFit({ dir, cdpPortOf: async (p) => (p === "personal" ? 9331 : null), displayOf: () => ":91", xrandr, openCdp, versionOf: async () => ({ webSocketDebuggerUrl: "ws://x" }) });
  return { fit, world, dir };
}

test("parseXrandr reads the output, its geometry and its current mode", () => {
  assert.deepEqual(parseXrandr(LISTING(1600, 1000, "1600x1000")), { output: "VNC-0", mode: "1600x1000", width: 1600, height: 1000 });
  assert.equal(parseXrandr("Can't open display"), null);
});

test("fit records the original first, sizes the desktop, maximises the window, and restore puts both back", async (t) => {
  const { fit, world, dir } = rig(t);
  const out = await fit.fit("personal", "h1", { width: 1440, height: 800 });
  assert.deepEqual(out, { ok: true, width: 1440, height: 800 });
  const record = JSON.parse(readFileSync(join(dir, "personal.json"), "utf8"));
  assert.deepEqual(record.desktop, { mode: "1600x1000", width: 1600, height: 1000 });
  assert.equal(record.window.left, -127);
  assert.equal(record.handoffId, "h1");
  assert.deepEqual([world.desktop.w, world.desktop.h], [1440, 800]);
  assert.equal(world.window.windowState, "maximized");

  assert.deepEqual(await fit.restore("personal"), { restored: true });
  assert.deepEqual([world.desktop.w, world.desktop.h], [1600, 1000]);
  assert.deepEqual(world.window, { left: -127, top: -67, width: 1599, height: 999, windowState: "normal" });
  assert.equal(existsSync(join(dir, "personal.json")), false);
  assert.ok(world.x.some((c) => c.includes("--rmmode")), "the custom mode is removed");
  assert.deepEqual(await fit.restore("personal"), { restored: false }, "nothing to put back is a no-op");
});

test("a second size keeps the first original and drops the first mode; the record is never overwritten", async (t) => {
  const { fit, world, dir } = rig(t);
  await fit.fit("personal", "h1", { width: 1440, height: 800 });
  await fit.fit("personal", "h1", { width: 1200, height: 700 });
  const record = JSON.parse(readFileSync(join(dir, "personal.json"), "utf8"));
  assert.equal(record.desktop.width, 1600, "the original is the first desktop, not the first fit");
  assert.deepEqual(record.modes, ["fit-1200x700"]);
  assert.ok(world.x.some((c) => c.includes("--rmmode") && c.includes("fit-1440x800")));
  await fit.restore("personal");
  assert.deepEqual([world.desktop.w, world.desktop.h], [1600, 1000]);
});

test("sizes out of range, malformed profiles and unknown profiles change nothing", async (t) => {
  const { fit, world } = rig(t);
  assert.equal((await fit.fit("personal", "h1", { width: 100, height: 800 })).code, "invalid");
  assert.equal((await fit.fit("personal", "h1", { width: 1440, height: 99999 })).code, "invalid");
  assert.equal((await fit.fit("../x", "h1", { width: 1440, height: 800 })).code, "invalid");
  assert.equal((await fit.fit("nobody", "h1", { width: 1440, height: 800 })).code, "no-profile");
  assert.deepEqual(world.x, []);
});

test("a record of an earlier handoff is put back before a new handoff is fitted", async (t) => {
  const { fit, world } = rig(t);
  await fit.fit("personal", "old", { width: 1440, height: 800 });
  await fit.fit("personal", "new", { width: 1300, height: 700 });
  assert.deepEqual(fit.active(), [{ profile: "personal", handoffId: "new" }]);
  assert.equal(world.x.filter((c) => c.includes("--rmmode")).length, 1, "the first handoff's mode was removed when it was put back");
  await fit.restore("personal");
  assert.deepEqual([world.desktop.w, world.desktop.h], [1600, 1000]);
});

test("restoreStale, as a restart runs it, restores only what no open handoff holds", async (t) => {
  const { fit, world, dir } = rig(t);
  await fit.fit("personal", "gone", { width: 1440, height: 800 });
  // A second service instance finds the record on disk.
  const after = createScreenFit({ dir, cdpPortOf: async () => 9331, displayOf: () => ":91", xrandr: async (d, a) => { world.x.push([d, ...a]); if (a[0] === "--output") world.desktop = { w: 1600, h: 1000, mode: a[3] }; return LISTING(1600, 1000, "1600x1000"); }, openCdp: async () => ({ send: async (m, p) => { if (m === "Target.getTargets") return { targetInfos: [{ type: "page", targetId: "T" }] }; if (m === "Browser.getWindowForTarget") return { windowId: 7, bounds: world.window }; if (m === "Browser.setWindowBounds") world.window = { ...world.window, ...p.bounds }; return {}; }, close() {} }), versionOf: async () => ({ webSocketDebuggerUrl: "ws://x" }) });
  await after.restoreStale((id) => id === "held");
  assert.equal(existsSync(join(dir, "personal.json")), false);
  assert.equal(world.desktop.w, 1600);

  const second = rig(t);
  await second.fit.fit("personal", "held", { width: 1440, height: 800 });
  await second.fit.restoreStale((id) => id === "held");
  assert.equal(existsSync(join(second.dir, "personal.json")), true, "an open handoff keeps its fit");
});

test("a window that cannot be reached still gets its desktop back, and a record whose display is gone is dropped", async (t) => {
  const { fit, world, dir } = rig(t);
  await fit.fit("personal", "h1", { width: 1440, height: 800 });
  const broken = createScreenFit({ dir, cdpPortOf: async () => 9331, displayOf: () => ":91", xrandr: async (d, a) => { world.x.push([d, ...a]); if (a[0] === "--output") world.desktop = { w: 1600, h: 1000, mode: a[3] }; return ""; }, openCdp: async () => { throw new Error("gone"); }, versionOf: async () => { throw new Error("gone"); } });
  const out = await broken.restore("personal");
  assert.equal(out.restored, false, "the window could not be put back: the record stays for the next sweep");
  assert.equal(existsSync(join(dir, "personal.json")), true);
  assert.equal(world.desktop.w, 1600, "the desktop did go back");

  writeFileSync(join(dir, "personal.json"), JSON.stringify({ profile: "personal", handoffId: "h1", cdpPort: 9331, display: ":91", output: "VNC-0", desktop: { mode: "1600x1000" }, window: { windowState: "normal", left: 0, top: 0, width: 1, height: 1 }, modes: [] }));
  const noDisplay = createScreenFit({ dir, cdpPortOf: async () => 9331, xrandr: async () => { throw Object.assign(new Error("failed"), { stderr: "Can't open display :91" }); }, openCdp: async () => { throw new Error("gone"); }, versionOf: async () => { throw new Error("gone"); } });
  assert.deepEqual(await noDisplay.restore("personal"), { restored: true });
  assert.equal(existsSync(join(dir, "personal.json")), false);
});

// LOR-764: a container browser's display and window are reached through its driver, not through this host's xrandr and debugging port.
function containerRig(t) {
  const { fit: _unused, world, dir } = rig(t);
  const calls = [];
  const driver = {
    xrandr: async (args) => {
      calls.push(["xrandr", ...args]);
      if (args.length === 0) return LISTING(world.desktop.w, world.desktop.h, world.desktop.mode);
      if (args[0] === "--output") world.desktop = { w: Number(/(\d+)x/.exec(args[3])[1]), h: Number(/x(\d+)$/.exec(args[3])[1]), mode: args[3] };
      return "";
    },
    openCdp: async () => ({
      send: async (method, params) => {
        calls.push(["cdp", method]);
        if (method === "Target.getTargets") return { targetInfos: [{ type: "page", targetId: "T" }] };
        if (method === "Browser.getWindowForTarget") return { windowId: 7, bounds: { ...world.window } };
        if (method === "Browser.setWindowBounds") world.window = { ...world.window, ...params.bounds };
        return {};
      },
      close() {},
    }),
  };
  const never = async () => assert.fail("the host's own way must not be used for a container profile");
  const make = (over = {}) => createScreenFit({ dir, cdpPortOf: never, displayOf: never, xrandr: never, openCdp: never, versionOf: never, driverOf: async (p) => (p === "box" ? driver : null), ...over });
  return { fit: make(), make, world, dir, calls };
}

test("a container profile is fitted and restored through its driver, with no host port or display, and the record says so", async (t) => {
  const { fit, world, dir } = containerRig(t);
  assert.deepEqual(await fit.fit("box", "h1", { width: 1440, height: 800 }), { ok: true, width: 1440, height: 800 });
  const record = JSON.parse(readFileSync(join(dir, "box.json"), "utf8"));
  assert.equal(record.remote, true);
  assert.equal(record.cdpPort, undefined);
  assert.deepEqual([world.desktop.w, world.desktop.h], [1440, 800]);
  assert.equal(world.window.windowState, "maximized");
  assert.deepEqual(await fit.restore("box"), { restored: true });
  assert.deepEqual([world.desktop.w, world.desktop.h], [1600, 1000]);
  assert.deepEqual(world.window, { left: -127, top: -67, width: 1599, height: 999, windowState: "normal" });
  assert.equal(existsSync(join(dir, "box.json")), false);
});

test("a restart restores a container profile's fit from the record, and a browser that has stopped has nothing left to restore", async (t) => {
  const { fit, make, dir, world } = containerRig(t);
  await fit.fit("box", "gone", { width: 1440, height: 800 });
  await make().restoreStale((id) => id === "held");
  assert.equal(existsSync(join(dir, "box.json")), false);
  assert.equal(world.desktop.w, 1600);

  await fit.fit("box", "h2", { width: 1440, height: 800 });
  const stopped = make({ driverOf: async () => ({ xrandr: async () => { throw new Error("unable to open display: the browser is not running"); }, openCdp: async () => { throw new Error("unable to open display: the browser is not running"); } }) });
  assert.deepEqual(await stopped.restore("box"), { restored: true });
  assert.equal(existsSync(join(dir, "box.json")), false, "the display went with the container");
});
