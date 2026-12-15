// The browser mount's file tools against a fake Chrome profile (real WebSocket page sockets) and a fake workspace: what is read out of the profile, what is sent on, and what the model is told.
import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { createServer } from "node:http";
import { createWorkspaceClient, nameForDownload, nameForPage, workspaceTools } from "./workspace-tools.mjs";
import { fakeJpeg, startFakeProfile } from "./fake-profile.fixture.mjs";
import { jpegInfo, pdfFromJpegs } from "./image-pdf.mjs";
import { refusedHost } from "./host-class.mjs";

const PAGE = { id: "AAAAAAAA11111111", url: "https://billing.example.com/invoices", title: "Invoices" };
const INVOICE_URL = "https://billing.example.com/invoices/2026-11.pdf";
// 300 KB of "PDF": past the 40 KB an evaluate_script result carries.
const INVOICE = Buffer.concat([Buffer.from("%PDF-1.4\n"), Buffer.from(Array.from({ length: 300_000 }, (_, i) => (i * 31) % 251))]);
const sha = (buffer) => createHash("sha256").update(buffer).digest("hex");

/** A workspace service that keeps what it is sent and answers like the real one (`save.mjs`): the path as sent, the bytes' size and hash. */
async function fakeWorkspace({ answer } = {}) {
  const seen = [];
  const server = createServer((req, res) => {
    const chunks = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", () => {
      const body = Buffer.concat(chunks);
      const url = new URL(req.url, "http://x");
      seen.push({ method: req.method, path: url.pathname, query: Object.fromEntries(url.searchParams), headers: req.headers, body });
      const refused = answer?.(url);
      res.writeHead(refused?.status ?? 200, { "content-type": "application/json" });
      res.end(JSON.stringify(refused?.body ?? { ok: true, path: url.searchParams.get("path"), size: body.length, type: body.subarray(0, 4).toString() === "%PDF" ? "application/pdf" : "text/html", sha256: sha(body) }));
    });
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  return { seen, url: `http://127.0.0.1:${server.address().port}`, close: () => server.close() };
}

async function setup(t, { profile = {}, workspace = {}, token = "front-bearer" } = {}) {
  const chrome = await startFakeProfile({ pages: [PAGE], resources: { [INVOICE_URL]: { body: INVOICE, cookie: "sid=abc" } }, cookies: ["sid=abc"], front: token ? { token } : null, ...profile });
  const ws = await fakeWorkspace(workspace);
  t.after(async () => {
    await chrome.close();
    ws.close();
  });
  const env = { BROWSER_WORKSPACE_URL: ws.url, BROWSER_WORKSPACE_KEY: "workspace-bearer", BROWSER_WORKSPACE_MOUNT: "browser-studio", ...(token ? { BROWSER_TOKEN: token } : {}) };
  return { chrome, ws, client: createWorkspaceClient({ env, cdpUrl: chrome.url }) };
}

const IDENTITY = "v1.head-signed";

test("a URL is fetched with the profile's cookie and saved byte-identical, and the answer holds no bytes", async (t) => {
  const { client, ws, chrome } = await setup(t);
  const out = await client.call("save_url_to_workspace", { url: INVOICE_URL, path: "invoices/2026-11/wix.pdf" }, { identity: IDENTITY });
  assert.equal(out.isError, false, out.text);
  assert.equal(ws.seen.length, 1);
  const [request] = ws.seen;
  assert.deepEqual(request.body, INVOICE, "the workspace received exactly what the profile's session was given");
  assert.equal(request.method, "POST");
  assert.equal(request.path, "/v1/save");
  assert.deepEqual([request.query.path, request.query.mount, request.query.overwrite], ["invoices/2026-11/wix.pdf", "browser-studio", undefined]);
  assert.equal(request.headers["x-vera-identity"], IDENTITY);
  assert.equal(request.headers.authorization, "Bearer workspace-bearer");
  const answer = JSON.parse(out.text);
  assert.deepEqual(answer.saved, { ok: true, path: "invoices/2026-11/wix.pdf", size: INVOICE.length, type: "application/pdf", sha256: sha(INVOICE) });
  assert.equal(answer.via, "browser session");
  assert.ok(out.text.length < 600, "a few lines of facts, not the file");
  assert.equal(out.text.includes(INVOICE.subarray(100, 160).toString("base64")), false);
  assert.equal(chrome.openStreams(), 0, "the debugging stream is closed");
});

