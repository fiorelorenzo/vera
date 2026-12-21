// The browser process of a profile, and the swap between its two forms.
//
// A profile runs `chrome-headless-shell` (no window, no X server: about 66 MiB idle against 243 for a headed Chrome on Xtigervnc and openbox). A person
// taking the screen over needs a display, so `toScreen` swaps to a headed Chrome on the SAME `--user-data-dir`, and `toHeadless` swaps back:
//
//   toScreen:   list the tabs -> [start Xtigervnc, then openbox]  ||  [Browser.close the shell, which flushes the cookies and ends the process]
//               -> headed Chrome on the display, opened on the front tab -> the other tabs, in the background
//   toHeadless: list the tabs -> Browser.close the headed Chrome -> [stop openbox and Xtigervnc] || [headless shell on the front tab] -> the other tabs
//
// The display is started while the shell is still closing, and the front tab is the one Chrome is started on, so the page the agent was on is what
// the person sees first; the others follow (they are opened after `toScreen` has answered, and the next swap waits for them). What is lost is what a
// profile directory does not hold: each tab's history and scroll position. Cookies, local storage and the rest are the profile's and survive.
//
// Calls are serialised. A swap that fails is recovered to the headless form, and a failure there ends the process (`onFatal`): a container with no
// browser is worse than a stopped one. Every swap logs how long it took, so the time a person waits for the screen is measured.
import { spawn } from "node:child_process";
import { existsSync, rmSync } from "node:fs";
import { connect } from "node:net";
import { createCdp } from "./cdp.mjs";
import { proxyFlags } from "./proxy-flags.mjs";

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const HTTP_PAGE = /^https?:\/\/\S+$/;

/**
 * The page addresses of a `/json/list`, the front tab first. Pages Chrome itself made (devtools, extensions) are not the person's.
 * `activity` maps a target id to when it was last created or changed address: a headless shell has no notion of an active tab (`Page.bringToFront` changes nothing
 * it reports, and `/json/list` is newest-created first whatever was used since, measured on Chrome 158), so the tab the agent is working on is the one that moved last.
 * Ties keep the list's order.
 */
export function tabsOf(list, activity = new Map()) {
  return list
    .filter((t) => t.type === "page" && typeof t.url === "string" && t.url && !/^(devtools|chrome-extension):/.test(t.url))
    .map((t, i) => ({ t, i }))
    .sort((a, b) => (activity.get(b.t.id) ?? 0) - (activity.get(a.t.id) ?? 0) || a.i - b.i)
    .map(({ t }) => t.url);
}

