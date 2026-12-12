// LOR-637 follow-up: a page belongs to the person whose conversation created it. Reading, listing,
// writing, history and restore are scoped; another person's page is "no page with id" like one that never existed; a page with
// no stamp is the owner's.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { serveMcp } from "../skills/mcp-http.mjs";
import { IDENTITY_HEADER, signIdentity } from "../../secrets/identity.mjs";
import { IDENTITY_KEY_FILE_ENV } from "../../secrets/identity-key.mjs";
import { serviceAccess } from "../../tenant/service-access.mjs";
import { createPages, LIMITS } from "./pages.mjs";
import { createPageStore } from "./store.mjs";
import { createTools } from "./tools.mjs";

const TOKEN = "test-token";
const KEY = "k".repeat(64);
const tenant = {
  access: { owner: "owner@example.com", ownerUserId: "uOwner", member: { grants: [] } },
  roles: [],
};
const idHeader = (uid, email, aud = "pages", key = KEY) => ({ [IDENTITY_HEADER]: signIdentity({ uid, email, aud }, key) });
const OWNER = idHeader("uOwner", "owner@example.com");
const A = idHeader("uA", "a@example.com");
const B = idHeader("uB", "b@example.com");

async function start(t, { t: tn = tenant, seed } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "pages-multi-"));
  const keyFile = join(dir, "identity.key");
  writeFileSync(keyFile, `${KEY}\n`);
  process.env[IDENTITY_KEY_FILE_ENV] = keyFile;
  const file = join(dir, "pages.json");
  if (seed) writeFileSync(file, JSON.stringify({ version: 1, pages: seed }));
  const access = serviceAccess({ aud: "pages", tenant: tn, tenantId: "t" });
  const pages = createPages({ store: createPageStore(file), access });
  const tools = createTools({ pages, authorize: access.authorize });
  const server = serveMcp({ port: 0, token: TOKEN, serverName: "pages", tools: tools.definitions, call: tools.call });
  await new Promise((resolve) => (server.listening ? resolve() : server.once("listening", resolve)));
  t.after(() => {
    delete process.env[IDENTITY_KEY_FILE_ENV];
    server.close();
    rmSync(dir, { recursive: true, force: true });
  });
  const url = `http://127.0.0.1:${server.address().port}/mcp`;
  let id = 0;
  const post = (who, msg, session) =>
    fetch(url, { method: "POST", headers: { "content-type": "application/json", accept: "application/json, text/event-stream", authorization: `Bearer ${TOKEN}`, ...(who ?? {}), ...(session ? { "mcp-session-id": session } : {}) }, body: JSON.stringify(msg) });
  const init = await post(null, { jsonrpc: "2.0", id: ++id, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "t", version: "1" } } });
  const session = init.headers.get("mcp-session-id");
  /** A call as `who`: the identity header rides on every call, the way the head's transport signs it. */
  const call = async (who, name, args = {}) => {
    const res = await post(who, { jsonrpc: "2.0", id: ++id, method: "tools/call", params: { name, arguments: args } }, session);
    const { result } = await res.json();
    const text = result.content[0].text;
    return { isError: result.isError, text, json: result.isError ? null : JSON.parse(text) };
  };
  return { call, file, dir, pages };
}

test("each person lists, reads and searches only their own pages", async (t) => {
  const s = await start(t);
  const mineA = (await s.call(A, "page_create", { title: "A's plan", content: "secret of A" })).json;
  await s.call(B, "page_create", { title: "B's plan", content: "secret of B" });
  assert.deepEqual((await s.call(A, "page_list")).json.pages.map((p) => p.title), ["A's plan"]);
  assert.deepEqual((await s.call(B, "page_list")).json.pages.map((p) => p.title), ["B's plan"]);
  assert.equal((await s.call(B, "page_list", { query: "secret of A" })).json.total, 0, "a search does not reach another person's text");
  assert.equal((await s.call(A, "page_read", { id: mineA.id })).json.content, "secret of A");
  assert.equal(JSON.stringify(mineA).includes("userId"), false, "the stamp is not shown");
});

