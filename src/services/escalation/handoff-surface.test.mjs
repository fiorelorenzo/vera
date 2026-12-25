// The escalation service answers the browser handoff tools itself (`handoff-mcp.mjs`): a browser mount's `/handoff/<profile>`, a voice's `/mcp`, the panel's
// "take control" and a connected machine's relay. The real service, over HTTP, with a fake browser front for each of two people's profiles and the dispatch
// service not running at all.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { KEY, USERS, writeBrowserSecret, writeTenant, identityHeader } from "../../shared/multi-user.fixture.mjs";
import { startFakeFront } from "./fake-front.fixture.mjs";
import { BROWSER_GATE_KEY_HEADER } from "../../secrets/browser-gate-key.mjs";
import { startListeningServer } from "../../shared/listening-server.fixture.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));
const home = mkdtempSync(join(tmpdir(), "escalation-handoff-surface-"));
const GATE_KEY = "g".repeat(48);
const personal = await startFakeFront({ profile: "personal" });
const studio = await startFakeFront({ profile: "studio" });
mkdirSync(join(home, ".local/state/vera/homebase/settings"), { recursive: true });
writeTenant(join(home, "tenant"), { browserPorts: { personal: personal.port, studio: studio.port } });
writeBrowserSecret(join(home, "clients"));
writeFileSync(join(home, "identity.key"), `${KEY}\n`);
writeFileSync(join(home, "browser-gate.key"), `${GATE_KEY}\n`);

let child;
let base;
before(async () => {
  const started = await startListeningServer({
    script: join(HERE, "server.mjs"),
    portEnv: "ESCALATION_PORT",
    env: { NODE_TEST_CONTEXT: "", HOME: home, VERA_TENANT_DIR: join(home, "tenant"), VERA_CLIENTS_DIR: join(home, "clients"), ESCALATION_GATES_DIR: join(home, "gates"), VERA_IDENTITY_KEY_FILE: join(home, "identity.key"), BROWSER_GATE_KEY_FILE: join(home, "browser-gate.key") },
  });
  child = started.child;
  base = started.base;
});
after(async () => {
  child?.kill("SIGTERM");
  await personal.close();
  await studio.close();
  rmSync(home, { recursive: true, force: true });
});

const as = (who, aud = "escalation") => identityHeader(who, aud);

/** One MCP call on `path`, in a session of its own. Resolves the tool's own answer. */
async function rpc(path, method, params, { who, headers = {}, session, bearer = GATE_KEY } = {}) {
  const res = await fetch(`${base}${path}`, {
    method: "POST",
    headers: { "content-type": "application/json", ...(bearer ? { authorization: `Bearer ${bearer}` } : {}), ...(who ? as(who) : {}), ...(session ? { "mcp-session-id": session } : {}), ...headers },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
  });
  return { status: res.status, session: res.headers.get("mcp-session-id"), body: await res.json().catch(() => null) };
}
async function call(path, name, args, who, headers = {}) {
  const opened = await rpc(path, "initialize", {}, { who, headers });
  const out = await rpc(path, "tools/call", { name, arguments: args }, { who, headers, session: opened.session });
  return { status: out.status, isError: out.body?.result?.isError, data: out.body?.result?.content?.[0]?.text, body: out.body };
}
const tools = async (path, who) => {
  const opened = await rpc(path, "initialize", {}, { who });
  return (await rpc(path, "tools/list", {}, { who, session: opened.session })).body.result.tools;
};
const json = (answer) => JSON.parse(answer.data);
const openHandoffs = async () => (await (await fetch(`${base}/health`)).json()).openHandoffs;
const headPost = async (path, body, who) => {
  const res = await fetch(`${base}${path}`, { method: "POST", headers: { "content-type": "application/json", [BROWSER_GATE_KEY_HEADER]: GATE_KEY, ...as(who) }, body: JSON.stringify(body) });
  return { status: res.status, body: await res.json() };
};

test("the door: the head's key, then the person, then browser.use, on /mcp and on a profile's own address", async () => {
  for (const path of ["/mcp", "/handoff/personal"]) {
    assert.equal((await rpc(path, "initialize", {}, { who: USERS.alice, bearer: "" })).status, 401, `${path}: no bearer`);
    assert.equal((await rpc(path, "initialize", {}, { who: USERS.alice, bearer: "w".repeat(48) })).status, 401, `${path}: wrong bearer`);
    assert.equal((await rpc(path, "initialize", {})).status, 401, `${path}: the key alone is not a person`);
    assert.equal((await rpc(path, "initialize", {}, { who: { ...USERS.alice, ...{} }, headers: as(USERS.alice, "dispatch") })).status, 401, `${path}: an identity signed for another service`);
    assert.equal((await rpc(path, "initialize", {}, { who: USERS.carol })).status, 403, `${path}: no browser.use`);
    assert.equal((await rpc(path, "initialize", {}, { who: USERS.dan })).status, 200, `${path}: browser.use alone is enough`);
  }
  assert.equal((await rpc("/handoff/personal", "initialize", {}, { who: USERS.alice, headers: { "x-vera-machine": "Not A Machine" } })).status, 400, "a name that is no machine");
});

test("a voice is offered the three tools, a mount's own address the two for its profile with no profile argument", async () => {
  assert.deepEqual((await tools("/mcp", USERS.dan)).map((t) => t.name).sort(), ["end_handoff", "list_browser_profiles", "request_handoff"]);
  const scoped = await tools("/handoff/personal", USERS.alice);
  assert.deepEqual(scoped.map((t) => t.name), ["request_handoff", "end_handoff"]);
  assert.deepEqual(Object.keys(scoped[0].inputSchema.properties), ["reason", "steps", "page"], "the profile is the URL's, not the model's");
});

