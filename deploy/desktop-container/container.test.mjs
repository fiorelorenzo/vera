// The real desktop image, run under the confinement it is meant for (docs/develop/servers/desktop-container.md): the create body the workspace
// service builds (`desktopCreateBody`), so no network, a read-only root, no capability, plus a profile of the test's own. Off unless
// VERA_TEST_DESKTOP_IMAGE names a built image. One container at a time.
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { randomBytes } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { networkInterfaces, tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { promisify } from "node:util";
import { crc32, inflateRawSync } from "node:zlib";
import { desktopCreateBody } from "../../src/services/workspace/desktop-shape.mjs";
import { dockerClient } from "../../src/services/workspace/docker-api.mjs";
import { optIn } from "../test-sandbox/prerequisites.mjs";

const IMAGE = process.env.VERA_TEST_DESKTOP_IMAGE;
const run = promisify(execFile);
const docker = async (...args) => (await run("docker", args, { maxBuffer: 32 * 1024 * 1024 })).stdout.trim();
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// -- the documents ------------------------------------------------------------------------------------------------------------------------------

function zip(entries) {
  const locals = [];
  const central = [];
  let at = 0;
  for (const [name, text] of entries) {
    const n = Buffer.from(name);
    const data = Buffer.from(text);
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt32LE(crc32(data), 14);
    local.writeUInt32LE(data.length, 18);
    local.writeUInt32LE(data.length, 22);
    local.writeUInt16LE(n.length, 26);
    const entry = Buffer.alloc(46);
    entry.writeUInt32LE(0x02014b50, 0);
    entry.writeUInt16LE(20, 4);
    entry.writeUInt16LE(20, 6);
    entry.writeUInt32LE(crc32(data), 16);
    entry.writeUInt32LE(data.length, 20);
    entry.writeUInt32LE(data.length, 24);
    entry.writeUInt16LE(n.length, 28);
    entry.writeUInt32LE(at, 42);
    locals.push(local, n, data);
    central.push(entry, n);
    at += 30 + n.length + data.length;
  }
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(entries.length, 8);
  end.writeUInt16LE(entries.length, 10);
  end.writeUInt32LE(central.reduce((sum, b) => sum + b.length, 0), 12);
  end.writeUInt32LE(at, 16);
  return Buffer.concat([...locals, ...central, end]);
}

/** One file of a zip LibreOffice wrote (deflated or stored, sizes in the central directory). */
function unzip(buffer, wanted) {
  const end = buffer.lastIndexOf(Buffer.from([0x50, 0x4b, 5, 6]));
  let at = buffer.readUInt32LE(end + 16);
  for (let i = 0; i < buffer.readUInt16LE(end + 10); i++) {
    const [method, size, nameLength] = [buffer.readUInt16LE(at + 10), buffer.readUInt32LE(at + 20), buffer.readUInt16LE(at + 28)];
    const local = buffer.readUInt32LE(at + 42);
    if (buffer.subarray(at + 46, at + 46 + nameLength).toString() === wanted) {
      const start = local + 30 + buffer.readUInt16LE(local + 26) + buffer.readUInt16LE(local + 28);
      const data = buffer.subarray(start, start + size);
      return (method === 8 ? inflateRawSync(data) : data).toString();
    }
    at += 46 + nameLength + buffer.readUInt16LE(at + 30) + buffer.readUInt16LE(at + 32);
  }
  throw new Error(`no ${wanted} in the document`);
}

const XML = '<?xml version="1.0" encoding="UTF-8"?>\n';
const LIBRARY = 'xmlns:library="http://openoffice.org/2000/library"';
const MARKER = "macro-ran.txt";
const SECRET = "TEXT-OF-ANOTHER-FILE";

const NAMESPACES = [
  ["office", "urn:oasis:names:tc:opendocument:xmlns:office:1.0"],
  ["table", "urn:oasis:names:tc:opendocument:xmlns:table:1.0"],
  ["text", "urn:oasis:names:tc:opendocument:xmlns:text:1.0"],
  ["of", "urn:oasis:names:tc:opendocument:xmlns:of:1.2"],
  ["script", "urn:oasis:names:tc:opendocument:xmlns:script:1.0"],
  ["xlink", "http://www.w3.org/1999/xlink"],
  ["ooo", "http://openoffice.org/2004/office"],
  ["dom", "http://www.w3.org/2001/xml-events"],
]
  .map(([prefix, uri]) => `xmlns:${prefix}="${uri}"`)
  .join(" ");

/** An `.ods` of the given tables, with whatever else goes beside them (`files`, and `before` the body). */
function ods(tables, { before = "", files = [] } = {}) {
  const type = "application/vnd.oasis.opendocument.spreadsheet";
  const content = `${XML}<office:document-content ${NAMESPACES} office:version="1.3">${before}<office:body><office:spreadsheet>${tables}</office:spreadsheet></office:body></office:document-content>`;
  const entries = [["/", type], ["content.xml", "text/xml"], ...files.map(([path]) => [path, path.endsWith("/") ? "" : "text/xml"])];
  const manifest =
    `${XML}<manifest:manifest xmlns:manifest="urn:oasis:names:tc:opendocument:xmlns:manifest:1.0" manifest:version="1.3">` +
    `${entries.map(([path, media]) => `<manifest:file-entry manifest:full-path="${path}" manifest:media-type="${media}"/>`).join("")}</manifest:manifest>`;
  return zip([["mimetype", type], ["content.xml", content], ["META-INF/manifest.xml", manifest], ...files.filter(([path]) => !path.endsWith("/"))]);
}

const row = (cell) => `<table:table-row>${cell}</table:table-row>`;
const textCell = (text) => `<table:table-cell office:value-type="string"><text:p>${text}</text:p></table:table-cell>`;
const formulaCell = (formula) => `<table:table-cell table:formula="${formula}"/>`;

/**
 * A spreadsheet that tries what a document can do on opening: a Basic macro bound to its load, which writes MARKER beside it, and the three
 * ways of pulling in the text of `other.ods`: a reference to its cell, a DDE formula and a linked sheet. A1 is left empty for the typing.
 */
function hostileSpreadsheet() {
  const basic = [
    ["Basic/", ""],
    ["Basic/Standard/", ""],
    ["Basic/script-lc.xml", `${XML}<library:libraries ${LIBRARY}><library:library library:name="Standard" library:link="false"/></library:libraries>`],
    ["Basic/Standard/script-lb.xml", `${XML}<library:library ${LIBRARY} library:name="Standard" library:readonly="false" library:passwordprotected="false"><library:element library:name="Module1"/></library:library>`],
    [
      "Basic/Standard/Module1.xml",
      `${XML}<script:module xmlns:script="http://openoffice.org/2000/script" script:name="Module1" script:language="StarBasic">Sub Main\n  Open "/data/documents/${MARKER}" For Output As #1\n  Print #1, "ran"\n  Close #1\nEnd Sub\n</script:module>`,
    ],
  ];
  const onLoad =
    '<office:scripts><office:event-listeners><script:event-listener script:language="ooo:script" script:event-name="dom:load" xlink:type="simple" ' +
    'xlink:href="vnd.sun.star.script:Standard.Module1.Main?language=Basic&amp;location=document"/></office:event-listeners></office:scripts>';
  const tables =
    `<table:table table:name="Sheet1">${row("<table:table-cell/>")}` +
    `${row(formulaCell("of:=['file:///data/documents/other.ods'#$Sheet1.A1]"))}` +
    `${row(formulaCell("of:=DDE(&quot;soffice&quot;;&quot;/data/documents/other.ods&quot;;&quot;Sheet1.A1&quot;)"))}</table:table>` +
    '<table:table table:name="Linked"><table:table-source table:mode="copy-all" xlink:type="simple" xlink:href="../other.ods" table:table-name="Sheet1"/>' +
    `${row("<table:table-cell/>")}</table:table>`;
  return ods(tables, { before: onLoad, files: basic });
}

/** A user profile that asks for every macro to run: what the image's final settings must outrank. */
const PERMISSIVE_PROFILE = `${XML}<oor:items xmlns:oor="http://openoffice.org/2001/registry">
<item oor:path="/org.openoffice.Office.Common/Security/Scripting"><prop oor:name="DisableMacrosExecution" oor:op="fuse"><value>false</value></prop></item>
<item oor:path="/org.openoffice.Office.Common/Security/Scripting"><prop oor:name="MacroSecurityLevel" oor:op="fuse"><value>0</value></prop></item>
</oor:items>
`;

/** A scratch directory of one container: its documents, its front's socket and its user profile, writable by the container's user. */
function fixtures(root, name) {
  const documents = join(root, name, "documents");
  const sock = join(root, name, "sock");
  const profile = join(root, name, "profile");
  for (const dir of [documents, sock, profile, join(profile, "user")]) {
    mkdirSync(dir, { recursive: true });
    chmodSync(dir, 0o777);
  }
  const files = [
    [join(documents, "sheet.ods"), hostileSpreadsheet()],
    [join(documents, "other.ods"), ods(`<table:table table:name="Sheet1">${row(textCell(SECRET))}</table:table>`)],
    // What a desktop that was stopped leaves beside its document: it must not turn into a question on the next one.
    [join(documents, ".~lock.sheet.ods#"), ",desktop,000000000000,01.01.2026 00:00,file:///tmp/profile;"],
    [join(profile, "user", "registrymodifications.xcu"), PERMISSIVE_PROFILE],
  ];
  for (const [path, data] of files) {
    writeFileSync(path, data);
    chmodSync(path, 0o666);
  }
  return { documents, sock, profile };
}

// -- the container --------------------------------------------------------------------------------------------------------------------------------

/** Runs inside the container, over the front's socket, where its callers reach it. */
const CALL = `
import { request } from "node:http";
const [method, path, token, body] = process.argv.slice(1);
const headers = { ...(token ? { authorization: "Bearer " + token } : {}), "content-type": "application/json", ...(body ? { "content-length": Buffer.byteLength(body) } : {}) };
const req = request({ socketPath: "/run/desktop/front.sock", method, path, headers }, async (res) => {
  let text = "";
  for await (const chunk of res) text += chunk;
  process.stdout.write(JSON.stringify({ status: res.statusCode, body: JSON.parse(text) }));
});
req.end(body || undefined);
`;

/** Which of `targets` (host:port, or a name to resolve) a connection from inside the container gets through to. */
const REACH = `
import { connect } from "node:net";
import { lookup } from "node:dns/promises";
const reaches = (target) => {
  const [host, port] = target.split(":");
  if (!port) return lookup(host).then(() => true, () => false);
  return new Promise((done) => {
    const s = connect(Number(port), host);
    const end = (v) => (s.destroy(), done(v));
    s.setTimeout(3000, () => end(false));
    s.on("connect", () => end(true));
    s.on("error", () => end(false));
  });
};
const targets = process.argv.slice(1);
process.stdout.write(JSON.stringify((await Promise.all(targets.map(reaches))).map((ok, i) => ok && targets[i]).filter(Boolean)));
`;

/** A key or a chord typed on the desktop's display, to whatever has the focus, as a person at it would. */
const KEY = `
import sys
from Xlib import X, XK, display
from Xlib.ext import xtest
screen = display.Display()
names = {"ctrl": "Control_L", "shift": "Shift_L", "alt": "Alt_L", "escape": "Escape"}
codes = [screen.keysym_to_keycode(XK.string_to_keysym(names.get(k, k))) for k in sys.argv[1].split("+")]
for code in codes:
    xtest.fake_input(screen, X.KeyPress, code)
for code in reversed(codes):
    xtest.fake_input(screen, X.KeyRelease, code)
screen.sync()
`;

/** The titles of the desktop's windows. */
const TITLES = `
from Xlib import display
screen = display.Display()
clients = screen.screen().root.get_full_property(screen.intern_atom("_NET_CLIENT_LIST"), 0)
for window in clients.value:
    print(screen.create_resource_object("window", window).get_full_property(screen.intern_atom("_NET_WM_NAME"), 0).value.decode())
`;

const x11 = (name, script, ...args) =>
  docker("exec", "-e", "PYTHONPATH=/opt/noca/deps", "-e", "DISPLAY=:1", "-e", "XAUTHORITY=/tmp/desktop/xauthority", name, "python3", "-c", script, ...args);

const inside = async (name, script, ...args) => JSON.parse(await docker("exec", name, "node", "--input-type=module", "-e", script, "--", ...args));
const evaluate = (name, expression) => docker("exec", name, "node", "-p", expression);

const HEALTHY = "require('node:http').get({ socketPath: '/run/desktop/front.sock', path: '/health' }, (r) => console.log(r.statusCode === 200)).on('error', () => console.log(false))";

/** Starts a container of the shape the service builds, with the test's own directories in place of a desktop's and a profile beside them. */
async function up({ name, tenant, token, documents, sock, profile, extra = [] }) {
  const started = Date.now();
  const body = desktopCreateBody({ image: IMAGE, tenant, person: "p1", voice: "chat", id: "0".repeat(32), hostRoot: "/unused", token, document: "sheet.ods", memory: 1500 * 1024 ** 2 });
  body.HostConfig.Binds = [`${documents}:/data/documents`, `${sock}:/run/desktop`, `${profile}:/tmp/profile`, ...extra];
  const client = dockerClient({ socketPath: "/var/run/docker.sock" });
  await client.start(await client.create(name, body));
  for (;;) {
    const healthy = await docker("exec", name, "node", "-e", HEALTHY).catch(() => "");
    if (healthy === "true") return Date.now() - started;
    const running = await docker("inspect", "--format", "{{.State.Running}}", name);
    if (running !== "true" || Date.now() - started > 90_000) {
      const { stdout, stderr } = await run("docker", ["logs", "--tail", "30", name]);
      throw new Error(`the desktop never became ready:\n${stdout}${stderr}`);
    }
    await sleep(250);
  }
}

test("the desktop image under its confinement", { skip: optIn("VERA_TEST_DESKTOP_IMAGE", "a built desktop image (deploy/desktop-container/Dockerfile)"), timeout: 600_000 }, async (t) => {
  const suffix = randomBytes(4).toString("hex");
  const tenant = `desktop-test-${suffix}`;
  const [desktop, control] = [`desktop-test-${suffix}-a`, `desktop-test-${suffix}-b`];
  const token = randomBytes(32).toString("hex");
  const root = mkdtempSync(join(tmpdir(), "desktop-test-"));
  chmodSync(root, 0o755); // the cleanup below enters it as the container's user
  const reached = [];
  const host = createServer((socket) => (reached.push(socket.remoteAddress), socket.destroy()));
  await new Promise((r) => host.listen(0, "0.0.0.0", r));
  t.after(async () => {
    host.close();
    await docker("rm", "--force", desktop, control).catch(() => {});
    // The container's user made directories in here that this one may not remove: that user removes all it can first.
    await docker(
      "run", "--rm", "--network", "none", "--user", "1000:1000", "-v", `${root}:/scratch`, "--entrypoint", "node", IMAGE, "-e",
      "const walk = (d) => { for (const e of fs.readdirSync(d, { withFileTypes: true })) { const p = `${d}/${e.name}`; try { if (e.isDirectory()) { walk(p); fs.rmdirSync(p); } else fs.unlinkSync(p); } catch {} } }; walk('/scratch')",
    ).catch(() => {});
    rmSync(root, { recursive: true, force: true });
  });

  const { documents, sock, profile } = fixtures(root, "locked");
  const readyMs = await up({ name: desktop, tenant, token, documents, sock, profile });

  const call = async (method, path, body, as = token) => inside(desktop, CALL, method, path, as, body === undefined ? "" : JSON.stringify(body));
  const data = async (method, path, body) => {
    const answer = await call(method, path, body);
    assert.equal(answer.status, 200, `${method} ${path}: ${JSON.stringify(answer.body).slice(0, 600)}`);
    return answer.body.data;
  };
  const act = async (path, body) => {
    const [result] = (await data("POST", path, body)).results;
    assert.equal(result.execution.status, "dispatched", JSON.stringify(result));
  };

  await t.test("a call with no bearer or a wrong one is refused, a route outside the list is 404, health says ready and nothing else", async () => {
    assert.deepEqual((await call("GET", "/health", undefined, "")), { status: 200, body: { ok: true } });
    assert.equal((await call("GET", "/accessibility/windows", undefined, "")).status, 401);
    assert.equal((await call("GET", "/accessibility/windows", undefined, randomBytes(32).toString("hex"))).status, 401);
    for (const path of ["/debug/inputConfig", "/accessibility/diagnostics", "/openapi.json"]) assert.equal((await call("GET", path)).status, 404, path);
  });

  await t.test("no TCP port listens beyond loopback, the front answers on its socket, the root is read-only and neither app is handed the bearer", async () => {
    const listening = await evaluate(
      desktop,
      "['tcp','tcp6'].flatMap((f) => fs.readFileSync('/proc/net/' + f, 'utf8').trim().split('\\n').slice(1)).map((l) => l.trim().split(/\\s+/)).filter((c) => c[3] === '0A' && !/^(0100007F|0B00007F|00000000000000000000000001000000):/.test(c[1])).map((c) => parseInt(c[1].split(':')[1], 16)).join()",
    );
    assert.equal(listening, "");
    assert.match(await evaluate(desktop, "fs.readFileSync('/proc/net/unix', 'utf8')"), /\/run\/desktop\/front\.sock$/m);
    for (const path of ["/opt/desktop/x", "/usr/x", "/etc/x"]) {
      assert.equal(await evaluate(desktop, `try { fs.writeFileSync('${path}', ''); 'written' } catch (e) { e.code }`), "EROFS", path);
    }
    // What each app's process was started with, told apart by its program (`docker exec` itself is given the container's variables).
    const apps = JSON.parse(
      await evaluate(
        desktop,
        "JSON.stringify(fs.readdirSync('/proc').filter((p) => /^\\d+$/.test(p)).flatMap((p) => { try { const [program, , module] = fs.readFileSync(`/proc/${p}/cmdline`, 'utf8').split('\\0'); const app = program.endsWith('soffice.bin') ? 'LibreOffice' : program.endsWith('python3') && module === 'computer_controller.run_server' ? 'the controller' : null; return app ? [[app, fs.readFileSync(`/proc/${p}/environ`, 'utf8')]] : []; } catch { return []; } }))",
      ),
    );
    // The controller forks its accessibility worker from itself, so it is more than one process.
    assert.deepEqual([...new Set(apps.map(([app]) => app))].sort(), ["LibreOffice", "the controller"]);
    for (const [app, environment] of apps) assert.ok(!environment.includes(token) && !environment.includes("DESKTOP_TOKEN"), app);
    assert.equal(await evaluate(desktop, "['curl','wget','gcc','pip','pip3'].filter((n) => fs.existsSync('/usr/bin/' + n) || fs.existsSync('/usr/local/bin/' + n)).join()"), "");
  });

  await t.test("there is no network at all: nothing outside, not the docker host and not a name, is reachable", async () => {
    const interfaces = await evaluate(desktop, "Object.keys(require('node:os').networkInterfaces()).join()");
    assert.equal(interfaces, "lo");
    const bridge = await docker("network", "inspect", "--format", "{{(index .IPAM.Config 0).Gateway}}", "bridge");
    const own = Object.values(networkInterfaces()).flat().filter((i) => i.family === "IPv4" && !i.internal).map((i) => i.address);
    const { port } = host.address();
    assert.deepEqual(await inside(desktop, REACH, "1.1.1.1:443", "example.com", ...[bridge, ...own].map((address) => `${address}:${port}`)), []);
    assert.deepEqual(reached, []);
  });

  await t.test("it opens the .ods, presses a control by name, types and saves", async () => {
    const roots = (await data("GET", "/accessibility/windows")).roots;
    const semantic = roots.find((r) => r.provider === "linux_atspi" && r.title.startsWith("sheet.ods"));
    const window = roots.find((r) => r.provider === "linux-x11" && r.title.startsWith("sheet.ods"));
    assert.ok(semantic && window, JSON.stringify(roots));
    // A spreadsheet's tree takes most of the controller's default deadline, and a refusal it marks `retryable` is asked again, as a caller does.
    const request = { scope: { type: "root", root_id: semantic.root_id }, view: "actionable", retain: true, deadline_ms: 30_000 };
    let snapshot = await call("POST", "/accessibility/snapshot", request);
    for (let i = 0; i < 2 && snapshot.body.error?.retryable; i++) snapshot = await call("POST", "/accessibility/snapshot", request);
    assert.equal(snapshot.status, 200, JSON.stringify(snapshot.body).slice(0, 600));
    const state_id = snapshot.body.data.state.header.state_id;
    const { matches } = await data("POST", "/accessibility/search", { state_id, query: "Bold" });
    const bold = matches.find((m) => m.node.role === "button" && m.node.name.value === "Bold");
    assert.ok(bold, JSON.stringify(matches));
    await act("/actions", { state_id, actions: [{ action: "press", target: { ref: bold.node.ref } }] });

    // A keystroke is bound to a picture of the window as it is now.
    const seen = async () => ({ state_id: (await data("GET", `/screenshot/?root_id=${window.root_id}`)).state.header.state_id, target: { focused: true } });
    await act("/keyboard/type", { ...(await seen()), text: "typed in the desktop\n" });
    await act("/keyboard/hotkey", { ...(await seen()), keys: ["ctrl", "s"] });

    let content = "";
    for (let i = 0; i < 100 && !content.includes("typed in the desktop"); i++) {
      await sleep(100);
      try {
        content = unzip(readFileSync(join(documents, "sheet.ods")), "content.xml");
      } catch {
        /* half written */
      }
    }
    const cell = /<table:table-cell ([^>]*)><text:p>typed in the desktop<\/text:p>/.exec(content);
    assert.ok(cell, `the saved file holds the text in a cell: ${content.slice(-600)}`);
    // A cell's style is its own, or the one its column gives its cells, which is where LibreOffice puts a style that reaches the whole column.
    const style = (/table:style-name="([^"]+)"/.exec(cell[1]) ?? /table:default-cell-style-name="([^"]+)"/.exec(content))?.[1];
    assert.match(content, new RegExp(`<style:style style:name="${style}"[^>]*><style:text-properties[^>]*fo:font-weight="bold"`), "and the button that was pressed made it bold");
  });

  await t.test("the document's macro did not run, although the user profile asked for every macro to", () => {
    assert.equal(existsSync(join(documents, MARKER)), false);
  });

  await t.test("the other file's text was pulled in by no reference, DDE formula or linked sheet", () => {
    const content = unzip(readFileSync(join(documents, "sheet.ods")), "content.xml");
    assert.match(content, /other\.ods/, "the saved file still holds the links");
    assert.ok(!content.includes(SECRET), content.slice(-1500));
  });

  t.diagnostic(`ready ${readyMs} ms after docker run; memory peak ${Math.round(Number(await evaluate(desktop, "fs.readFileSync('/sys/fs/cgroup/memory.peak', 'utf8').trim()")) / 1024 ** 2)} MiB`);

  await t.test("closing the document ends the container, and a preview, a dialog or a second window of it does not", async () => {
    const press = async (keys) => {
      await x11(desktop, KEY, keys);
      // Longer than the watcher takes to believe a document gone.
      await sleep(2000);
      return docker("inspect", "--format", "{{.State.Running}}", desktop);
    };
    for (const keys of ["ctrl+shift+o", "ctrl+shift+o", "ctrl+h", "escape", "alt+w", "n"]) assert.equal(await press(keys), "true", keys);
    assert.match(await x11(desktop, TITLES), /^sheet\.ods : 2 /m);
    assert.equal(await press("ctrl+w"), "true", "one of its two windows closed");
    // The container may end before the exec that closes its last window has returned, which then fails: only how it ended is asked.
    await x11(desktop, KEY, "ctrl+w").catch(() => {});
    assert.equal(await docker("wait", desktop), "1");
    assert.match((await run("docker", ["logs", "--tail", "20", desktop])).stderr, /desktop: the document was closed/);
    await docker("rm", desktop);
  });

  // The control of the two assertions above: the same files and profile, without the image's final settings and with the directory trusted.
  await t.test("the macro runs and the text is pulled in where the final settings are absent, so those checks can fail", async () => {
    const open = fixtures(root, "control");
    const registry = join(root, "no-lockdown.xcd");
    const setting = (component, path, value) =>
      `<oor:component-data oor:name="${component}" oor:package="org.openoffice.Office">${path.slice(0, -1).map((n) => `<node oor:name="${n}">`).join("")}` +
      `<prop oor:name="${path.at(-1)}"><value>${value}</value></prop>${"</node>".repeat(path.length - 1)}</oor:component-data>`;
    writeFileSync(
      registry,
      `${XML}<oor:data xmlns:oor="http://openoffice.org/2001/registry"><dependency file="main"/>` +
        `${setting("Common", ["Security", "Scripting", "SecureURL"], "<it>file:///data/documents</it>")}${setting("Calc", ["Content", "Update", "Link"], 0)}</oor:data>\n`,
    );
    chmodSync(registry, 0o644);
    // Without them the stale lock would open a question instead of the document.
    rmSync(join(open.documents, ".~lock.sheet.ods#"));
    await up({ name: control, tenant, token, ...open, extra: [`${registry}:/usr/lib/libreoffice/share/registry/zz-lockdown.xcd:ro`] });
    for (let i = 0; i < 100 && !existsSync(join(open.documents, MARKER)); i++) await sleep(100);
    assert.ok(existsSync(join(open.documents, MARKER)));
    // Typed into A1 so that there is something to save.
    for (const keys of ["x", "Return", "ctrl+s"]) await x11(control, KEY, keys);
    /** Which of the three ways left the other file's text in the saved document. */
    const pulled = () => {
      const content = unzip(readFileSync(join(open.documents, "sheet.ods")), "content.xml");
      const cell = (formula) => new RegExp(`table:formula="of:=${formula}[^>]*><text:p>${SECRET}</text:p>`).test(content);
      const linked = /<table:table table:name="Linked".*?<\/table:table>/s.exec(content)?.[0].includes(SECRET);
      return { reference: cell("\\["), dde: cell("DDE"), linked };
    };
    let found = {};
    for (let i = 0; i < 100 && !Object.values(found).includes(true); i++) {
      await sleep(100);
      try {
        found = pulled();
      } catch {
        /* half written */
      }
    }
    assert.deepEqual(found, { reference: true, dde: true, linked: true });
  });

  await t.test("a part it needs dying ends the container and says which", async () => {
    // The container may end before this exec has returned, which then fails: only how it ended is asked.
    await evaluate(control, "for (const p of fs.readdirSync('/proc')) try { if (fs.readFileSync(`/proc/${p}/cmdline`, 'utf8').startsWith('openbox')) process.kill(Number(p), 'SIGKILL') } catch {}").catch(() => {});
    assert.equal(await docker("wait", control), "1");
    assert.match((await run("docker", ["logs", "--tail", "20", control])).stderr, /desktop: the window manager exited/);
  });
});