test("without the profile's cookie the file is not served, and nothing is saved", async (t) => {
  const { client, ws } = await setup(t, { profile: { cookies: [] } });
  const out = await client.call("save_url_to_workspace", { url: INVOICE_URL, path: "a.pdf" }, { identity: IDENTITY });
  assert.equal(out.isError, true);
  assert.match(out.text, /HTTP 403/);
  assert.equal(ws.seen.length, 0);
});

test("a container browser's front: the page socket is on its raw door, with the bearer", async (t) => {
  const { client, chrome, ws } = await setup(t);
  const out = await client.call("save_url_to_workspace", { url: INVOICE_URL, path: "a.pdf" }, { identity: IDENTITY });
  assert.equal(out.isError, false, out.text);
  assert.deepEqual(chrome.upgrades.map((u) => [u.url, u.authorization]), [[`/cdp-raw/devtools/page/${PAGE.id}`, "Bearer front-bearer"]]);
  assert.deepEqual(ws.seen[0].body, INVOICE);
});

test("a front the mount holds no bearer for is not reached", async (t) => {
  const chrome = await startFakeProfile({ pages: [PAGE], front: { token: "front-bearer" } });
  t.after(() => chrome.close());
  const client = createWorkspaceClient({ env: { BROWSER_WORKSPACE_URL: "http://127.0.0.1:1", BROWSER_WORKSPACE_KEY: "k", BROWSER_WORKSPACE_MOUNT: "browser" }, cdpUrl: chrome.url });
  const out = await client.call("save_page_pdf_to_workspace", {}, { identity: IDENTITY });
  assert.equal(out.isError, true);
  assert.equal(chrome.upgrades.length, 0);
});

test("a printed page is a PDF and is saved under the title of the page", async (t) => {
  const { client, ws, chrome } = await setup(t);
  const out = await client.call("save_page_pdf_to_workspace", {}, { identity: IDENTITY });
  assert.equal(out.isError, false, out.text);
  assert.equal(ws.seen[0].body.subarray(0, 4).toString(), "%PDF");
  assert.equal(ws.seen[0].query.path, "Invoices.pdf");
  assert.equal(JSON.parse(out.text).via, "print");
  assert.ok(!chrome.methods().includes("Page.captureScreenshot"), "Chrome printed it: no picture was taken");
});

/** The gate the shim gives a picture: the front is held for the whole of it, and `reasons` are what `clear` answers, one per ask (then clear). */
function gate(...reasons) {
  const g = { held: 0, released: 0, asked: 0, hold: async () => (g.held++, () => g.released++), clear: async () => reasons[g.asked++] ?? null };
  return g;
}

test("a Chrome that cannot print gives pictures in a PDF, cut to pages, taken with the front held and only when the screen is nobody's", async (t) => {
  const { client, ws, chrome } = await setup(t, { profile: { printable: false, content: { width: 800, height: 2500 } } });
  const held = gate("a person holds the screen");
  const refused = await client.call("save_page_pdf_to_workspace", {}, { identity: IDENTITY, picture: held });
  assert.equal(refused.isError, true);
  assert.match(refused.text, /not implemented.*a person holds the screen/);
  assert.deepEqual([held.held, held.released], [1, 1], "the front is let go whatever happened");
  assert.equal(ws.seen.length, 0);
  assert.ok(!chrome.methods().includes("Page.captureScreenshot"));
  // No gate, no picture: nothing says the screen is nobody's.
  assert.match((await client.call("save_page_pdf_to_workspace", {}, { identity: IDENTITY })).text, /nothing says nobody holds the screen/);

  const open = gate();
  const out = await client.call("save_page_pdf_to_workspace", { path: "receipt.pdf" }, { identity: IDENTITY, picture: open });
  assert.equal(out.isError, false, out.text);
  const pdf = ws.seen[0].body;
  assert.equal(pdf.subarray(0, 5).toString(), "%PDF-");
  assert.match(pdf.toString("latin1"), /\/Count 3 /, "2500 px at A4 proportions (1131 px a page) is three pages");
  assert.equal(JSON.parse(out.text).via, "pictures");
  assert.ok(chrome.methods().indexOf("Page.bringToFront") < chrome.methods().indexOf("Page.captureScreenshot"));
  assert.deepEqual([open.held, open.released, open.asked], [1, 1, 2], "asked before the first shot and again after the last");
});

