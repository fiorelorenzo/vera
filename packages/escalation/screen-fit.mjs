// LOR-756: the remote window follows the head's full-screen layer.
//
// A scaled-up picture gains no detail, so while the person holds control in full screen the profile's X desktop (an
// Xtigervnc, one per profile) is given the size of the viewport and its Chrome window is maximised to fill it; leaving full
// screen, or the handoff ending by any path, puts both back. Two things are changed and both are put back from a record
// written BEFORE the first change:
//   - the desktop: a custom RandR mode of the asked size on the profile's output (`xrandr`), never `--fb` (it leaves the
//     output disconnected);
//   - the Chrome window: `Browser.setWindowBounds` over the profile's debugging port, `maximized`, so it follows the desktop.
// The record (`<dir>/<profile>.json`: handoff, display, original mode and window bounds, the modes made) lives on disk so a
// restart of this service in the middle cannot leave a profile at a phone's size: `restoreStale` runs at start and on every
// sweep of `screen-route.mjs`, and restores whatever no open handoff holds.
//
// Reached only through `screen-route.mjs` (the caller's own open handoff, the shared head key, the signed identity): nothing
// here is a route the model can call, and no address of the desktop or the debugging port leaves this module.
import { execFile } from "node:child_process";
import { mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { promisify } from "node:util";
import { openCdp as defaultOpenCdp } from "../browser-guard/cdp-session.mjs";

const run = promisify(execFile);
const PROFILE = /^[a-z0-9][a-z0-9-]{0,31}$/;
/** Chrome will not draw a window narrower than about 500 px: the client keeps a floor of its own, this only refuses nonsense. */
export const MIN_WIDTH = 640;
export const MIN_HEIGHT = 400;
export const MAX_WIDTH = 4096;
export const MAX_HEIGHT = 4096;

/** `Screen`'s current output and mode out of `xrandr`'s listing: `{ output, mode, width, height }` or null. */
export function parseXrandr(text) {
  const lines = String(text).split("\n");
  const head = lines.findIndex((l) => /^\S+ connected /.test(l));
  if (head < 0) return null;
  const output = lines[head].split(" ")[0];
  const geometry = /connected (?:primary )?(\d+)x(\d+)\+/.exec(lines[head]);
  if (!geometry) return null;
  let mode = null;
  for (const l of lines.slice(head + 1)) {
    if (!/^\s/.test(l)) break;
    const m = /^\s+(\S+)\s+[\d.]+(\*)/.exec(l);
    if (m) {
      mode = m[1];
      break;
    }
  }
  return { output, mode: mode ?? `${geometry[1]}x${geometry[2]}`, width: Number(geometry[1]), height: Number(geometry[2]) };
}

/**
 * @param {object} deps
 * @param {string} deps.dir - where the records live (created on first write)
 * @param {(profile: string) => Promise<number|null>} deps.cdpPortOf - the profile's debugging port, from the host's own list
 * @param {(cdpPort: number) => string} [deps.displayOf] - the X display of a debugging port (the host's slot rule)
 * @param {(display: string, args: string[]) => Promise<string>} [deps.xrandr]
 * @param {typeof defaultOpenCdp} [deps.openCdp]
 * @param {(url: string) => Promise<object>} [deps.versionOf] - `/json/version` of a loopback port
 * @param {(profile: string) => Promise<null | { xrandr: (args: string[]) => Promise<string>, openCdp: () => Promise<{ send: (method: string, params?: object) => Promise<any>, close: () => void }> }>} [deps.driverOf] -
 *   a profile whose display and window are reached some other way than this host's own (a container browser: `harness-container`'s
 *   `screenDriver`, through the browser's front). Null for a profile that is not one, which then takes the host's way above.
 */
export function createScreenFit({
  dir,
  cdpPortOf,
  displayOf = (port) => `:9${port % 10}`,
  xrandr = async (display, args) => (await run("xrandr", ["-d", display, ...args], { timeout: 5000, env: { ...process.env, DISPLAY: display } })).stdout,
  openCdp = defaultOpenCdp,
  versionOf = async (url) => (await fetch(url, { signal: AbortSignal.timeout(2000) })).json(),
  driverOf = async () => null,
  log = () => {},
}) {
  const chain = new Map(); // profile -> tail of its queue: one change at a time per profile
  const fileOf = (profile) => join(dir, `${profile}.json`);
  const read = (profile) => {
    try {
      return JSON.parse(readFileSync(fileOf(profile), "utf8"));
    } catch {
      return null;
    }
  };
  const write = (record) => {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    const tmp = `${fileOf(record.profile)}.${process.pid}.tmp`;
    writeFileSync(tmp, JSON.stringify(record), { mode: 0o600 });
    renameSync(tmp, fileOf(record.profile));
  };
  const queued = (profile, job) => {
    const tail = (chain.get(profile) ?? Promise.resolve()).then(job, job);
    chain.set(profile, tail.catch(() => {}));
    return tail;
  };

  /** How a profile's display and window are reached: the host's own way (a debugging port and an X display), or a driver's. */
  async function targetFor(profile, record = null) {
    const driver = await driverOf(profile);
    if (driver) return { remote: true, run: (args) => driver.xrandr(args), openCdp: () => driver.openCdp() };
    const cdpPort = record?.cdpPort ?? (await cdpPortOf(profile));
    if (!Number.isInteger(cdpPort)) return null;
    const display = record?.display ?? displayOf(cdpPort);
    return {
      remote: false,
      cdpPort,
      display,
      run: (args) => xrandr(display, args),
      openCdp: async () => openCdp((await versionOf(`http://127.0.0.1:${cdpPort}/json/version`)).webSocketDebuggerUrl),
    };
  }

  /** The browser-level CDP session of a target, and the window of its first page. */
  async function windowOf(target) {
    const cdp = await target.openCdp();
    try {
      const { targetInfos } = await cdp.send("Target.getTargets");
      const page = targetInfos.find((t) => t.type === "page");
      if (!page) throw new Error("the profile has no open page");
      const { windowId, bounds } = await cdp.send("Browser.getWindowForTarget", { targetId: page.targetId });
      return { cdp, windowId, bounds };
    } catch (e) {
      cdp.close();
      throw e;
    }
  }

  async function setWindow(target, bounds) {
    const { cdp, windowId } = await windowOf(target);
    try {
      // A window that is maximised or minimised takes a state change only: a state and bounds together are refused.
      if (bounds.windowState && bounds.windowState !== "normal") {
        await cdp.send("Browser.setWindowBounds", { windowId, bounds: { windowState: bounds.windowState } });
      } else {
        await cdp.send("Browser.setWindowBounds", { windowId, bounds: { windowState: "normal" } });
        await cdp.send("Browser.setWindowBounds", { windowId, bounds: { left: bounds.left, top: bounds.top, width: bounds.width, height: bounds.height } });
      }
    } finally {
      cdp.close();
    }
  }

  const modeName = (w, h) => `fit-${w}x${h}`;
  async function dropMode(target, output, name) {
    await target.run(["--delmode", output, name]).catch(() => {});
    await target.run(["--rmmode", name]).catch(() => {});
  }

  async function doFit(profile, handoffId, width, height) {
    let record = read(profile);
    if (record && record.handoffId !== handoffId) {
      await doRestore(profile);
      record = null;
    }
    const target = await targetFor(profile, record);
    if (!target) return { ok: false, code: "no-profile", reason: "the profile has no debugging port" };
    if (!record) {
      const seen = parseXrandr(await target.run([]));
      if (!seen) return { ok: false, code: "no-display", reason: "the desktop could not be read" };
      const { cdp, bounds } = await windowOf(target);
      cdp.close();
      // Written before anything changes: whatever happens next, the way back is on disk.
      record = { profile, handoffId, ...(target.remote ? { remote: true } : { cdpPort: target.cdpPort, display: target.display }), output: seen.output, desktop: { mode: seen.mode, width: seen.width, height: seen.height }, window: bounds, modes: [], at: Date.now() };
      write(record);
    }
    const name = modeName(width, height);
    if (record.current !== name) {
      // A mode that exists already (the same size asked twice) answers BadName: it is used as it is.
      await target.run(["--newmode", name, "60", String(width), String(width), String(width), String(width), String(height), String(height), String(height), String(height)]).catch(() => {});
      if (!record.modes.includes(name)) record.modes.push(name);
      write(record);
      await target.run(["--addmode", record.output, name]).catch(() => {});
      await target.run(["--output", record.output, "--mode", name]);
      const before = record.current;
      record.current = name;
      write(record);
      if (before && before !== name) {
        await dropMode(target, record.output, before);
        record.modes = record.modes.filter((m) => m !== before);
        write(record);
      }
    }
    await setWindow(target, { windowState: "maximized" });
    return { ok: true, width, height };
  }

  async function doRestore(profile) {
    const record = read(profile);
    if (!record) return { restored: false };
    const failures = [];
    const target = await targetFor(record.profile, record).catch(() => null);
    if (!target) {
      // The profile left the list (a browser that was removed): nothing is left to put back.
      rmSync(fileOf(profile), { force: true });
      return { restored: true };
    }
    try {
      await setWindow(target, record.window);
    } catch (e) {
      failures.push(`window: ${e.message}`);
    }
    let gone = false;
    try {
      await target.run(["--output", record.output, "--mode", record.desktop.mode]);
      for (const name of record.modes) await dropMode(target, record.output, name);
    } catch (e) {
      // A profile that was stopped has no display to put back.
      if (/open display|unable to open/i.test(String(e.stderr ?? e.message))) gone = true;
      else failures.push(`desktop: ${e.message}`);
    }
    if (failures.length === 0 || gone) {
      rmSync(fileOf(profile), { force: true });
      log(`screen-fit: ${profile} restored${gone ? " (its display is gone)" : ""}`);
      return { restored: true };
    }
    log(`screen-fit: ${profile} not fully restored, will retry: ${failures.join("; ")}`);
    return { restored: false, reason: failures.join("; ") };
  }

  return {
    /** Sizes the desktop of `profile` and fills it with its window. */
    fit(profile, handoffId, { width, height }) {
      if (!PROFILE.test(String(profile))) return Promise.resolve({ ok: false, code: "invalid", reason: "malformed profile" });
      const w = Math.round(Number(width));
      const h = Math.round(Number(height));
      if (!(w >= MIN_WIDTH && w <= MAX_WIDTH && h >= MIN_HEIGHT && h <= MAX_HEIGHT)) return Promise.resolve({ ok: false, code: "invalid", reason: "size out of range" });
      return queued(profile, () => doFit(profile, handoffId, w, h)).catch((e) => {
        log(`screen-fit: fitting ${profile} failed: ${e.message}`);
        return { ok: false, code: "failed", reason: "the window could not be resized" };
      });
    },
    /** Puts the desktop and the window of `profile` back; a no-op when nothing was changed. */
    restore(profile) {
      return queued(profile, () => doRestore(profile)).catch((e) => {
        log(`screen-fit: restoring ${profile} failed: ${e.message}`);
        return { restored: false, reason: e.message };
      });
    },
    /** Every profile with a record: `[{ profile, handoffId }]`. */
    active() {
      try {
        return readdirSync(dir)
          .filter((f) => f.endsWith(".json"))
          .map((f) => read(f.slice(0, -5)))
          .filter(Boolean)
          .map((r) => ({ profile: r.profile, handoffId: r.handoffId }));
      } catch {
        return [];
      }
    },
    /** Restores every profile whose record belongs to a handoff that is no longer open. */
    async restoreStale(isOpen) {
      for (const { profile, handoffId } of this.active()) if (!isOpen(handoffId)) await this.restore(profile);
    },
  };
}
