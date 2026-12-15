// A browser mount that saves files into the person's workspace. A real shim process in front of a fake browser server and a fake Chrome profile, the real workspace store and its real save door
// behind real HTTP, and the head played by the test: it signs the identity the head would sign (the person, the voice of the calling agent, the workspace audience) and puts it in the call's `_meta`.
// What is asserted is what comes out: the bytes in the voice's folder, and what the model is told.
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { createServer } from "node:http";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { signIdentity } from "../src/secrets/identity.mjs";
import { IDENTITY_KEY_FILE_ENV } from "../src/secrets/identity-key.mjs";
import { serviceAccess } from "../src/tenant/service-access.mjs";
import { serveMcp } from "../src/services/skills/mcp-http.mjs";
import { createWorkspace } from "../src/services/workspace/workspace.mjs";
import { createTools } from "../src/services/workspace/tools.mjs";
import { createSaveHandler } from "../src/services/workspace/save.mjs";
import { onLines } from "./lines.mjs";
import { startFakeProfile } from "./fake-profile.fixture.mjs";

const SHIM = join(dirname(fileURLToPath(import.meta.url)), "mcp-shim.mjs");
const KEY = "k".repeat(64);
const BEARER = "workspace-bearer-for-the-shim";
const FRONT = "container-front-bearer";
const INVOICE_URL = "https://ads.example.com/billing/documents/2026-11.pdf";
// 300 KB: the page's own export, past the 40 KB that left a browser profile through the model.
const INVOICE = Buffer.concat([Buffer.from("%PDF-1.4\n"), Buffer.from(Array.from({ length: 300_000 }, (_, i) => (i * 17 + 3) % 253))]);
const PAGE = { id: "AAAAAAAA11111111", url: "https://ads.example.com/billing", title: "Billing" };

const tenant = {
  access: { owner: "owner@example.com", ownerUserId: "uOwner", member: { grants: [] } },
  roles: [],
  inbox: { senders: [] },
  voices: [
    { id: "immobilsistem", servers: ["workspace", "browser-studio"] },
    { id: "chat", servers: ["workspace", "browser-studio", "browser-bob"] },
    { id: "plain", servers: ["browser-studio"] },
  ],
  servers: [{ name: "workspace" }, { name: "browser-studio" }, { name: "browser-bob", owner: "b@example.com" }],
};
const head = (voice, { uid = "uA", email = "a@example.com", aud = "workspace" } = {}) => ({ "vera/identity": signIdentity({ uid, email, aud, ...(voice ? { voice } : {}) }, KEY) });

// The browser server: lists one tool and reports what its environment holds.
const FAKE_BROWSER = `
process.stdin.on("data", (d) => { for (const l of String(d).split("\\n")) { if (!l.trim()) continue; const m = JSON.parse(l);
  if (m.id === undefined) continue;
  const result = m.method === "tools/list" ? { tools: [{ name: "list_pages", inputSchema: { type: "object", properties: {} } }] }
    : { content: [{ type: "text", text: JSON.stringify({ tool: m.params.name, meta: m.params._meta ?? null, env: Object.keys(process.env).filter((k) => /^BROWSER_WORKSPACE|^VERA_IDENTITY_KEY$/.test(k)) }) }] };
  process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: m.id, result }) + "\\n"); } });
`;

