// The first process of a desktop container (under `docker run --init`). It starts an X display, a session bus with the accessibility bus, a
// window manager and NOCA's desktop controller on loopback, then the front (front.mjs), which connects to the caller's socket in the directory bound
// read-only at /run/desktop: the container has no network, so that is the one way in. LibreOffice starts only once the document arrived through it
// (or the kind of an empty one), and the desktop is ready once LibreOffice shows it (watch.py).
//
// Every one of those is needed: when one exits, the container ends and says which. LibreOffice being closed is one of them, and so is the
// document being closed, since a desktop is one document's. Nothing is written outside /tmp and the document directory, both in the container's
// memory: the root filesystem is read-only and no directory of the host is writable.
//
// One user runs all of it, the only arrangement with every capability dropped and no setuid program. So a document that took over LibreOffice
// could read this process's secrets; all of them open this desktop only (docs/develop/servers/desktop-container.md).
import { execFileSync, spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { listDocuments, readDocument, storeDocument } from "./document.mjs";
import { controllerAt, createFront, dial } from "./front.mjs";

const DOCUMENTS = "/data/documents";
const RUN = "/tmp/desktop";
const PROFILE = "/tmp/profile";
const DISPLAY = ":1";
const GEOMETRY = "1280x800";
const SOCKET = "/run/desktop/front.sock";
const CONTROLLER_PORT = 8000;
const START_MS = 60_000;
/** How long a desktop whose document was closed stays up, so that its caller takes what was saved: the caller looks every few seconds. */
const ENDED_MS = 20_000;

const log = (line) => process.stdout.write(`${new Date().toISOString()} ${line}\n`);
let state = "waiting";
const fail = (why) => {
  if (state === "ended") return;
  process.stderr.write(`desktop: ${why}\n`);
  // Once the document showed there may be saved work in memory: the front goes on giving it out for a while.
  if (state !== "ready") process.exit(1);
  state = "ended";
  setTimeout(() => process.exit(1), ENDED_MS);
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
for (const signal of ["SIGTERM", "SIGINT"]) process.on(signal, () => process.exit(0));

const TOKEN = process.env.DESKTOP_TOKEN;
if (!TOKEN || TOKEN.length < 32) fail("DESKTOP_TOKEN is required, at least 32 characters");
// No child is handed it: each one gets the environment written out below and nothing else.
delete process.env.DESKTOP_TOKEN;

for (const dir of ["home", "runtime", "logs", "controller"]) mkdirSync(`${RUN}/${dir}`, { recursive: true, mode: 0o700 });

const env = {
  PATH: "/usr/local/bin:/usr/bin:/bin",
  LANG: "C.UTF-8",
  HOME: `${RUN}/home`,
  XDG_RUNTIME_DIR: `${RUN}/runtime`,
  DISPLAY,
  XAUTHORITY: `${RUN}/xauthority`,
  DBUS_SESSION_BUS_ADDRESS: `unix:path=${RUN}/bus`,
};

writeFileSync(env.XAUTHORITY, "", { mode: 0o600 });
execFileSync("xauth", ["-q", "-f", env.XAUTHORITY, "add", DISPLAY, ".", randomBytes(16).toString("hex")]);

// The controller insists on TLS and a bearer: both are made here, for this start of this container.
const cert = `${RUN}/tls.crt`;
const key = `${RUN}/tls.key`;
execFileSync("openssl", ["req", "-x509", "-newkey", "ec", "-pkeyopt", "ec_paramgen_curve:prime256v1", "-nodes", "-days", "3650", "-subj", "/CN=localhost", "-addext", "subjectAltName=DNS:localhost", "-keyout", key, "-out", cert], { stdio: "ignore" });
const controllerToken = randomBytes(32).toString("hex");
const tokenFile = `${RUN}/controller-token`;
// Looking and acting, not the controller's debug scope.
writeFileSync(tokenFile, `${controllerToken}\tcomputer.observe.visual,computer.observe.semantic,computer.act.visual,computer.act.semantic\n`, { mode: 0o600 });

const stopped = (name) => (code, signal) => fail(`${name} exited (code=${code} signal=${signal}); the desktop cannot run without it`);
function run(name, command, args, { extra, cwd = RUN, stdout = "inherit", onExit = stopped(name) } = {}) {
  const child = spawn(command, args, { env: { ...env, ...extra }, cwd, stdio: ["ignore", stdout, "inherit"] });
  child.on("error", (err) => fail(`${name} did not start: ${err.message}`));
  child.on("exit", onExit);
  return child;
}

async function until(what, ready) {
  const deadline = Date.now() + START_MS;
  while (!(await ready())) {
    if (Date.now() > deadline) fail(`${what} within ${START_MS / 1000} s`);
    await sleep(50);
  }
}

const started = Date.now();
// No VNC listener (`-rfbport -1`): there is no take over yet, so the display is reachable through its own socket and its cookie only.
run("the display", "Xtigervnc", [DISPLAY, "-geometry", GEOMETRY, "-depth", "24", "-auth", env.XAUTHORITY, "-nolisten", "tcp", "-noreset", "-rfbport", "-1", "-SecurityTypes", "None"]);
run("the session bus", "dbus-daemon", ["--session", "--nofork", "--nopidfile", "--address", env.DBUS_SESSION_BUS_ADDRESS]);
await until("the display and the session bus did not come up", () => existsSync(`/tmp/.X11-unix/X${DISPLAY.slice(1)}`) && existsSync(`${RUN}/bus`));
run("the accessibility bus", "/usr/libexec/at-spi-bus-launcher", ["--launch-immediately", "--a11y=1"]);
run("the window manager", "openbox", ["--sm-disable"]);
run(
  "the desktop controller",
  "python3",
  ["-m", "computer_controller.run_server"],
  {
    extra: {
      PYTHONPATH: "/opt/noca:/opt/noca/deps",
      PYTHONDONTWRITEBYTECODE: "1",
      COMPUTER_INTERACTION_HOST: "127.0.0.1",
      COMPUTER_INTERACTION_PORT: String(CONTROLLER_PORT),
      NOCA_LOG_DIR: `${RUN}/logs`,
      NOCA_SERVICE_AUTH_TOKEN_FILE: tokenFile,
      NOCA_SERVICE_TLS_CERT_FILE: cert,
      NOCA_SERVICE_TLS_KEY_FILE: key,
    },
    // It writes logs in its current directory.
    cwd: `${RUN}/controller`,
  },
);
const controller = controllerAt({ port: CONTROLLER_PORT, token: controllerToken, ca: readFileSync(cert) });
async function ask(path) {
  try {
    const answer = await controller({ path, timeoutMs: 5000 });
    const chunks = [];
    for await (const chunk of answer) chunks.push(chunk);
    return answer.statusCode === 200 ? JSON.parse(Buffer.concat(chunks)) : null;
  } catch {
    return null; // not listening yet
  }
}
await until("the desktop controller was not ready", async () => Boolean(await ask("/health/ready")));
/** Starts LibreOffice on the document that arrived, or on an empty one, and is ready once it shows. */
async function open({ name, bytes, app }) {
  state = "starting";
  const from = Date.now();
  if (name !== undefined) storeDocument(DOCUMENTS, name, bytes);
  run(
    "LibreOffice",
    "/usr/lib/libreoffice/program/soffice",
    [`-env:UserInstallation=file://${PROFILE}`, "--norestore", "--nologo", "--nofirststartwizard", name === undefined ? `--${app}` : join(DOCUMENTS, name)],
    // Its home is the document directory, so that "Save" of a new document and "Save as" start where a saved file is taken out from.
    { extra: { HOME: DOCUMENTS, GTK_MODULES: "gail:atk-bridge", SAL_USE_VCLPLUGIN: "gtk3", NO_AT_BRIDGE: "0" } },
  );
  let shown = false;
  const watcher = run("the document watcher", "python3", ["/opt/desktop/watch.py"], {
    extra: { PYTHONPATH: "/opt/noca/deps", PYTHONDONTWRITEBYTECODE: "1" },
    stdout: "pipe",
    onExit: (code, signal) => (code === 0 ? fail("the document was closed; a desktop is one document's") : stopped("the document watcher")(code, signal)),
  });
  watcher.stdout.once("data", () => (shown = true));
  await until("LibreOffice showed no document (a corrupt file does this, and so does one that opens a question first, such as a CSV or a password)", () => shown);
  state = "ready";
  log(`desktop ready ${Date.now() - from} ms after its document`);
}

const desktop = {
  state: () => state,
  read: (name) => readDocument(DOCUMENTS, name),
  list: () => listDocuments(DOCUMENTS),
  open: (document) => open(document).catch((err) => fail(`the document could not be opened (${err.code ?? err.message})`)),
};
dial(createFront({ token: TOKEN, controller, desktop }), SOCKET);
log(`desktop waiting for its document after ${Date.now() - started} ms`);