test("a picture is not taken of a page whose password field holds a value or that is a bot challenge, and not kept when that, a handoff or a typed password turns up meanwhile", async (t) => {
  const printless = { printable: false };
  const cases = [
    ["a password in the page before the shots", { ...printless, probes: [{ passwordFilled: true }] }, gate(), /password field of the page holds a value/, false],
    ["a bot challenge before the shots", { ...printless, probes: [{ text: "Verify you are human. Checking your browser before accessing", title: "Just a moment..." }] }, gate(), /bot challenge/, false],
    ["a page that cannot be read", { ...printless, probes: [{ text: undefined }] }, gate(), /could not be read/, false],
    ["a password typed during the shots", { ...printless, probes: [{}, { passwordFilled: true }] }, gate(), /holds a value.*dropped/, true],
    ["a handoff that opened during the shots", printless, gate(null, "a person holds the screen"), /a person holds the screen.*dropped/, true],
    ["a typed password held during the shots", printless, gate(null, "a password is held or being asked for"), /password is held.*dropped/, true],
  ];
  for (const [label, profile, picture, why, shot] of cases) {
    const { client, ws, chrome } = await setup(t, { profile });
    const out = await client.call("save_page_pdf_to_workspace", {}, { identity: IDENTITY, picture });
    assert.equal(out.isError, true, label);
    assert.match(out.text, why, label);
    assert.equal(ws.seen.length, 0, `${label}: nothing is uploaded`);
    assert.equal(chrome.methods().includes("Page.captureScreenshot"), shot, `${label}: pictures taken only where they were checked first`);
    assert.equal(picture.released, 1, `${label}: the front is let go`);
  }
});

test("an existing name is the workspace's to refuse, and its reason reaches the model", async (t) => {
  const { client } = await setup(t, { workspace: { answer: () => ({ status: 409, body: { ok: false, error: "a.pdf already exists: save under another name, or say overwrite to replace it" } }) } });
  const out = await client.call("save_url_to_workspace", { url: INVOICE_URL, path: "a.pdf" }, { identity: IDENTITY });
  assert.equal(out.isError, true);
  assert.match(out.text, /\(409\).*already exists/);
});

test("overwrite is passed on, and the name of a download comes from the response", async (t) => {
  const { client, ws } = await setup(t, { profile: { resources: { [INVOICE_URL]: { body: INVOICE, headers: { "content-disposition": 'attachment; filename="Wix invoice 11.pdf"' } } } } });
  await client.call("save_url_to_workspace", { url: INVOICE_URL, overwrite: true }, { identity: IDENTITY });
  assert.deepEqual([ws.seen[0].query.path, ws.seen[0].query.overwrite], ["Wix invoice 11.pdf", "1"]);
  assert.equal(nameForDownload("https://x.test/a/b/report", { "Content-Type": "application/pdf; charset=binary" }), "report.pdf");
  assert.equal(nameForDownload("https://x.test/", {}), "download");
  assert.equal(nameForDownload("https://x.test/f", { "content-disposition": "attachment; filename*=UTF-8''Fattura%20n%C2%B01.pdf" }), "Fattura n°1.pdf");
  assert.equal(nameForPage({ title: "  Receipt   #4 ", url: "https://x.test/" }), "Receipt #4.pdf");
  assert.equal(nameForPage({ title: "", url: "https://shop.example/x" }), "shop.example.pdf");
  assert.equal(nameForPage({ title: "../../etc/Receipt \\ 4/5", url: "https://x.test/" }), ".._.._etc_Receipt _ 4_5.pdf", "a title cannot make folders");
});

