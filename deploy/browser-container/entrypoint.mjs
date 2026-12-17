// PID 1 of a client voice's browser container. Starts a display, Chrome on it
// and on the container's own loopback, waits until it answers CDP, then opens the one published
// listener (front.mjs). Chrome or the display dying takes the container down with it: a half-alive instance (an MCP front with no
// browser behind it) is worse than a stopped one, because the broker's `up` would see the
// container and trust it.
import { spawn } from "node:child_process";
import { existsSync, rmSync } from "node:fs";
import { connect } from "node:net";
import { createFront, createMultiplexer } from "./front.mjs";
import { createScreen } from "./screen.mjs";
import { proxyFlags } from "./proxy-flags.mjs";

const env = (name, fallback) => process.env[name] ?? fallback;
const PROFILE = env("BROWSER_PROFILE_DIR", "/data/profile");
const WORKSPACE = env("BROWSER_WORKSPACE_DIR", "/data/workspace");
const CDP_PORT = Number(env("BROWSER_CDP_PORT", "9222"));
const FRONT_PORT = Number(env("BROWSER_FRONT_PORT", "8931"));
const CDP_URL = `http://127.0.0.1:${CDP_PORT}`;
const DISPLAY = env("BROWSER_DISPLAY", ":1");
const VNC_PORT = Number(env("BROWSER_VNC_PORT", "5900"));
const GEOMETRY = env("BROWSER_GEOMETRY", "1280x800");
const TOKEN = process.env.BROWSER_TOKEN;
if (!TOKEN) {
  console.error("entrypoint: BROWSER_TOKEN is required");
  process.exit(2);
}
// Not inherited by Chrome or the MCP child: neither has any use for it.
delete process.env.BROWSER_TOKEN;

let stopping = false;
const log = (line) => process.stdout.write(`${new Date().toISOString()} ${line}\n`);

// A volume outlives its container, and a recreated container has a new hostname. Chrome keeps
// a lock that names the hostname and pid that own the profile, and refuses a profile whose
// lock names another host. This container is the only thing that ever mounts the volume, so a
// leftover lock is stale by construction.
for (const lock of ["SingletonLock", "SingletonCookie", "SingletonSocket"]) rmSync(`${PROFILE}/${lock}`, { force: true });

// The display: an Xtigervnc, which is the X server and the VNC server in one. The VNC side takes no password and listens on the
// container's own loopback; `screen.mjs` is the only way out of it and it is shut until a handoff opens it. Chrome is headed on
// this display (no `--headless`), so a person who takes the screen drives the same window the agent does.
const x = spawn(env("BROWSER_XVNC", "Xtigervnc"), [DISPLAY, "-geometry", GEOMETRY, "-depth", "24", "-rfbport", String(VNC_PORT), "-interface", "127.0.0.1", "-localhost", "-SecurityTypes", "None", "-AlwaysShared", "-nolisten", "tcp", "-noreset"], { stdio: ["ignore", "inherit", "inherit"] });
x.on("exit", (code, signal) => {
  log(`display exited code=${code} signal=${signal}`);
  process.exit(stopping ? 0 : (code ?? 1));
});

async function waitForDisplay() {
  const socket = `/tmp/.X11-unix/X${DISPLAY.slice(1)}`;
  for (let i = 0; i < 100; i++) {
    const up = existsSync(socket) && (await new Promise((resolve) => {
      const probe = connect({ host: "127.0.0.1", port: VNC_PORT });
      probe.once("connect", () => (probe.destroy(), resolve(true)));
      probe.once("error", () => resolve(false));
    }));
    if (up) return;
    await new Promise((r) => setTimeout(r, 100));
  }
  throw new Error("the display never came up");
}
await waitForDisplay();
process.env.DISPLAY = DISPLAY;
// A window manager, so that a window can be maximised to the display (the full-screen fit asks Chrome to, over CDP). Losing it costs
// the fit and nothing else, so it is not tied to the container's life.
const wm = spawn(env("BROWSER_WM", "openbox"), ["--config-file", env("BROWSER_WM_CONFIG", "/opt/browser/openbox-rc.xml"), "--sm-disable"], { stdio: ["ignore", "inherit", "inherit"] });
wm.on("error", (err) => log(`window manager did not start: ${err.message}`));
wm.on("exit", (code, signal) => log(`window manager exited code=${code} signal=${signal}`));

