// The browser process of a profile, and the change between its two forms.
//
// A profile starts as `chrome-headless-shell` (no window, no X server: about 66 MiB idle against 243 for a headed Chrome on Xtigervnc and openbox) and becomes a headed Chrome on the
// SAME `--user-data-dir` the first time something drives it (`use`), before any page is open. It stays headed for as long as a page is: a person taking the screen over and giving it
// back finds the browser the agent was using, with its dialogs, its half-filled forms, its history and its one-time pages. Only a browser nobody has driven for `restMs`, with nothing but
// a blank tab, goes back to the shell.
//
//   to headed:   [start Xtigervnc, then openbox]  ||  [Browser.close the shell, which flushes the cookies and ends the process]  -> headed Chrome on the display
//   to headless: Browser.close the headed Chrome -> [stop openbox and Xtigervnc] || [headless shell]
//
// So a change never has a page to carry. What it does carry is the session cookies, which Chrome keeps only in memory; the rest is the profile directory's.
//
// Calls are serialised. A change that fails is recovered to the headless form, and a failure there ends the process (`onFatal`): a container with no browser is worse than a stopped
// one. Every change logs how long it took.
import { spawn } from "node:child_process";
import { existsSync, rmSync } from "node:fs";
import { connect } from "node:net";
import { createCdp } from "./cdp.mjs";
import { proxyFlags } from "./proxy-flags.mjs";

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const HTTP_PAGE = /^https?:\/\/\S+$/;
const DEFAULT_REST_MS = 5 * 60_000;

/** The addresses of a tab with nothing on it. */
const BLANK = /^(about:blank|chrome:\/\/(newtab|new-tab-page)\/?)$/;

/**
 * The pages of a `/json/list`, the one the agent is working on first. Pages Chrome itself made (devtools, extensions) are not the person's.
 * `activity` maps a target id to when it was last created or changed address: Chrome does not say which tab was driven last, only which has focus, and the agent works on tabs
 * behind the front one too. Ties keep the list's order.
 */
export function tabsOf(list, activity = new Map()) {
  return list
    .filter((t) => t.type === "page" && typeof t.url === "string" && t.url && !/^(devtools|chrome-extension):/.test(t.url))
    .map((t, i) => ({ t, i }))
    .sort((a, b) => (activity.get(b.t.id) ?? 0) - (activity.get(a.t.id) ?? 0) || a.i - b.i)
    .map(({ t }) => t);
}

/** An address without its fragment, which `request_handoff` drops on the way. */
const bare = (url) => {
  const parsed = new URL(url);
  parsed.hash = "";
  return parsed.href;
};

/**
 * @param {object} opts
 * @param {string} opts.profileDir        `--user-data-dir`
 * @param {number} opts.cdpPort
 * @param {string} opts.display           e.g. `:1`
 * @param {number} opts.vncPort
 * @param {string} opts.geometry          e.g. `1280x800`
 * @param {string} opts.headlessCommand   the headless shell
 * @param {boolean} [opts.alwaysHeaded]   a profile that stays headed (`BROWSER_HEADED=1`): the display and the headed Chrome come up with the container and are never taken away
 * @param {number} [opts.restMs]          how long nothing drives a headed browser with no page open before it goes back to headless (0: never)
 * @param {string[]} [opts.headlessFlags] what the command needs to run without a window (none for chrome-headless-shell)
 * @param {string} opts.headedCommand     full Chrome
 * @param {string} [opts.xvncCommand]
 * @param {string} [opts.wmCommand]
 * @param {string} [opts.wmConfig]
 * @param {string} [opts.proxyServer]
 * @param {() => void} [opts.beforeSwap]  called when the browser is about to be replaced (the MCP child holds a connection to it)
 * @param {(code: number) => void} opts.onFatal
 * @param {(line: string) => void} [opts.log]
 */