test("several open pages: a PDF needs the page named, a URL does not, and an address shows without its query", async (t) => {
  const second = { id: "BBBBBBBB22222222", url: "https://other.example.com/receipt?token=secret#frag", title: "Receipt" };
  const { client, ws } = await setup(t, { profile: { pages: [PAGE, second] } });
  const unnamed = await client.call("save_page_pdf_to_workspace", {}, { identity: IDENTITY });
  assert.equal(unnamed.isError, true);
  assert.match(unnamed.text, /https:\/\/other\.example\.com\/receipt/);
  assert.doesNotMatch(unnamed.text, /secret|frag/);
  const named = await client.call("save_page_pdf_to_workspace", { pageUrl: "https://other.example.com/" }, { identity: IDENTITY });
  assert.equal(named.isError, false, named.text);
  assert.equal(ws.seen[0].query.path, "Receipt.pdf");
  const byUrl = await client.call("save_url_to_workspace", { url: INVOICE_URL, path: "x.pdf" }, { identity: IDENTITY });
  assert.equal(byUrl.isError, false, byUrl.text);
});

test("no argument can name a profile, a voice or a person, and no identity means no save", async (t) => {
  const { client, ws } = await setup(t);
  for (const extra of [{ profile: "main" }, { voice: "chat" }, { userId: "u2" }, { mount: "browser" }]) {
    const out = await client.call("save_url_to_workspace", { url: INVOICE_URL, path: "a.pdf", ...extra }, { identity: IDENTITY });
    assert.equal(out.isError, true);
    assert.match(out.text, /unknown argument/);
  }
  for (const identity of [null, "", undefined]) {
    const out = await client.call("save_url_to_workspace", { url: INVOICE_URL, path: "a.pdf" }, { identity });
    assert.equal(out.isError, true);
    assert.match(out.text, /could not tell whose chat/);
  }
  const bare = createWorkspaceClient({ env: {}, cdpUrl: "http://127.0.0.1:1" });
  assert.match((await bare.call("save_url_to_workspace", { url: INVOICE_URL }, { identity: IDENTITY })).text, /not set up/);
  assert.equal(ws.seen.length, 0);
});

test("an address that is not a plain http(s) address is refused before the browser is asked", async (t) => {
  const { client, chrome } = await setup(t);
  for (const url of ["file:///etc/passwd", "javascript:alert(1)", "data:text/plain,hi", "https://user:pw@example.com/a.pdf", "not a url"]) {
    const out = await client.call("save_url_to_workspace", { url }, { identity: IDENTITY });
    assert.equal(out.isError, true, url);
  }
  assert.equal(chrome.commands.length, 0);
});