/**
 * @param {object} opts
 * @param {string} opts.profileDir        `--user-data-dir`
 * @param {number} opts.cdpPort
 * @param {string} opts.display           e.g. `:1`
 * @param {number} opts.vncPort
 * @param {string} opts.geometry          e.g. `1280x800`
 * @param {string} opts.headlessCommand   the headless shell
 * @param {boolean} [opts.alwaysHeaded]   a profile that stays headed (`BROWSER_HEADED=1`): the display and the headed Chrome come up with the container and no swap ever takes them away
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
export function createRuntime({ profileDir, cdpPort, display, vncPort, geometry, headlessCommand, headlessFlags = [], headedCommand, alwaysHeaded = false, xvncCommand = "Xtigervnc", wmCommand = "openbox", wmConfig, proxyServer, beforeSwap = () => {}, onFatal, log = () => {} }) {
  const cdp = createCdp(`http://127.0.0.1:${cdpPort}`);
  const sockets = `/tmp/.X11-unix/X${display.slice(1)}`;
  let mode = "stopped"; // "headless" | "headed" | "stopped"
  let chrome = null;
  let x = null;
  let wm = null;
  let switching = false;
  let stopping = false;
  let chain = Promise.resolve();
  let reopening = Promise.resolve();
  const activity = new Map(); // target id -> when it last moved (tabsOf)
  const seen = new Map(); // target id -> its address as last seen
  let watcher = null;
  let quiet = false; // the watcher ignores what `reopen` itself does

  // A volume outlives its container, and a recreated container has a new hostname. Chrome keeps a lock that names the hostname and pid that own the profile, and refuses a
  // profile whose lock names another host. This container is the only thing that mounts the volume, and a lock left by a Chrome that was just closed or killed is stale by construction.
  const clearLocks = () => {
    for (const lock of ["SingletonLock", "SingletonCookie", "SingletonSocket"]) rmSync(`${profileDir}/${lock}`, { force: true });
  };

  function chromeArgs(headed, front) {
    return [
      ...(headed ? [] : headlessFlags),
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
      front,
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

  async function startChrome(headed, front) {
    clearLocks();
    // A headed Chrome closed with Browser.close leaves its session in `Default/Sessions` and restores it on the next headed start, on top of the tabs this runtime reopens (the
    // tabs doubled at every handoff); its exit is a normal one, so no crash flag stops it. The tabs are carried by the runtime, not by Chrome's session, so the session goes.
    if (headed) rmSync(`${profileDir}/Default/Sessions`, { recursive: true, force: true });
    const proc = spawn(headed ? headedCommand : headlessCommand, chromeArgs(headed, front), { stdio: ["ignore", "inherit", "inherit"], env: headed ? { ...process.env, DISPLAY: display } : process.env });
    chrome = proc;
    proc.on("exit", (code, signal) => {
      log(`${headed ? "chrome" : "headless shell"} exited code=${code} signal=${signal}`);
      // An exit nobody asked for (a crash, the OOM killer) ends the container; the swap and the stop expect their own.
      if (chrome === proc && !switching && !stopping) onFatal(code ?? 1);
    });
    await waitForCdp(proc);
    await watch();
  }

  /** One browser-level socket that notes when each page is created or changes address (and nothing else). It ends with the browser. */
  async function watch() {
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
        const info = msg.params?.targetInfo;
        if (info?.type !== "page" || (msg.method !== "Target.targetCreated" && msg.method !== "Target.targetInfoChanged")) return;
        // Chrome also sends targetInfoChanged when a client attaches to or detaches from a tab (the MCP child does at every swap and every reconnect), when a page's title settles
        // after its load and when a background tab retitles itself: only a new address is the agent's doing (a page's own title follows its address), so that is all that moves a tab.
        const known = seen.has(info.targetId);
        if (seen.get(info.targetId) === info.url) return;
        seen.set(info.targetId, info.url);
        if (!quiet && (msg.method === "Target.targetCreated" || known)) activity.set(info.targetId, Date.now());
      };
      ws.onerror = () => {};
      await new Promise((resolve, reject) => {
        ws.onopen = resolve;
        ws.addEventListener("error", () => reject(new Error("no watcher socket")), { once: true });
      });
      ws.send(JSON.stringify({ id: 1, method: "Target.setDiscoverTargets", params: { discover: true } }));
    } catch (err) {
      log(`runtime: no tab activity watcher (${err.message}); the front tab will be the newest`);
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
   * The session cookies (no expiry) of the browser: Chrome keeps them in memory and drops them with the process, so a swap would sign out every site that keeps its login in one.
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

  /**
   * Starts the browser on `front`. With session cookies to put back they go in before the page is asked for, so it opens signed in: the browser starts on a blank page, takes them,
   * and the front tab is opened after (the blank one closed).
   */
  async function startBrowser(headed, front, cookies) {
    const t0 = Date.now();
    if (!cookies.length) {
      await startChrome(headed, front);
      return { answeredMs: Date.now() - t0 };
    }
    await startChrome(headed, "about:blank");
    const answeredMs = Date.now() - t0;
    const { error } = await cdp.call("Storage.setCookies", { cookies });
    if (error) log(`runtime: could not put the session cookies back: ${error.message}`);
    if (front === "about:blank") return { answeredMs };
    const blank = (await cdp.get("/json/list")).find((t) => t.type === "page" && t.url === "about:blank");
    await cdp.call("Target.createTarget", { url: front });
    if (blank) await cdp.call("Target.closeTarget", { targetId: blank.id }).catch(() => {});
    return { answeredMs };
  }

  async function tabs() {
    try {
      return tabsOf(await cdp.get("/json/list"), activity);
    } catch {
      return []; // a browser that cannot be asked holds no tabs worth carrying over
    }
  }

  /**
   * The other tabs, opened behind the front one, one at a time so they keep their order. They are created after the front tab, so they would look newer than it:
   * once they exist, the activity of each tab is set back to the order it had (`urls[0]` the front), and the watcher is deaf while they open.
   */
  function reopen(urls, front) {
    quiet = true;
    reopening = (async () => {
      for (const url of urls) {
        try {
          await cdp.call("Target.createTarget", { url, background: true });
        } catch (err) {
          log(`runtime: could not reopen a tab: ${err.message}`);
        }
      }
      try {
        const list = (await cdp.get("/json/list")).filter((t) => t.type === "page");
        const now = Date.now();
        const placed = new Set();
        [front, ...urls].forEach((url, i) => {
          const target = list.find((t) => t.url === url && !placed.has(t.id));
          if (!target) return;
          placed.add(target.id);
          activity.set(target.id, now - i);
        });
      } catch {
        /* the order stays as it fell */
      } finally {
        quiet = false;
      }
    })();
  }

  const serial = (work) => {
    const run = chain.then(work, work);
    chain = run.catch(() => {});
    return run;
  };

  /** Runs `work` as a swap: the MCP child is reset, and a failure is recovered to headless. */
  async function swap(name, work) {
    await reopening;
    switching = true;
    const t0 = Date.now();
    const captured = { tabs: [], cookies: [] }; // what the browser held when the swap began, for the way back if it fails
    beforeSwap();
    try {
      const detail = await work(t0, captured);
      log(`runtime: ${name} took ${Date.now() - t0} ms (${detail})`);
    } catch (err) {
      log(`runtime: ${name} failed after ${Date.now() - t0} ms: ${err.message}; going back to headless`);
      try {
        await closeChrome().catch(() => {});
        chrome?.kill("SIGKILL");
        await stopDisplay();
        await startBrowser(false, captured.tabs[0] ?? "about:blank", captured.cookies);
        mode = "headless";
        reopen(captured.tabs.slice(1), captured.tabs[0] ?? "about:blank");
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

  return {
    mode: () => mode,
    switching: () => switching,

    /**
     * A `/json/list` with the front tab first, for the live reader. A headless shell shows every tab as visible and focused, so the reader (the visible tab that has focus, else the first
     * visible one) would take the first of the list, which is the newest-created; here it is the tab that moved last. A headed Chrome has real focus and the list is left as it is.
     */
    orderTabs: (list) => {
      if (mode !== "headless" || !Array.isArray(list)) return list;
      return list.map((t, i) => ({ t, i })).sort((a, b) => (activity.get(b.t.id) ?? 0) - (activity.get(a.t.id) ?? 0) || a.i - b.i).map(({ t }) => t);
    },

    /** The first start: headless, on `front` (a profile's browser opens on a blank page); a profile that stays headed starts its display and a headed Chrome instead. */
    start: (front = "about:blank") => serial(async () => {
      if (alwaysHeaded) {
        await startDisplay();
        await startChrome(true, front);
        mode = "headed";
        return;
      }
      await startChrome(false, front);
      mode = "headless";
    }),

    /**
     * Gives the profile a screen. `url` (an http(s) page) is put in front; otherwise the page the agent was on.
     * @returns {Promise<{ navigated?: boolean }>}
     */
    toScreen: ({ url } = {}) => serial(async () => {
      if (stopping) throw new Error("the browser is stopping");
      const wanted = typeof url === "string" && HTTP_PAGE.test(url) ? url : null;
      if (mode === "headed") {
        if (!wanted) return {};
        return { navigated: await cdp.call("Target.createTarget", { url: wanted }).then((r) => !r.error, () => false) };
      }
      let navigated;
      await swap("screen", async (t0, captured) => {
        const [open, cookies] = await Promise.all([tabs(), sessionCookies()]);
        Object.assign(captured, { tabs: open, cookies });
        const front = wanted ?? open[0] ?? "about:blank";
        const rest = open.filter((u) => u !== front);
        // The display comes up while the shell is still closing: both take about a second, and the screen waits for the slower one, not for their sum.
        const displayUp = startDisplay().then(() => Date.now() - t0);
        const closed = closeChrome().then(() => Date.now() - t0);
        const [displayMs, closedMs] = await Promise.all([displayUp, closed]);
        const t1 = Date.now();
        const { answeredMs } = await startBrowser(true, front, cookies);
        mode = "headed";
        if (wanted) navigated = true;
        reopen(rest, front);
        return `display ${displayMs} ms and shell closed ${closedMs} ms in parallel, front tab live ${Date.now() - t1} ms later (browser answered after ${answeredMs} ms), ${rest.length} other tab(s) follow`;
      });
      return navigated === undefined ? {} : { navigated };
    }),

    /** Takes the screen away: the headless shell again, on the page the person was on. A profile that stays headed keeps it. */
    toHeadless: () => serial(async () => {
      if (mode !== "headed" || alwaysHeaded) return;
      await swap("headless", async (t0, captured) => {
        const [open, cookies] = await Promise.all([tabs(), sessionCookies()]);
        Object.assign(captured, { tabs: open, cookies });
        await closeChrome();
        const closedMs = Date.now() - t0;
        const stopped = stopDisplay();
        const front = open[0] ?? "about:blank";
        await startBrowser(false, front, cookies);
        mode = "headless";
        reopen(open.slice(1), front);
        await stopped;
        return `headed browser closed ${closedMs} ms, ${open.length} tab(s)`;
      });
    }),

    /** The container is stopping: close the browser the way that flushes its cookies, and end the display. */
    stop: async () => {
      stopping = true;
      await chain.catch(() => {});
      await closeChrome();
      await stopDisplay();
    },
  };
}