test("B cannot read, edit, delete, restore or see the history of A's page, and gets the answer an unknown id gets", async (t) => {
  const s = await start(t);
  const made = (await s.call(A, "page_create", { title: "Draft", content: "v1" })).json;
  await s.call(A, "page_edit", { id: made.id, baseRevision: 1, content: "v2" });
  const unknown = "0".repeat(16);
  const calls = [
    ["page_read", { id: made.id }, { id: unknown }],
    ["page_edit", { id: made.id, baseRevision: 2, content: "stolen" }, { id: unknown, baseRevision: 2, content: "stolen" }],
    ["page_delete", { id: made.id, baseRevision: 2 }, { id: unknown, baseRevision: 2 }],
    ["page_history", { id: made.id }, { id: unknown }],
    ["page_history", { id: made.id, revision: 1 }, { id: unknown, revision: 1 }],
    ["page_restore", { id: made.id, revision: 1, baseRevision: 2 }, { id: unknown, revision: 1, baseRevision: 2 }],
    ["page_create", { title: "Child", parentId: made.id }, { title: "Child", parentId: unknown }],
  ];
  for (const [name, theirs, missing] of calls) {
    const a = await s.call(B, name, theirs);
    const b = await s.call(B, name, missing);
    assert.equal(a.isError, true, name);
    assert.equal(a.text.replaceAll(made.id, "ID"), b.text.replaceAll(unknown, "ID"), `${name} answers like an unknown id`);
  }
  const still = (await s.call(A, "page_read", { id: made.id })).json;
  assert.deepEqual([still.content, still.revision], ["v2", 2], "A's page is untouched");
  assert.equal((await s.call(A, "page_restore", { id: made.id, revision: 1, baseRevision: 2 })).json.revision, 3);
  assert.equal((await s.call(A, "page_delete", { id: made.id, baseRevision: 3 })).isError, false);
});

test("the version check still holds for the person: a stale edit is a conflict, not a refusal of identity", async (t) => {
  const s = await start(t);
  const made = (await s.call(A, "page_create", { title: "Draft", content: "x" })).json;
  await s.call(A, "page_edit", { id: made.id, baseRevision: 1, content: "y" });
  const stale = await s.call(A, "page_edit", { id: made.id, baseRevision: 1, content: "z" });
  assert.match(stale.text, /conflict/);
});

test("a page is stamped with the signed identity, and no argument can name another user", async (t) => {
  const s = await start(t);
  const made = (await s.call(A, "page_create", { title: "Mine" })).json;
  const stored = JSON.parse(readFileSync(s.file, "utf8")).pages;
  assert.equal(stored.find((p) => p.id === made.id).userId, "uA");
  const forged = await s.call(A, "page_create", { title: "Theirs", userId: "uB" });
  assert.equal(forged.isError, true);
  assert.match(forged.text, /unknown argument/);
  assert.equal(JSON.parse(readFileSync(s.file, "utf8")).pages.length, 1);
});

test("a parent has to be the person's own page", async (t) => {
  const s = await start(t);
  const theirs = (await s.call(A, "page_create", { title: "Root" })).json;
  assert.equal((await s.call(B, "page_create", { title: "Under", parentId: theirs.id })).isError, true);
  assert.equal((await s.call(A, "page_create", { title: "Under", parentId: theirs.id })).isError, false);
});

test("the count and size caps are each person's own: A filling theirs does not refuse B", async (t) => {
  const stamped = (n, userId) => ({ id: n.toString(16).padStart(16, "0"), title: `p${n}`, content: "", parentId: null, revision: 1, createdAt: "2026-01-01T00:00:00Z", updatedAt: "2026-01-01T00:00:00Z", history: [], userId });
  const seed = Array.from({ length: LIMITS.pages }, (_, n) => stamped(n + 1, "uA"));
  const s = await start(t, { seed });
  const full = await s.call(A, "page_create", { title: "one more" });
  assert.match(full.text, /already 500 pages/);
  assert.equal((await s.call(B, "page_create", { title: "mine" })).isError, false);
  assert.equal((await s.call(B, "page_list")).json.total, 1, "and B's list says nothing of A's 500");
});

test("a page with no stamp is the owner's and nobody else's", async (t) => {
  const legacy = { id: "a1".repeat(8), title: "Old draft", content: "from before", parentId: null, revision: 1, createdAt: "2026-01-01T00:00:00Z", updatedAt: "2026-01-01T00:00:00Z", history: [] };
  const s = await start(t, { seed: [legacy] });
  assert.equal((await s.call(OWNER, "page_read", { id: legacy.id })).json.content, "from before");
  assert.equal((await s.call(OWNER, "page_edit", { id: legacy.id, baseRevision: 1, content: "edited" })).json.revision, 2);
  assert.equal((await s.call(A, "page_read", { id: legacy.id })).isError, true);
  assert.equal((await s.call(A, "page_list")).json.total, 0);
  assert.equal((await s.call(A, "page_edit", { id: legacy.id, baseRevision: 2, content: "stolen" })).isError, true);
  assert.equal(JSON.parse(readFileSync(s.file, "utf8")).pages[0].userId, undefined, "an edit by the owner leaves it as it was written");
});

test("a call with no identity, a forged one, or one minted for another service is refused", async (t) => {
  const s = await start(t);
  const forged = idHeader("uA", "a@example.com", "pages", "z".repeat(64));
  const other = idHeader("uA", "a@example.com", "artifacts");
  for (const who of [null, forged, other]) {
    assert.equal((await s.call(who, "page_list")).isError, true);
    assert.equal((await s.call(who, "page_create", { title: "sneaky" })).isError, true);
  }
  assert.equal((await s.call(A, "page_list")).json.total, 0);
});