// The container is the sandbox. Chrome's own needs user namespaces, which a container with
// every capability dropped and the default seccomp profile is refused, so it is switched off
// here and the confinement is what `src/browsers/docker.mjs` sets around it.
const chromeArgs = [
  "--no-sandbox",
  // Cookies and saved passwords copied from a devbox profile were encrypted with Chrome's basic store (a fixed key, no keyring); without this flag the container's
  // Chrome looks for a desktop keyring it does not have and cannot read them, so a copied profile would arrive signed out. It also keeps a login made in the container
  // readable by the next Chrome that opens the same volume.
  "--password-store=basic",
  "--window-position=0,0",
  `--window-size=${GEOMETRY.replace("x", ",")}`,
  `--user-data-dir=${PROFILE}`,
  "--remote-debugging-address=127.0.0.1",
  `--remote-debugging-port=${CDP_PORT}`,
  "--no-first-run",
  "--no-default-browser-check",
  "--disable-gpu",
  "--disable-background-networking",
  ...proxyFlags(process.env.BROWSER_PROXY_SERVER),
  "about:blank",
];
const chrome = spawn(env("BROWSER_CHROME", "/opt/chrome/chrome"), chromeArgs, { stdio: ["ignore", "inherit", "inherit"] });
chrome.on("exit", (code, signal) => {
  log(`chrome exited code=${code} signal=${signal}`);
  process.exit(stopping ? 0 : (code ?? 1));
});

async function waitForCdp() {
  for (let i = 0; i < 100; i++) {
    try {
      const res = await fetch(`${CDP_URL}/json/version`, { signal: AbortSignal.timeout(1000) });
      if (res.ok) return;
    } catch {
      /* not up yet */
    }
    await new Promise((r) => setTimeout(r, 200));
  }
  throw new Error("chrome never answered CDP");
}

await waitForCdp();
const mcp = createMultiplexer({
  idleMs: Number(env("BROWSER_MCP_IDLE_MS", String(10 * 60_000))),
  command: process.execPath,
  args: [
    env("BROWSER_MCP_BIN", "/opt/mcp/node_modules/chrome-devtools-mcp/build/src/bin/chrome-devtools-mcp.js"),
    "--browserUrl",
    CDP_URL,
    "--no-usage-statistics",
    "--no-performance-crux",
    "--workspace",
    WORKSPACE,
  ],
  env: { PATH: process.env.PATH, HOME: process.env.HOME ?? "/tmp", CHROME_DEVTOOLS_MCP_NO_USAGE_STATISTICS: "1" },
  log,
});
const screen = createScreen({ vncPort: VNC_PORT, display: DISPLAY, log });
const server = createFront({ token: TOKEN, cdpUrl: CDP_URL, mcp, screen });
server.listen(FRONT_PORT, "0.0.0.0", () => log(`front listening on :${FRONT_PORT} (container network only; the host publishes it on 127.0.0.1)`));

// Stopping goes through CDP's Browser.close and waits for Chrome, not for the listener.
// Measured 2026-10-05 on Chrome 154: a cookie set seconds before `docker stop` was gone on the
// next start, because SIGTERM exits Chrome without flushing the cookie store (the store is
// written on a ~30 s timer and on a close it initiates itself), so every login made in the last
// half minute was lost on every stop. `Browser.close` is the close Chrome flushes on. SIGTERM
// is only the fallback if CDP does not answer; `chrome.on("exit")` above is what ends this
// process, and the timer is the last backstop, kept under `docker stop`'s own 10 s.
async function closeBrowser() {
  try {
    const { webSocketDebuggerUrl } = await (await fetch(`${CDP_URL}/json/version`, { signal: AbortSignal.timeout(1000) })).json();
    const ws = new WebSocket(webSocketDebuggerUrl);
    await new Promise((resolve, reject) => {
      ws.onopen = resolve;
      ws.onerror = reject;
    });
    ws.send(JSON.stringify({ id: 1, method: "Browser.close" }));
  } catch {
    chrome.kill("SIGTERM");
  }
  setTimeout(() => chrome.kill("SIGTERM"), 5000).unref();
}

for (const sig of ["SIGTERM", "SIGINT"]) {
  process.on(sig, () => {
    if (stopping) return;
    stopping = true;
    mcp.close();
    screen.close();
    server.close();
    closeBrowser();
    setTimeout(() => process.exit(1), 8000).unref();
  });
}