export function createRuntime({ profileDir, cdpPort, display, vncPort, geometry, headlessCommand, headlessFlags = [], headedCommand, alwaysHeaded = false, restMs = DEFAULT_REST_MS, xvncCommand = "Xtigervnc", wmCommand = "openbox", wmConfig, proxyServer, beforeSwap = () => {}, onFatal, log = () => {} }) {
  const cdp = createCdp(`http://127.0.0.1:${cdpPort}`);
  const sockets = `/tmp/.X11-unix/X${display.slice(1)}`;
  let mode = "stopped"; // "headless" | "headed" | "stopped"
  let chrome = null;
  let x = null;
  let wm = null;
  let switching = false;
  let stopping = false;
  let chain = Promise.resolve();
  let active = 0; // calls and open screens that hold the browser as it is
  let restTimer = null;
  const activity = new Map(); // target id -> when it last moved (tabsOf)
  const seen = new Map(); // target id -> its address as last seen
  let watcher = null;

  // A volume outlives its container, and a recreated container has a new hostname. Chrome keeps a lock that names the hostname and pid that own the profile, and refuses a
  // profile whose lock names another host. This container is the only thing that mounts the volume, and a lock left by a Chrome that was just closed or killed is stale by construction.
  const clearLocks = () => {
    for (const lock of ["SingletonLock", "SingletonCookie", "SingletonSocket"]) rmSync(`${profileDir}/${lock}`, { force: true });
  };

  function chromeArgs(headed) {
    return [
      // Without it a headed Chrome ends with its last window, and the container with it (`watch` opens a blank tab in the place of the last one).
      ...(headed ? ["--keep-alive-for-test"] : headlessFlags),
      "--no-sandbox",
      // Cookies and saved passwords copied from a devbox profile were encrypted with Chrome's basic store (a fixed key, no keyring); without this flag the container's
      // Chrome looks for a desktop keyring it does not have and cannot read them, so a copied profile would arrive signed out. It also keeps a login made in the container
      // readable by the next Chrome that opens the same volume, headless or headed.
      "--password-store=basic",
      "--window-position=0,0",
      `--window-size=${geometry.replace("x", ",")}`,
      `--user-data-dir=${profileDir}`,
      "--remote-debugging-address=127.0.0.1",
      `--remote-debugging-port=${cdpPort}`,
      "--no-first-run",
      "--no-default-browser-check",
      "--disable-gpu",
      "--disable-background-networking",
      ...proxyFlags(proxyServer),
      "about:blank",
    ];
  }

  async function waitForCdp(proc) {
    for (let i = 0; i < 300; i++) {
      if (proc.exitCode !== null || proc.signalCode !== null) throw new Error("the browser exited before it answered CDP");
      try {
        await cdp.get("/json/version", 1000);
        return;
      } catch {
        /* not up yet */
      }
      await sleep(50);
    }
    throw new Error("the browser never answered CDP");
  }

  async function startChrome(headed) {
    clearLocks();
    // A headed Chrome closed with Browser.close leaves its session in `Default/Sessions` and restores it on the next headed start; its exit is a normal one, so no crash flag stops it.
    // A profile starts with no page, whatever was open when its container last stopped, so the session goes.
    if (headed) rmSync(`${profileDir}/Default/Sessions`, { recursive: true, force: true });
    const proc = spawn(headed ? headedCommand : headlessCommand, chromeArgs(headed), { stdio: ["ignore", "inherit", "inherit"], env: headed ? { ...process.env, DISPLAY: display } : process.env });
    chrome = proc;
    proc.on("exit", (code, signal) => {
      log(`${headed ? "chrome" : "headless shell"} exited code=${code} signal=${signal}`);
      // An exit nobody asked for (a crash, the OOM killer) ends the container; the swap and the stop expect their own.
      if (chrome === proc && !switching && !stopping) onFatal(code ?? 1);
    });
    await waitForCdp(proc);
    await watch(headed);
  }

  /** One browser-level socket that notes when each page is created, changes address or goes, and never leaves a headed browser without a tab. It ends with the browser. */
  async function watch(headed) {
    activity.clear();
    seen.clear();
    try {
      const { webSocketDebuggerUrl } = await cdp.get("/json/version");
      const ws = new WebSocket(webSocketDebuggerUrl);
      watcher = ws;
      ws.onmessage = (event) => {
        let msg;
        try {
          msg = JSON.parse(String(event.data));
        } catch {
          return;
        }
        if (msg.method === "Target.targetDestroyed" && seen.delete(msg.params.targetId)) {
          activity.delete(msg.params.targetId);
          if (headed && seen.size === 0) cdp.call("Target.createTarget", { url: "about:blank" }).catch((err) => log(`runtime: could not open a tab in the place of the last one: ${err.message}`));
          return;
        }
        const info = msg.params?.targetInfo;
        if (info?.type !== "page" || (msg.method !== "Target.targetCreated" && msg.method !== "Target.targetInfoChanged")) return;
        // Chrome also sends targetInfoChanged when a client attaches to or detaches from a tab (the MCP child does at every reconnect), when a page's title settles
        // after its load and when a background tab retitles itself: only a new address is the agent's doing (a page's own title follows its address), so that is all that moves a tab.
        const known = seen.has(info.targetId);
        if (seen.get(info.targetId) === info.url) return;
        seen.set(info.targetId, info.url);
        if (msg.method === "Target.targetCreated" || known) activity.set(info.targetId, Date.now());
      };
      ws.onerror = () => {};
      await new Promise((resolve, reject) => {
        ws.onopen = resolve;
        ws.addEventListener("error", () => reject(new Error("no watcher socket")), { once: true });
      });
      ws.send(JSON.stringify({ id: 1, method: "Target.setDiscoverTargets", params: { discover: true } }));
    } catch (err) {
      log(`runtime: no tab activity watcher (${err.message}); a handoff will show the newest tab`);
    }
  }

  /** Browser.close (it flushes the cookie store; SIGTERM does not, measured on Chrome 154), then the exit; SIGTERM and SIGKILL only when CDP or the exit does not come. */
  async function closeChrome() {
    const proc = chrome;
    watcher?.close();
    watcher = null;
    if (!proc || proc.exitCode !== null || proc.signalCode !== null) return;
    const gone = new Promise((r) => proc.once("exit", r));
    // Armed before the call: it can wait as long as the CDP timeout (20 s) on a browser that does not answer, and the broker's door gives up after 10.
    const term = setTimeout(() => proc.kill("SIGTERM"), 4000);
    const kill = setTimeout(() => proc.kill("SIGKILL"), 7000);
    cdp.call("Browser.close").catch(() => {}); // it answers or drops the socket as it goes; the exit below is what matters
    await gone;
    clearTimeout(term);
    clearTimeout(kill);
  }

  async function startDisplay() {
    rmSync(`/tmp/.X${display.slice(1)}-lock`, { force: true });
    rmSync(sockets, { force: true });
    // The VNC side takes no password and listens on the container's own loopback; `screen.mjs` is the only way out of it, and it is shut until a handoff opens it.
    const proc = spawn(xvncCommand, [display, "-geometry", geometry, "-depth", "24", "-rfbport", String(vncPort), "-interface", "127.0.0.1", "-localhost", "-SecurityTypes", "None", "-AlwaysShared", "-nolisten", "tcp", "-noreset"], { stdio: ["ignore", "inherit", "inherit"] });
    x = proc;
    proc.on("exit", (code, signal) => {
      log(`display exited code=${code} signal=${signal}`);
      if (x === proc && mode === "headed" && !switching && !stopping) onFatal(code ?? 1);
    });
    for (let i = 0; i < 200; i++) {
      if (proc.exitCode !== null) throw new Error("the display exited before it came up");
      const up = existsSync(sockets) && (await new Promise((resolve) => {
        const probe = connect({ host: "127.0.0.1", port: vncPort });
        probe.once("connect", () => (probe.destroy(), resolve(true)));
        probe.once("error", () => resolve(false));
      }));
      if (up) break;
      if (i === 199) throw new Error("the display never came up");
      await sleep(25);
    }
    // A window manager, so that a window can be maximised to the display (the full-screen fit asks Chrome to, over CDP). Losing it costs the fit and nothing else.
    const w = spawn(wmCommand, ["--config-file", wmConfig, "--sm-disable"], { stdio: ["ignore", "inherit", "inherit"], env: { ...process.env, DISPLAY: display } });
    wm = w;
    w.on("error", (err) => log(`window manager did not start: ${err.message}`));
    w.on("exit", (code, signal) => log(`window manager exited code=${code} signal=${signal}`));
  }

  async function stopDisplay() {
    const procs = [wm, x].filter((p) => p && p.exitCode === null && p.signalCode === null);
    wm = null;
    x = null;
    await Promise.all(procs.map((p) => new Promise((resolve) => {
      p.once("exit", resolve);
      p.kill("SIGTERM");
      setTimeout(() => p.kill("SIGKILL"), 2000).unref();
    })));
  }

  /**
   * The session cookies (no expiry) of the browser: Chrome keeps them in memory and drops them with the process, so a change of form would sign out every site that keeps its login in one.
   * Persistent cookies are in the profile directory and need nothing.
   */
  async function sessionCookies() {
    try {
      const { result, error } = await cdp.call("Storage.getCookies");
      if (error) throw new Error(error.message);
      return result.cookies.filter((c) => c.session).map(({ size, session, ...c }) => {
        delete c.expires; // -1 in what Chrome reports; a cookie with no expiry is what a session cookie is
        return c;
      });
    } catch (err) {
      log(`runtime: could not read the session cookies: ${err.message}`);
      return [];
    }
  }

  /** Starts the browser on a blank page and puts the session cookies back, before any page can ask for them. */
  async function startBrowser(headed, cookies) {
    await startChrome(headed);
    if (!cookies.length) return;
    const { error } = await cdp.call("Storage.setCookies", { cookies });
    if (error) log(`runtime: could not put the session cookies back: ${error.message}`);
  }

  const serial = (work) => {
    const run = chain.then(work, work);
    chain = run.catch(() => {});
    return run;
  };

  /** Runs `work` as a change of form: the MCP child is reset, and a failure is recovered to headless. */
  async function swap(name, work) {
    switching = true;
    const t0 = Date.now();
    beforeSwap();
    const cookies = await sessionCookies();
    try {
      const detail = await work(t0, cookies);
      log(`runtime: ${name} took ${Date.now() - t0} ms (${detail})`);
    } catch (err) {
      log(`runtime: ${name} failed after ${Date.now() - t0} ms: ${err.message}; going back to headless`);
      try {
        await closeChrome().catch(() => {});
        chrome?.kill("SIGKILL");
        await stopDisplay();
        await startBrowser(false, cookies);
        mode = "headless";
      } catch (again) {
        log(`runtime: could not recover: ${again.message}`);
        stopping = true;
        onFatal(1);
      }
      throw err;
    } finally {
      switching = false;
    }
  }

  const toHeaded = () => swap("window", async (t0, cookies) => {
    // The display comes up while the shell is still closing: the caller waits for the slower one, not for their sum.
    const displayUp = startDisplay().then(() => Date.now() - t0);
    const closed = closeChrome().then(() => Date.now() - t0);
    const [displayMs, closedMs] = await Promise.all([displayUp, closed]);
    const t1 = Date.now();
    await startBrowser(true, cookies);
    mode = "headed";
    return `display ${displayMs} ms and shell closed ${closedMs} ms in parallel, headed browser ready ${Date.now() - t1} ms later`;
  });

  const toHeadless = () => swap("headless", async (t0, cookies) => {
    await closeChrome();
    const closedMs = Date.now() - t0;
    const stopped = stopDisplay();
    await startBrowser(false, cookies);
    mode = "headless";
    await stopped;
    return `headed browser closed ${closedMs} ms`;
  });

  function armRest() {
    clearTimeout(restTimer);
    if (alwaysHeaded || !(restMs > 0) || active > 0 || mode !== "headed" || stopping) return;
    restTimer = setTimeout(() => serial(rest).catch(() => {}), restMs); // a failed change has said so in the log
    restTimer.unref();
  }

  /** Back to the shell, when nothing holds the browser and no page would be lost with it. */
  async function rest() {
    if (active > 0 || mode !== "headed" || stopping) return;
    const list = await cdp.get("/json/list").catch(() => null);
    if (active > 0) return; // whoever came in arms the timer again when it lets go
    if (!list || tabsOf(list).some((t) => !BLANK.test(t.url))) return armRest();
    await toHeadless();
  }

  return {
    mode: () => mode,
    switching: () => switching,

    /** The first start: headless, on a blank page; a profile that stays headed starts its display and a headed Chrome instead. */
    start: () => serial(async () => {
      if (alwaysHeaded) await startDisplay();
      await startChrome(alwaysHeaded);
      mode = alwaysHeaded ? "headed" : "headless";
    }),

    /**
     * Holds the browser headed, for whoever is about to drive it or look at it, until the function it answers is called. Rejects when the profile could not be given a window.
     * @returns {Promise<() => void>}
     */
    use: async () => {
      active++;
      clearTimeout(restTimer);
      let held = true;
      const release = () => {
        if (!held) return;
        held = false;
        active--;
        armRest();
      };
      try {
        await serial(async () => {
          if (stopping) throw new Error("the browser is stopping");
          if (mode !== "headed") await toHeaded();
        });
      } catch (err) {
        release();
        throw err;
      }
      return release;
    },

    /** Runs `work`, which needs a browser in either form, with no change of form under it. */
    steady: (work) => serial(work),

    /**
     * Puts the page a person is to see in front: the open tab at `url` (an http(s) page), so what is on it is kept, or a new tab when none is there; without a `url`, the tab the
     * agent worked on last. Call it while `use` holds the browser.
     * @returns {Promise<{ navigated?: boolean }>} whether the page that was asked for is in front
     */
    bringForward: async (url) => {
      const wanted = typeof url === "string" && HTTP_PAGE.test(url) && URL.canParse(url) ? url : null;
      try {
        const open = tabsOf(await cdp.get("/json/list"), activity);
        const tab = wanted ? open.find((t) => URL.canParse(t.url) && bare(t.url) === bare(wanted)) : open[0];
        const { error } = tab ? await cdp.call("Target.activateTarget", { targetId: tab.id }) : wanted ? await cdp.call("Target.createTarget", { url: wanted }) : {};
        return wanted ? { navigated: !error } : {};
      } catch (err) {
        log(`runtime: could not put the page in front: ${err.message}`);
        return wanted ? { navigated: false } : {};
      }
    },

    /** The container is stopping: close the browser the way that flushes its cookies, and end the display. */
    stop: async () => {
      stopping = true;
      clearTimeout(restTimer);
      await chain.catch(() => {});
      await closeChrome();
      await stopDisplay();
    },
  };
}