async function withShim(t, { mount = "browser-studio", profile = {}, flags = ["--workspace-tools"], env = {} } = {}, fn) {
  const dir = mkdtempSync(join(tmpdir(), "shim-workspace-"));
  const keyFile = join(dir, "identity.key");
  writeFileSync(keyFile, `${KEY}\n`);
  process.env[IDENTITY_KEY_FILE_ENV] = keyFile;
  const workspace = createWorkspace({ dir: join(dir, "data") });
  const access = serviceAccess({ aud: "workspace", tenant, tenantId: "t" });
  const tools = createTools({ workspace, authorize: access.authorize, authorizeFiles: serviceAccess({ aud: "workspace-files", tenant, tenantId: "t" }).authorize });
  const service = serveMcp({ port: 0, token: BEARER, serverName: "workspace", tools: tools.definitions, call: tools.call, http: createSaveHandler({ workspace, authorize: access.authorize, tenant: () => tenant }) });
  await new Promise((r) => service.once("listening", r));
  const chrome = await startFakeProfile({ pages: [PAGE], resources: { [INVOICE_URL]: { body: INVOICE, cookie: "sid=abc" } }, cookies: ["sid=abc"], front: { token: FRONT }, ...profile });
  // The escalation service's two routes the shim asks: the broker (is the profile up) and the control check (does a person hold the screen).
  const gate = createServer((req, res) => {
    req.resume();
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify(req.url.endsWith("/control") ? { allowed: true, verified: true } : { ok: true }));
  });
  await new Promise((r) => gate.listen(0, "127.0.0.1", r));
  const shim = spawn(process.execPath, [SHIM, ...flags, "--", process.execPath, "-e", FAKE_BROWSER, "--", "--browserUrl", chrome.url], {
    env: {
      ...process.env,
      BROWSER_GATE_URL: `http://127.0.0.1:${gate.address().port}/browser-gate`,
      BROWSER_BROKER_URL: `http://127.0.0.1:${gate.address().port}/ensure`,
      BROWSER_INITIATOR: "person",
      BROWSER_WORKSPACE_URL: `http://127.0.0.1:${service.address().port}`,
      BROWSER_WORKSPACE_KEY: BEARER,
      BROWSER_WORKSPACE_MOUNT: mount,
      BROWSER_TOKEN: FRONT,
      ...env,
    },
    stdio: ["pipe", "pipe", "ignore"],
  });
  const replies = new Map();
  onLines(shim.stdout, (line) => {
    const msg = JSON.parse(line);
    if (msg.id !== undefined) replies.set(msg.id, msg);
  });
  t.after(async () => {
    shim.kill();
    service.close();
    service.closeAllConnections();
    gate.close();
    await chrome.close();
    delete process.env[IDENTITY_KEY_FILE_ENV];
    rmSync(dir, { recursive: true, force: true });
  });
  let seq = 1;
  const ask = async (method, params) => {
    const id = seq++;
    shim.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`);
    const deadline = Date.now() + 15_000;
    while (!replies.has(id)) {
      if (Date.now() > deadline) throw new Error(`no reply to ${method}`);
      await new Promise((r) => setTimeout(r, 25));
    }
    return replies.get(id).result;
  };
  await ask("initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "t", version: "1" } });
  const filesOf = (uid, voice) => join(dir, "data", "people", `u-${uid}`, "files", voice);
  return fn({ ask, chrome, filesOf, gatePort: gate.address().port });
}

const textOf = (result) => result.content.map((c) => c.text).join("\n");
const save = (ask, args, meta, name = "save_url_to_workspace") => ask("tools/call", { name, arguments: args, ...(meta ? { _meta: meta } : {}) });

test("a PDF fetched with the page's cookie is saved byte-identical into the voice's folder, and the model reads only facts", async (t) => {
  await withShim(t, {}, async ({ ask, filesOf, chrome }) => {
    const out = await save(ask, { url: INVOICE_URL, path: "invoices/2026-11/google-ads.pdf" }, head("immobilsistem"));
    assert.equal(out.isError, false, textOf(out));
    assert.deepEqual(readFileSync(join(filesOf("uA", "immobilsistem"), "invoices/2026-11/google-ads.pdf")), INVOICE);
    const answer = JSON.parse(textOf(out));
    assert.deepEqual(answer.saved, { ok: true, path: "invoices/2026-11/google-ads.pdf", size: INVOICE.length, type: "application/pdf", sha256: createHash("sha256").update(INVOICE).digest("hex") });
    // Nothing of the file is in what the model gets: not base64, not a fragment of it, and the whole answer is small.
    const wire = JSON.stringify(out);
    assert.ok(wire.length < 800, `${wire.length} bytes`);
    assert.equal(wire.includes(INVOICE.subarray(1000, 1090).toString("base64")), false);
    assert.equal(/[A-Za-z0-9+/]{200,}/.test(wire), false, "no run of base64");
    assert.ok(chrome.methods().includes("Network.loadNetworkResource"));
  });
});

test("a printed page is a PDF in the folder, whether Chrome prints it or only takes pictures", async (t) => {
  await withShim(t, {}, async ({ ask, filesOf }) => {
    const out = await save(ask, { path: "receipts/squarespace.pdf" }, head("immobilsistem"), "save_page_pdf_to_workspace");
    assert.equal(out.isError, false, textOf(out));
    assert.equal(readFileSync(join(filesOf("uA", "immobilsistem"), "receipts/squarespace.pdf")).subarray(0, 4).toString(), "%PDF");
    assert.equal(JSON.parse(textOf(out)).via, "print");
  });
  await withShim(t, { profile: { printable: false } }, async ({ ask, filesOf }) => {
    const out = await save(ask, { path: "receipt.pdf" }, head("immobilsistem"), "save_page_pdf_to_workspace");
    assert.equal(out.isError, false, textOf(out));
    assert.equal(readFileSync(join(filesOf("uA", "immobilsistem"), "receipt.pdf")).subarray(0, 5).toString(), "%PDF-");
    assert.equal(JSON.parse(textOf(out)).via, "pictures");
  });
});

test("another person's profile is refused, and so is a voice that does not mount the workspace", async (t) => {
  await withShim(t, { mount: "browser-bob" }, async ({ ask, filesOf }) => {
    const out = await save(ask, { url: INVOICE_URL, path: "a.pdf" }, head("chat"));
    assert.equal(out.isError, true);
    assert.match(textOf(out), /\(403\).*not this person's/);
    assert.equal(existsSync(filesOf("uA", "chat")), false);
    const bobs = await save(ask, { url: INVOICE_URL, path: "a.pdf" }, head("chat", { uid: "uB", email: "b@example.com" }));
    assert.equal(bobs.isError, false, textOf(bobs));
  });
  await withShim(t, {}, async ({ ask, filesOf }) => {
    const out = await save(ask, { url: INVOICE_URL, path: "a.pdf" }, head("plain"));
    assert.equal(out.isError, true);
    assert.match(textOf(out), /\(403\).*does not mount the workspace/);
    assert.equal(existsSync(filesOf("uA", "plain")), false);
  });
});

test("a call the head did not sign for a voice saves nothing: no identity, no voice, another audience", async (t) => {
  await withShim(t, {}, async ({ ask, filesOf }) => {
    assert.match(textOf(await save(ask, { url: INVOICE_URL, path: "a.pdf" })), /could not tell whose chat/);
    assert.match(textOf(await save(ask, { url: INVOICE_URL, path: "a.pdf" }, head(undefined))), /\(403\).*names no voice/);
    assert.match(textOf(await save(ask, { url: INVOICE_URL, path: "a.pdf" }, head("immobilsistem", { aud: "workspace-files" }))), /\(401\)/);
    // The model cannot write the identity itself: `_meta` is the head's, and an argument of that name is just an unknown argument.
    const argument = await save(ask, { url: INVOICE_URL, path: "a.pdf", "vera/identity": head("immobilsistem")["vera/identity"] });
    assert.equal(argument.isError, true);
    assert.equal(existsSync(filesOf("uA", "immobilsistem")), false);
  });
});

test("an existing name is not overwritten silently", async (t) => {
  await withShim(t, {}, async ({ ask, filesOf }) => {
    const first = await save(ask, { url: INVOICE_URL, path: "a.pdf" }, head("immobilsistem"));
    assert.equal(first.isError, false, textOf(first));
    const again = await save(ask, { url: INVOICE_URL, path: "a.pdf" }, head("immobilsistem"));
    assert.equal(again.isError, true);
    assert.match(textOf(again), /already exists/);
    const replaced = await save(ask, { url: INVOICE_URL, path: "a.pdf", overwrite: true }, head("immobilsistem"));
    assert.equal(replaced.isError, false, textOf(replaced));
    assert.deepEqual(readFileSync(join(filesOf("uA", "immobilsistem"), "a.pdf")), INVOICE);
  });
});

test("the tools exist only with --workspace-tools, the signed identity never reaches the browser server, and neither does the workspace's bearer", async (t) => {
  await withShim(t, { flags: [] }, async ({ ask }) => {
    assert.deepEqual((await ask("tools/list", {})).tools.map((tool) => tool.name), ["list_pages"]);
    const called = await ask("tools/call", { name: "save_url_to_workspace", arguments: { url: INVOICE_URL }, _meta: head("immobilsistem") });
    assert.equal(JSON.parse(textOf(called)).tool, "save_url_to_workspace", "without the flag the name is the browser server's to answer");
  });
  await withShim(t, {}, async ({ ask }) => {
    assert.deepEqual((await ask("tools/list", {})).tools.map((tool) => tool.name), ["list_pages", "save_url_to_workspace", "save_page_pdf_to_workspace"]);
    // An ordinary tool of the same mount, carrying the identity the head adds to every call of it: the browser server is handed the call without it.
    const seen = JSON.parse(textOf(await ask("tools/call", { name: "list_pages", arguments: {}, _meta: { ...head("immobilsistem"), "librechat/conversationId": "c1" } })));
    assert.equal(seen.meta["vera/identity"], undefined);
    assert.equal(seen.meta["librechat/conversationId"], "c1");
    assert.deepEqual(seen.env, [], "the browser server's environment holds neither the workspace address, its bearer nor an identity key");
  });
});

test("the guard's own services are not files to fetch", async (t) => {
  await withShim(t, {}, async ({ ask, chrome, gatePort }) => {
    const out = await save(ask, { url: `http://127.0.0.1:${gatePort}/browser-gate/health`, path: "a.pdf" }, head("immobilsistem"));
    assert.equal(out.isError, true);
    assert.match(textOf(out), /browser guard's own services/);
    assert.equal(chrome.commands.length, 0);
  });
});