test("an address on this machine or its network is refused by the host it parses to, before the browser is asked, and so is a Chrome with no egress filter", async (t) => {
  const { client, chrome } = await setup(t);
  for (const url of [
    "http://127.0.0.1/a.pdf", "http://127.0.0.1:8321/browser-gate", "http://localhost/a.pdf", "http://2130706433/a.pdf", "http://0x7f.1/a.pdf", "http://[::1]/a.pdf", "http://[::ffff:127.0.0.1]/a.pdf",
    "http://169.254.169.254/latest/meta-data/", "http://10.0.0.5/a.pdf", "http://192.168.1.1/a.pdf", "http://100.64.0.1/a.pdf", "http://[fd00::1]/a.pdf", "http://workspace/a.pdf", "http://printer.local/a.pdf", "http://db.internal/a.pdf",
  ]) {
    const out = await client.call("save_url_to_workspace", { url, path: "a.pdf" }, { identity: IDENTITY });
    assert.equal(out.isError, true, url);
    assert.match(out.text, /not a file to fetch/, url);
  }
  assert.equal(chrome.commands.length, 0, "the browser was asked for none of them");
  // A devbox Chrome has no proxy to keep a redirect off internal addresses, and Chrome tells nothing of a redirect it follows.
  const devbox = await setup(t, { token: null });
  const out = await devbox.client.call("save_url_to_workspace", { url: INVOICE_URL, path: "a.pdf" }, { identity: IDENTITY });
  assert.equal(out.isError, true);
  assert.match(out.text, /not behind the browser container's egress filter/);
  assert.equal(devbox.chrome.commands.length, 0);
  assert.equal((await devbox.client.call("save_page_pdf_to_workspace", {}, { identity: IDENTITY })).isError, false, "printing a page needs no network");
});

test("only a public name or address is a host a file may come from", () => {
  for (const host of ["example.com", "billing.example.com", "billing.example.com.", "8.8.8.8", "172.32.0.1", "[2606:4700::1111]", "xn--bcher-kva.example"]) assert.equal(refusedHost(host), null, host);
  for (const host of ["127.0.0.1", "0.0.0.0", "10.1.2.3", "172.16.0.1", "172.31.255.255", "192.168.0.1", "169.254.1.1", "100.127.0.1", "224.0.0.1", "255.255.255.255", "::1", "::", "[::1]", "fe80::1", "fc00::1", "ff02::1", "::ffff:7f00:1", "::ffff:10.0.0.1", "64:ff9b::a00:1", "2002:7f00:1::1", "localhost", "a.localhost", "intranet", "x.local", "x.internal", "x.home.arpa", "svc.docker", ""]) assert.notEqual(refusedHost(host), null, host);
});

test("a file over the 25 MiB cap is refused while it is read, not saved", async (t) => {
  const big = { body: Buffer.alloc(25 * 1024 * 1024 + 1, 1) };
  const { client, ws } = await setup(t, { profile: { resources: { [INVOICE_URL]: big } } });
  const out = await client.call("save_url_to_workspace", { url: INVOICE_URL, path: "big.pdf" }, { identity: IDENTITY });
  assert.equal(out.isError, true);
  assert.match(out.text, /over the 26214400 byte cap/);
  assert.equal(ws.seen.length, 0);
});

test("both tools are listed with no way to pass bytes in or ask for them back", () => {
  const tools = workspaceTools();
  assert.deepEqual(tools.map((tool) => tool.name), ["save_url_to_workspace", "save_page_pdf_to_workspace"]);
  for (const tool of tools) assert.equal(tool.inputSchema.additionalProperties, false);
  assert.deepEqual(Object.keys(tools[0].inputSchema.properties), ["url", "path", "overwrite", "pageUrl"]);
});

test("the PDF of pictures is a well-formed file whose cross-reference table points at its objects", () => {
  const pdf = pdfFromJpegs([fakeJpeg(800, 1131), fakeJpeg(800, 400)]);
  const text = pdf.toString("latin1");
  assert.match(text, /^%PDF-1\.4/);
  assert.match(text, /\/Count 2 /);
  assert.match(text, /\/MediaBox \[0 0 600 848\.25\]/);
  const xref = text.lastIndexOf("\nxref\n") + 1;
  const table = text.slice(xref).split("\n");
  const size = Number(/\/Size (\d+)/.exec(text)[1]);
  assert.equal(size, 9);
  for (let id = 1; id < size; id++) {
    const offset = Number(table[2 + id].slice(0, 10));
    assert.equal(text.slice(offset, offset + `${id} 0 obj`.length), `${id} 0 obj`, `object ${id}`);
  }
  assert.equal(Number(/startxref\n(\d+)/.exec(text)[1]), xref);
  assert.deepEqual(jpegInfo(fakeJpeg(800, 400)), { width: 800, height: 400, components: 3 });
  assert.equal(jpegInfo(Buffer.from("<html>")), null);
  assert.throws(() => pdfFromJpegs([Buffer.from("not a jpeg")]), /not a JPEG/);
});
