// The real desktop image, run under the confinement it is meant for (docs/develop/servers/desktop-container.md): the create body the workspace
// service builds (`desktopCreateBody`), so no network, a read-only root, no capability and no writable directory of the host, with the test listening on its socket as the service does. Off unless
// VERA_TEST_DESKTOP_IMAGE names a built image. One container at a time.
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { randomBytes } from "node:crypto";
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { networkInterfaces, tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { promisify } from "node:util";
import { desktopLink } from "../../src/services/workspace/desktop-link.mjs";
import { desktopCreateBody } from "../../src/services/workspace/desktop-shape.mjs";
import { dockerClient } from "../../src/services/workspace/docker-api.mjs";
import { optIn } from "../test-sandbox/prerequisites.mjs";
import { XML, odp, ods, row, slide, textCell, unzip } from "./ods.fixture.mjs";

const IMAGE = process.env.VERA_TEST_DESKTOP_IMAGE;
const run = promisify(execFile);
const docker = async (...args) => (await run("docker", args, { maxBuffer: 32 * 1024 * 1024 })).stdout.trim();
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// -- the documents ------------------------------------------------------------------------------------------------------------------------------

const LIBRARY = 'xmlns:library="http://openoffice.org/2000/library"';
const MARKER = "macro-ran.txt";
const SECRET = "TEXT-OF-ANOTHER-FILE";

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

/** Writes files into a running container's writable places, as the container's user. */
async function place(name, files) {
  for (const [path, data] of files) {
    const child = execFile("docker", ["exec", "-i", name, "sh", "-c", 'mkdir -p "$(dirname "$0")" && cat > "$0"', path]);
    child.stdin.end(data);
    assert.equal(await new Promise((resolve) => child.on("close", resolve)), 0, path);
  }
}

// -- the container --------------------------------------------------------------------------------------------------------------------------------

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

/**
 * Starts a container of the shape the service builds, with the test listening where the service would, puts `files` beside the document and a profile, then sends the document in.
 * Answers how long it took and how to call and read it.
 */
async function up({ name, tenant, token, root, files = [], extra = [], document = { name: "sheet.ods", bytes: hostileSpreadsheet() } }) {
  const started = Date.now();
  const sock = mkdtempSync(join(root, "sock-"));
  chmodSync(sock, 0o755);
  const link = await desktopLink(sock);
  const body = desktopCreateBody({ image: IMAGE, tenant, person: "p1", voice: "chat", id: "0".repeat(32), hostRoot: "/unused", token, memory: 1500 * 1024 ** 2 });
  body.HostConfig.Binds = [`${sock}:/run/desktop:ro`, ...extra];
  const client = dockerClient({ socketPath: "/var/run/docker.sock" });
  await client.start(await client.create(name, body));
  const call = async (method, path, { body, as = token, timeoutMs = 60_000 } = {}) => {
    const headers = { ...(as ? { authorization: `Bearer ${as}` } : {}), ...(body === undefined ? {} : { "content-length": Buffer.byteLength(body) }), ...(path.startsWith("/document") ? {} : { "content-type": "application/json" }) };
    const answer = await link.call({ method, path, headers, body, signal: AbortSignal.timeout(timeoutMs) });
    const chunks = [];
    for await (const chunk of answer) chunks.push(chunk);
    return { status: answer.statusCode, bytes: Buffer.concat(chunks) };
  };
  const until = async (done) => {
    for (;;) {
      const health = await call("GET", "/health", { as: "", timeoutMs: 2000 }).catch(() => null);
      if (health && done(health)) return;
      const running = await docker("inspect", "--format", "{{.State.Running}}", name);
      if (running !== "true" || Date.now() - started > 90_000) {
        const { stdout, stderr } = await run("docker", ["logs", "--tail", "30", name]);
        throw new Error(`the desktop never became ready:\n${stdout}${stderr}`);
      }
      await sleep(250);
    }
  };
  await until(({ bytes }) => JSON.parse(bytes).waiting === true);
  const waitingMs = Date.now() - started;
  await place(name, files);
  assert.equal((await call("PUT", `/document?name=${document.name}`, { body: document.bytes })).status, 200);
  await until(({ status }) => status === 200);
  return { call, waitingMs, readyMs: Date.now() - started, close: () => link.close() };
}

/** A presentation with a slide of its own and one that is a link to a slide of `other.odp`: Impress has no setting against updating links and asks. */
const DECK = { name: "deck.odp", bytes: odp(`${slide("own", "Own slide")}<draw:page draw:name="linked" xlink:href="../other.odp#theirs" xlink:type="simple" xlink:show="replace" xlink:actuate="onLoad"/>`) };
const OTHER_DECK = ["/data/documents/other.odp", odp(slide("theirs", SECRET))];

/** The other file of the documents, and a profile that asks for every macro to run. */
const BESIDE = [
  ["/data/documents/other.ods", ods(`<table:table table:name="Sheet1">${row(textCell(SECRET))}</table:table>`)],
  ["/tmp/profile/user/registrymodifications.xcu", PERMISSIVE_PROFILE],
];

test("the desktop image under its confinement", { skip: optIn("VERA_TEST_DESKTOP_IMAGE", "a built desktop image (deploy/desktop-container/Dockerfile)"), timeout: 600_000 }, async (t) => {
  const suffix = randomBytes(4).toString("hex");
  const tenant = `desktop-test-${suffix}`;
  const [desktop, control] = [`desktop-test-${suffix}-a`, `desktop-test-${suffix}-b`];
  const token = randomBytes(32).toString("hex");
  const root = mkdtempSync(join(tmpdir(), "desktop-test-"));
  chmodSync(root, 0o755);
  const links = [];
  const reached = [];
  const host = createServer((socket) => (reached.push(socket.remoteAddress), socket.destroy()));
  await new Promise((r) => host.listen(0, "0.0.0.0", r));
  t.after(async () => {
    host.close();
    await docker("rm", "--force", desktop, control).catch(() => {});
    for (const close of links) close();
    rmSync(root, { recursive: true, force: true });
  });

  // What a desktop that was stopped would have left beside its document must not turn into a question.
  const locked = await up({ name: desktop, tenant, token, root, files: [...BESIDE, ["/data/documents/.~lock.sheet.ods#", ",desktop,000000000000,01.01.2026 00:00,file:///tmp/profile;"]] });
  links.push(locked.close);

  const call = async (method, path, body, as = token) => {
    const answer = await locked.call(method, path, { body: body === undefined ? undefined : JSON.stringify(body), as });
    return { status: answer.status, body: JSON.parse(answer.bytes) };
  };
  /** The saved document's XML, or "" while it is half written. */
  const saved = async (from) => {
    const answer = await from.call("GET", "/document?name=sheet.ods");
    try {
      return unzip(answer.bytes, "content.xml");
    } catch {
      return "";
    }
  };
  const data = async (method, path, body) => {
    const answer = await call(method, path, body);
    assert.equal(answer.status, 200, `${method} ${path}: ${JSON.stringify(answer.body).slice(0, 600)}`);
    return answer.body.data;
  };
  const act = async (path, body) => {
    const [result] = (await data("POST", path, body)).results;
    assert.equal(result.execution.status, "dispatched", JSON.stringify(result));
  };

  await t.test("a call with no bearer or a wrong one is refused, a route outside the list is 404, health says ready and nothing else, and a second document is refused", async () => {
    assert.deepEqual((await call("GET", "/health", undefined, "")), { status: 200, body: { ok: true } });
    assert.equal((await call("GET", "/accessibility/windows", undefined, "")).status, 401);
    assert.equal((await call("GET", "/accessibility/windows", undefined, randomBytes(32).toString("hex"))).status, 401);
    for (const path of ["/debug/inputConfig", "/accessibility/diagnostics", "/openapi.json"]) assert.equal((await call("GET", path)).status, 404, path);
    assert.equal((await locked.call("PUT", "/document?app=calc")).status, 409);
  });

  await t.test("no TCP port listens beyond loopback, the root is read-only and neither app is handed the bearer", async () => {
    const listening = await evaluate(
      desktop,
      "['tcp','tcp6'].flatMap((f) => fs.readFileSync('/proc/net/' + f, 'utf8').trim().split('\\n').slice(1)).map((l) => l.trim().split(/\\s+/)).filter((c) => c[3] === '0A' && !/^(0100007F|0B00007F|00000000000000000000000001000000):/.test(c[1])).map((c) => parseInt(c[1].split(':')[1], 16)).join()",
    );
    assert.equal(listening, "");
    for (const path of ["/opt/desktop/x", "/usr/x", "/etc/x", "/run/desktop/x", "/var/tmp/x"]) {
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
      content = await saved(locked);
    }
    const cell = /<table:table-cell ([^>]*)><text:p>typed in the desktop<\/text:p>/.exec(content);
    assert.ok(cell, `the saved file holds the text in a cell: ${content.slice(-600)}`);
    // A cell's style is its own, or the one its column gives its cells, which is where LibreOffice puts a style that reaches the whole column.
    const style = (/table:style-name="([^"]+)"/.exec(cell[1]) ?? /table:default-cell-style-name="([^"]+)"/.exec(content))?.[1];
    assert.match(content, new RegExp(`<style:style style:name="${style}"[^>]*><style:text-properties[^>]*fo:font-weight="bold"`), "and the button that was pressed made it bold");
  });

  await t.test("the document's macro did not run, although the user profile asked for every macro to", async () => {
    assert.equal((await locked.call("GET", `/document?name=${MARKER}`)).status, 404);
  });

  await t.test("the other file's text was pulled in by no reference, DDE formula or linked sheet", async () => {
    const content = await saved(locked);
    assert.match(content, /other\.ods/, "the saved file still holds the links");
    assert.ok(!content.includes(SECRET), content.slice(-1500));
  });

  t.diagnostic(`waiting for its document ${locked.waitingMs} ms after docker run, ready ${locked.readyMs} ms; memory peak ${Math.round(Number(await evaluate(desktop, "fs.readFileSync('/sys/fs/cgroup/memory.peak', 'utf8').trim()")) / 1024 ** 2)} MiB`);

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
    const open = await up({ name: control, tenant, token, root, files: BESIDE, extra: [`${registry}:/usr/lib/libreoffice/share/registry/zz-lockdown.xcd:ro`] });
    links.push(open.close);
    let ran = 404;
    for (let i = 0; i < 100 && ran !== 200; i++) {
      await sleep(100);
      ran = (await open.call("GET", `/document?name=${MARKER}`)).status;
    }
    assert.equal(ran, 200);
    // Typed into A1 so that there is something to save.
    for (const keys of ["x", "Return", "ctrl+s"]) await x11(control, KEY, keys);
    /** Which of the three ways left the other file's text in the saved document. */
    const pulled = (content) => {
      const cell = (formula) => new RegExp(`table:formula="of:=${formula}[^>]*><text:p>${SECRET}</text:p>`).test(content);
      const linked = /<table:table table:name="Linked".*?<\/table:table>/s.exec(content)?.[0].includes(SECRET);
      return { reference: cell("\\["), dde: cell("DDE"), linked };
    };
    let found = {};
    for (let i = 0; i < 100 && !Object.values(found).includes(true); i++) {
      await sleep(100);
      found = pulled(await saved(open));
    }
    assert.deepEqual(found, { reference: true, dde: true, linked: true });
  });

  await t.test("a part it needs dying ends the container and says which", async () => {
    // The container may end before this exec has returned, which then fails: only how it ended is asked.
    await evaluate(control, "for (const p of fs.readdirSync('/proc')) try { if (fs.readFileSync(`/proc/${p}/cmdline`, 'utf8').startsWith('openbox')) process.kill(Number(p), 'SIGKILL') } catch {}").catch(() => {});
    assert.equal(await docker("wait", control), "1");
    assert.match((await run("docker", ["logs", "--tail", "20", control])).stderr, /desktop: the window manager exited/);
    await docker("rm", control);
  });

  /** Opens the deck, takes what `answer` does about its question, adds a slide so that there is something to save, and says whether what was saved holds the other deck's text. */
  async function deckPullsIn(name, { extra = [], answer = async () => {} } = {}) {
    const open = await up({ name, tenant, token, root, files: [OTHER_DECK], extra, document: DECK });
    links.push(open.close);
    await answer(name);
    const content = async () => {
      try {
        return unzip((await open.call("GET", "/document?name=deck.odp")).bytes, "content.xml");
      } catch {
        return ""; // half written
      }
    };
    const pages = (xml) => xml.match(/<draw:page /g)?.length ?? 0;
    // Longer than a linked slide takes to be pulled in.
    await sleep(2000);
    for (const keys of ["ctrl+m", "ctrl+s"]) await x11(name, KEY, keys);
    let saved = await content();
    for (let i = 0; i < 100 && pages(saved) < 3; i++) {
      await sleep(100);
      saved = await content();
    }
    assert.equal(pages(saved), 3, "the saved deck has the added slide");
    assert.match(saved, /other\.odp/, "and still holds the link");
    open.close();
    return saved.includes(SECRET);
  }

  await t.test("an Impress deck's linked slide is not fetched: its question is answered no, and the default answer would have fetched it", async () => {
    assert.equal(await deckPullsIn(desktop), false);
    assert.match((await run("docker", ["logs", desktop])).stderr, /desktop: the question about updating links was answered no/);
    await docker("rm", "--force", desktop);
    // The same desktop with a watcher that leaves the question alone, and Enter on it: what the check above would see without the answer.
    const watcher = join(root, "watch.py");
    const source = readFileSync(new URL("./watch.py", import.meta.url), "utf8");
    assert.match(source, /^ {8}refuse_links\(\)$/m);
    writeFileSync(watcher, source.replace(/^ {8}refuse_links\(\)$/m, "        pass"));
    chmodSync(watcher, 0o644);
    assert.equal(await deckPullsIn(control, { extra: [`${watcher}:/opt/desktop/watch.py:ro`], answer: (name) => x11(name, KEY, "Return") }), true);
  });
});