test("list_browser_profiles tells each person their own profiles and accounts, and nobody else's", async () => {
  const records = join(home, ".local/state/vera/homebase/settings/browser-profiles.json");
  const signIn = (key, name, account) => ({ key, name, site: `${key}.example`, account, known: true, expiresAt: null, since: "2026-10-30T10:00:00Z" });
  writeFileSync(records, JSON.stringify({ personal: { accounts: { items: [signIn("google", "Google", "alice@example.com")] } }, studio: { accounts: { items: [signIn("github", "GitHub", "bobs-team")] } } }));
  const told = async (who) => (await call("/mcp", "list_browser_profiles", {}, who)).data;
  const alice = await told(USERS.alice);
  assert.match(alice, /personal \(browser\): .*Google \(alice@example\.com\)/);
  assert.doesNotMatch(alice, /studio|GitHub|bobs-team/, "Alice is never told a profile of Bob's");
  const bob = await told(USERS.bob);
  assert.match(bob, /studio \(browser-studio\): .*GitHub \(bobs-team\)/);
  assert.doesNotMatch(bob, /personal|Google|alice@example/, "Bob is never told a profile of Alice's");
  assert.match(await told(USERS.dan), /no browser profile you can use/, "a person with the capability and no profile of their own is told so");
});

test("a handoff asked through the new address is its owner's: another person is refused, cannot close it, and the owner's own request opens and closes it", async () => {
  const unavailable = /not available to this account/;
  const refused = json(await call("/mcp", "request_handoff", { profile: "personal", reason: "log in" }, USERS.bob));
  assert.deepEqual([refused.granted, unavailable.test(refused.reason)], [false, true], "Bob asked for Alice's profile");
  assert.equal(json(await call("/handoff/personal", "request_handoff", { reason: "log in" }, USERS.bob)).granted, false, "a mount's own address does not widen it");
  assert.equal(json(await call("/mcp", "request_handoff", { profile: "nowhere", reason: "log in" }, USERS.alice)).granted, false, "no mount drives it");
  assert.deepEqual(await openHandoffs(), [], "nothing was opened by a refusal");

  const granted = json(await call("/handoff/personal", "request_handoff", { reason: "the portal wants a code" }, USERS.alice));
  assert.equal(granted.granted, true, JSON.stringify(granted));
  assert.equal((await openHandoffs()).length, 1);
  const byBob = json(await call("/handoff/personal", "end_handoff", {}, USERS.bob));
  assert.deepEqual([byBob.closed, unavailable.test(byBob.reason)], [false, true], "Bob cannot close Alice's");
  assert.equal((await openHandoffs()).length, 1);
  const byAlice = json(await call("/mcp", "end_handoff", {}, USERS.alice));
  assert.equal(byAlice.closed, true);
  assert.deepEqual(await openHandoffs(), []);
});

test("a connected machine's handoff is checked like the person it acts for and recorded as the machine's", async () => {
  const fromMachine = { "x-vera-machine": "ada-laptop" };
  const theirs = json(await call("/handoff/personal", "request_handoff", { reason: "sign in" }, USERS.bob, fromMachine));
  assert.deepEqual([theirs.granted, /not available to this account/.test(theirs.reason)], [false, true], "a machine of another person never reaches the profile");
  const mine = json(await call("/handoff/personal", "request_handoff", { reason: "sign in", timeoutMin: 5 }, USERS.alice, fromMachine));
  assert.equal(mine.granted, true, JSON.stringify(mine));
  const chat = json(await call("/mcp", "end_handoff", {}, USERS.alice));
  assert.equal(chat.closed, false, "the chat's end_handoff cannot close a machine's handoff");
  assert.equal(json(await call("/handoff/personal", "end_handoff", {}, USERS.alice, fromMachine)).closed, true, "the machine closes its own");
  assert.deepEqual(await openHandoffs(), []);
});

test("the head's routes: take control is the person's own and closes with Done; the machine route is checked like the tool", async () => {
  assert.equal((await headPost("/head/handoff/request", { profile: "personal" }, USERS.carol)).status, 403);
  const refused = await headPost("/head/handoff/request", { profile: "personal" }, USERS.bob);
  assert.deepEqual([refused.status, refused.body.granted], [200, false], "Bob's tap on Alice's profile");
  assert.equal((await headPost("/head/handoff/request", { profile: "../personal" }, USERS.alice)).body.granted, false, "a profile that is not a plain name is refused before any handoff is made");
  assert.equal((await headPost("/head/handoff/request", { profile: "" }, USERS.alice)).body.granted, false);
  const taken = await headPost("/head/handoff/request", { profile: "personal" }, USERS.alice);
  assert.deepEqual([taken.status, taken.body.ok, taken.body.granted], [200, true, true], JSON.stringify(taken.body));
  assert.equal(json(await call("/mcp", "end_handoff", {}, USERS.alice)).closed, false, "the chat voice cannot end the screen the person is typing in");
  const done = await headPost("/head/screen/done", { profile: "personal" }, USERS.alice);
  assert.equal(done.status, 200);
  assert.deepEqual(await openHandoffs(), []);

  assert.equal((await headPost("/head/handoff/machine", { profile: "personal", machine: "Not A Machine", name: "request_handoff", args: { reason: "x" } }, USERS.alice)).status, 400);
  const other = await headPost("/head/handoff/machine", { profile: "personal", machine: "ada-laptop", name: "request_handoff", args: { reason: "x" } }, USERS.bob);
  assert.deepEqual([other.status, other.body.granted], [200, false]);
  const own = await headPost("/head/handoff/machine", { profile: "personal", machine: "ada-laptop", name: "end_handoff", args: {} }, USERS.alice);
  assert.deepEqual([own.status, own.body.closed], [200, false], "nothing of the machine's is open");
});
