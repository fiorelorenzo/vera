// PID 1 of a client voice's browser container. Starts a headless Chrome on the container's own loopback (runtime.mjs: the first call swaps it for a headed
// one on a display, and it goes back when idle with no page open), waits until it answers CDP, then opens the one published listener (front.mjs). Chrome or the display dying takes the container down with it: a half-alive instance (an MCP front with no
// browser behind it) is worse than a stopped one, because the broker's `up` would see the
// container and trust it.
import { createFront, createMultiplexer } from "./front.mjs";
import { createScreen } from "./screen.mjs";
import { createRuntime } from "./runtime.mjs";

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
let mcp = null;
const log = (line) => process.stdout.write(`${new Date().toISOString()} ${line}\n`);

const runtime = createRuntime({
  profileDir: PROFILE,
  cdpPort: CDP_PORT,
  display: DISPLAY,
  vncPort: VNC_PORT,
  geometry: GEOMETRY,
  headlessCommand: env("BROWSER_CHROME_HEADLESS", "/opt/chrome-headless-shell/chrome-headless-shell"),
  headedCommand: env("BROWSER_CHROME", "/opt/chrome/chrome"),
  // `BROWSER_HEADED=1`: this profile stays headed when idle too (`containerBrowser.headed`).
  alwaysHeaded: process.env.BROWSER_HEADED === "1",
  restMs: Number(env("BROWSER_REST_MS", String(5 * 60_000))),
  xvncCommand: env("BROWSER_XVNC", "Xtigervnc"),
  wmCommand: env("BROWSER_WM", "openbox"),
  wmConfig: env("BROWSER_WM_CONFIG", "/opt/browser/openbox-rc.xml"),
  proxyServer: process.env.BROWSER_PROXY_SERVER,
  // The MCP child holds a connection to the browser that is about to be replaced; a new one connects to the new browser on the next call.
  beforeSwap: () => mcp?.close(),
  // The browser or the display dying takes the container down with it: a half-alive instance (an MCP front with no browser behind it) is worse than a stopped one, because the broker's `up` would see the container and trust it.
  onFatal: (code) => process.exit(stopping ? 0 : code),
  log,
});
// The container is the sandbox. Chrome's own needs user namespaces, which a container with every capability dropped and the default seccomp profile is refused, so it is switched off
// (`--no-sandbox`, runtime.mjs) and the confinement is what `src/browsers/docker.mjs` sets around it.
await runtime.start();
mcp = createMultiplexer({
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
const screen = createScreen({ vncPort: VNC_PORT, display: DISPLAY, runtime, log });
const server = createFront({ token: TOKEN, cdpUrl: CDP_URL, mcp, screen, runtime });
server.listen(FRONT_PORT, "0.0.0.0", () => log(`front listening on :${FRONT_PORT} (container network only; the host publishes it on 127.0.0.1)`));

// Stopping goes through CDP's Browser.close and waits for the browser, not for the listener (runtime.stop).
// Measured 2026-10-05 on Chrome 154: a cookie set seconds before `docker stop` was gone on the
// next start, because SIGTERM exits Chrome without flushing the cookie store (the store is
// written on a ~30 s timer and on a close it initiates itself), so every login made in the last
// half minute was lost on every stop. `Browser.close` is the close Chrome flushes on; SIGTERM is only
// the fallback if CDP does not answer. The timer is the last backstop, kept under `docker stop`'s own 10 s.
for (const sig of ["SIGTERM", "SIGINT"]) {
  process.on(sig, () => {
    if (stopping) return;
    stopping = true;
    mcp.close();
    screen.close();
    server.close();
    runtime.stop().then(() => process.exit(0), () => process.exit(1));
    setTimeout(() => process.exit(1), 8000).unref();
  });
}
