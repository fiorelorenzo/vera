// The chat's skills tools, driven through the same JSON-RPC handler the socket uses, against a real git store: every call acts as
// the person the head signed into it, on that person's own library.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createStore, personActor } from "./store.mjs";
import { createTools } from "./tools.mjs";
import { createRpcHandler, serveMcp } from "./mcp-http.mjs";
import { TEMPORARY_REFUSAL } from "../../shared/temporary-chat.mjs";
import { createAuthorizer } from "../../secrets/identity-service.mjs";
import { IDENTITY_HEADER, signIdentity } from "../../secrets/identity.mjs";
import { IDENTITY_KEY_FILE_ENV } from "../../secrets/identity-key.mjs";
import { parseTenantText } from "../../tenant/tenant.mjs";

const VOICES = ["chat", "acme"];
const CONV_A = "0f8b2c1e-4b7a-4d61-9c3e-1a2b3c4d5e6f";
const CONV_A_ACME = "1f8b2c1e-4b7a-4d61-9c3e-1a2b3c4d5e6f";
const CONV_B = "2f8b2c1e-4b7a-4d61-9c3e-1a2b3c4d5e6f";
const A = "65f0c1a2b3c4d5e6f7a8b9c0";
const B = "65f0c1a2b3c4d5e6f7a8b9c1";
/** Who is who in the test: the signed identity header carries `<user id>:<email>`; A holds skills.create, B only reads. */
const WRITERS = new Set([A]);
const authorize = (headers, capability) => {
  const raw = headers?.[IDENTITY_HEADER];
  if (!raw) return { ok: false, status: 401, reason: "the request names nobody" };
  const [userId, email] = String(raw).split(":");
  if (capability && !WRITERS.has(userId)) return { ok: false, status: 403, reason: `this account does not hold ${capability}` };
  return { ok: true, caller: { userId, email } };
};
const as = (userId) => ({ headers: { [IDENTITY_HEADER]: `${userId}:${userId}@example.com` } });
const ctx = (userId, conversationId = null) => ({ conversationId, ...as(userId) });
/** The head's own record of each conversation: whose it is and which agent it is with. */
const CONVERSATIONS = {
  [CONV_A]: { agentId: "agent-chat", userId: A },
  [CONV_A_ACME]: { agentId: "agent-acme", userId: A },
  [CONV_B]: { agentId: "agent-chat", userId: B },
};
const body = { description: "Use when a change is about to be merged and the CI status has not been read this turn.", body: "Read the `ci` check on the PR before saying it is green." };
const other = { description: "Use when a client invoice arrives and has to be filed correctly today.", body: "Send it to the accountant." };

async function rig({ learner = null, sharedSkills } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "skills-tools-"));
  const store = createStore({ dir, knownVoices: VOICES });
  await store.init();
  const mongoStub = { db: async () => ({ collection: () => ({ find: () => ({ async *[Symbol.asyncIterator]() {}, toArray: async () => [] }) }) }) };
  const tools = createTools({
    store,
    mongo: mongoStub,
    learner,
    voices: VOICES,
    agentIds: () => ({ chat: "agent-chat", acme: "agent-acme" }),
    authorize,
    sharedSkills,
    conversation: async (id) => CONVERSATIONS[id] ?? null,
  });
  return { store, tools, done: () => rmSync(dir, { recursive: true, force: true }) };
}

test("write, list and history round trip in the signed-in person's library, scoped to the voice of the conversation, with the conversation on the commit", async () => {
  const r = await rig();
  try {
    const written = await r.tools.call("write_skill", { name: "checking-ci-before-merge", ...body }, ctx(A, CONV_A));
    assert.equal(written.isError, false);
    assert.match(written.text, /Created checking-ci-before-merge for voices chat/);
    const lib = r.store.library(A);
    const stored = await lib.get("checking-ci-before-merge");
    assert.deepEqual(stored.audience, { voices: ["chat"], agents: false, machines: null }, "the conversation's voice, never the coding agents");
    assert.equal(stored.origin, "authored");
    assert.deepEqual(r.store.names(), [], "nothing at the top level");
    const listed = await r.tools.call("list_skills", {}, ctx(A));
    assert.match(listed.text, /checking-ci-before-merge \[voices chat; authored\] uses\(90d\) 0, last used never/);
    assert.match(listed.text, /Your library: 1\/300 skills/);
    const history = await r.tools.call("skill_history", {}, ctx(A));
    assert.match(history.text, new RegExp(`skill\\(people/${A}/checking-ci-before-merge\\): create \\[person:${A}\\] because requested in chat`));
    assert.equal((await lib.history({ limit: 1 }))[0].subject.includes("checking-ci-before-merge"), true);
  } finally {
    r.done();
  }
});

test("a call with person A's identity writes into A's library and cannot reach B's: no argument names a person, and B's skills are not found", async () => {
  const r = await rig();
  try {
    await r.store.library(B).write({ name: "booking-a-room", ...other, audience: { voices: ["chat"], agents: false }, origin: "authored" }, personActor(B));
    for (const definition of r.tools.definitions) {
      const properties = Object.keys(definition.inputSchema.properties ?? {});
      assert.ok(!properties.some((p) => /user|person|key|library/i.test(p)), `${definition.name} takes no argument that could name a person: ${properties}`);
    }
    // A reads, edits and deletes by name: B's skill is simply not there
    assert.equal((await r.tools.call("get_skill", { name: "booking-a-room" }, ctx(A))).isError, true);
    assert.equal((await r.tools.call("edit_skill", { name: "booking-a-room", old_text: "Send", new_text: "Hold" }, ctx(A))).isError, true);
    assert.equal((await r.tools.call("delete_skill", { name: "booking-a-room" }, ctx(A))).isError, true);
    assert.ok(!(await r.tools.call("list_skills", {}, ctx(A))).text.includes("booking-a-room"));
    // the same name written by A lands in A's library; B's is untouched
    assert.match((await r.tools.call("write_skill", { name: "booking-a-room", ...body }, ctx(A, CONV_A))).text, /Created booking-a-room/);
    assert.equal((await r.store.library(A).get("booking-a-room")).body.includes("ci"), true);
    assert.equal((await r.store.library(B).get("booking-a-room")).body, "Send it to the accountant.");
    assert.deepEqual(r.store.libraryKeys(), [A, B]);
    // and A cannot learn B's history either
    assert.ok(!(await r.tools.call("skill_history", {}, ctx(A))).text.includes(B));
  } finally {
    r.done();
  }
});

test("a call with no valid identity is refused in one sentence, and an account that may not write can still read", async () => {
  const r = await rig();
  try {
    for (const [name, args] of [["list_skills", {}], ["get_skill", { name: "x" }], ["write_skill", { name: "checking-ci-before-merge", ...body }], ["skill_history", {}], ["manage_voice_skill", { action: "revert", commit: "abc1234" }], ["reflect_now", {}]]) {
      const noHeaders = await r.tools.call(name, args, { conversationId: CONV_A, headers: {} });
      assert.equal(noHeaders.isError, true, name);
      assert.match(noHeaders.text, /^Refused: the skills tools act for the person signed in, and this call names no valid person\.$/, name);
      assert.equal((await r.tools.call(name, args, undefined)).isError, true, `${name} with no context at all`);
    }
    assert.equal((await r.tools.call("list_skills", {}, ctx(B))).isError, false, "reading needs the identity only");
    const refused = await r.tools.call("write_skill", { name: "checking-ci-before-merge", ...body }, ctx(B, CONV_B));
    assert.equal(refused.isError, true);
    assert.match(refused.text, /not allowed to change skills/);
    assert.deepEqual(r.store.libraryKeys(), []);
  } finally {
    r.done();
  }
});

test("a new skill needs a voice to give it to: the conversation must be this person's, with one of the tenant's voices; an existing skill keeps its audience", async () => {
  const r = await rig();
  try {
    for (const conversationId of [null, CONV_B, "3f8b2c1e-4b7a-4d61-9c3e-1a2b3c4d5e6f"]) {
      const out = await r.tools.call("write_skill", { name: "checking-ci-before-merge", ...body }, ctx(A, conversationId));
      assert.equal(out.isError, true, String(conversationId));
      assert.match(out.text, /cannot tell which voice this conversation is with/);
    }
    assert.deepEqual(r.store.libraryKeys(), [], "nothing was written");
    await r.tools.call("write_skill", { name: "checking-ci-before-merge", ...body }, ctx(A, CONV_A_ACME));
    assert.deepEqual((await r.store.library(A).get("checking-ci-before-merge")).audience.voices, ["acme"]);
    // rewritten from a conversation with another voice: the audience stays, the text changes
    const again = await r.tools.call("write_skill", { name: "checking-ci-before-merge", ...body, body: "Read the check, then the review state." }, ctx(A, CONV_A));
    assert.match(again.text, /Updated checking-ci-before-merge for voices acme/);
    assert.deepEqual((await r.store.library(A).get("checking-ci-before-merge")).audience.voices, ["acme"]);
  } finally {
    r.done();
  }
});

test("a refused write tells the person exactly why, and is an error", async () => {
  const r = await rig();
  try {
    const out = await r.tools.call("write_skill", { name: "help", ...body }, ctx(A, CONV_A));
    assert.equal(out.isError, true);
    assert.match(out.text, /Refused: the skill was refused[\s\S]*reserved name/);
  } finally {
    r.done();
  }
});

test("write, edit and delete need no click and leave a way back: a revert brings the skill back", async () => {
  const r = await rig();
  try {
    await r.tools.call("write_skill", { name: "checking-ci-before-merge", ...body }, ctx(A, CONV_A));
    assert.match((await r.tools.call("edit_skill", { name: "checking-ci-before-merge", old_text: "green.", new_text: "green or merged." }, ctx(A))).text, /Edited/);
    const del = await r.tools.call("delete_skill", { name: "checking-ci-before-merge" }, ctx(A));
    const commit = /commit ([0-9a-f]{8})/.exec(del.text)[1];
    assert.equal((await r.tools.call("get_skill", { name: "checking-ci-before-merge" }, ctx(A))).isError, true);
    const back = await r.tools.call("manage_voice_skill", { action: "revert", commit }, ctx(A));
    assert.equal(back.isError, false);
    assert.match((await r.tools.call("get_skill", { name: "checking-ci-before-merge" }, ctx(A))).text, /green or merged/);
  } finally {
    r.done();
  }
});

test("manage_voice_skill is the one tool that changes who gets a skill: voices, the coding agents, some machines; what it leaves out stays", async () => {
  const r = await rig();
  try {
    await r.tools.call("write_skill", { name: "checking-ci-before-merge", ...body }, ctx(A, CONV_A));
    const widened = await r.tools.call("manage_voice_skill", { action: "audience", name: "checking-ci-before-merge", voices: ["chat", "acme"] }, ctx(A));
    assert.match(widened.text, /now goes to voices chat,acme/);
    assert.match((await r.tools.call("manage_voice_skill", { action: "audience", name: "checking-ci-before-merge", agents: true }, ctx(A))).text, /voices chat,acme; coding agents/);
    assert.match((await r.tools.call("manage_voice_skill", { action: "audience", name: "checking-ci-before-merge", machines: ["laptop"] }, ctx(A))).text, /coding agents on laptop/);
    assert.match((await r.tools.call("manage_voice_skill", { action: "audience", name: "checking-ci-before-merge", machines: null, voices: ["chat"] }, ctx(A))).text, /voices chat; coding agents$|voices chat; coding agents\./);
    const stored = await r.store.library(A).get("checking-ci-before-merge");
    assert.deepEqual(stored.audience, { voices: ["chat"], agents: true, machines: null });
    // the old actions are gone: the tool does not write, edit or delete a skill any more
    for (const action of ["write", "edit", "delete", "scope", "nonsense"]) assert.equal((await r.tools.call("manage_voice_skill", { action, name: "checking-ci-before-merge" }, ctx(A))).isError, true, action);
    assert.equal((await r.tools.call("manage_voice_skill", { action: "audience", name: "booking-a-room", voices: ["chat"] }, ctx(B))).isError, true);
    const manage = r.tools.definitions.find((d) => d.name === "manage_voice_skill");
    assert.deepEqual(manage.inputSchema.properties.action.enum, ["audience", "revert"]);
  } finally {
    r.done();
  }
});

test("list_skills shows the person's own skills, then the product's and the team's their voices get, marked as such", async () => {
  const sharedSkills = async () => [
    { name: "keeping-notes", description: "Use when notes are being kept for the person across sessions.", origin: "product", voices: ["chat"] },
    { name: "running-the-weekly-review", description: "Use when the weekly review of the whole team is due this week.", origin: "team", voices: null },
  ];
  const r = await rig({ sharedSkills });
  try {
    await r.tools.call("write_skill", { name: "checking-ci-before-merge", ...body }, ctx(A, CONV_A));
    const all = (await r.tools.call("list_skills", {}, ctx(A))).text;
    assert.match(all, /1 of your skill/);
    assert.match(all, /Product and team skills your voices get[\s\S]*keeping-notes \[product; voices chat\][\s\S]*running-the-weekly-review \[team\]/);
    const acme = (await r.tools.call("list_skills", { voice: "acme" }, ctx(A))).text;
    assert.ok(!acme.includes("keeping-notes"), "a product skill of another voice is not listed for it");
    assert.match(acme, /running-the-weekly-review \[team\]/);
    assert.match((await r.tools.call("list_skills", { query: "weekly" }, ctx(A))).text, /0 of your skills[\s\S]*running-the-weekly-review/);
    // the team's skill can be read; another person's cannot be reached through the same tool
    await r.store.teamWrite({ name: "running-the-weekly-review", description: "Use when the weekly review of the whole team is due this week.", body: "Run it on Friday." }, { kind: "team", who: "admin@example.com" });
    assert.match((await r.tools.call("get_skill", { name: "running-the-weekly-review" }, ctx(B))).text, /origin: team[\s\S]*Run it on Friday/);
  } finally {
    r.done();
  }
});

test("skill_history reads the learner's activity for this person only, and reflect_now asks for this person's conversation only", async () => {
  const asked = [];
  const learner = {
    recentActivity: (limit, { key }) => (key === A ? [{ kind: "reflection", at: "2026-09-29T10:00:00Z", voice: "chat", conversationId: CONV_A, learned: false, actions: [], summary: "kept nothing of mine", proposals: [{ id: "0123456789ab", file: "tools/make-caption.js" }] }] : []),
    reflect: async (args) => (asked.push(args), { skipped: "too little happened" }),
  };
  const r = await rig({ learner });
  try {
    assert.match((await r.tools.call("skill_history", {}, ctx(A))).text, /kept nothing of mine Proposed to you: tools\/make-caption\.js\./);
    assert.ok(!(await r.tools.call("skill_history", {}, ctx(B))).text.includes("kept nothing of mine"));
    assert.match((await r.tools.call("reflect_now", {}, ctx(A, CONV_A))).text, /Skipped: too little happened/);
    assert.deepEqual(asked, [{ conversationId: CONV_A, force: true, forKey: A }]);
    assert.match((await r.tools.call("reflect_now", {}, ctx(A, null))).text, /No conversation id/);
  } finally {
    r.done();
  }
});

test("reflect_now says so when there is no learner", async () => {
  const r = await rig();
  try {
    assert.match((await r.tools.call("reflect_now", {}, ctx(A, CONV_A))).text, /learner is not running/);
  } finally {
    r.done();
  }
});

test("with the service's real authorizer: a head-signed identity for the audience `skills` acts as that person, one for another audience or another key is refused", async () => {
  const tenantText = readFileSync(new URL("../../tenant/tenant.homebase.fixture.yaml", import.meta.url), "utf8");
  const tenant = parseTenantText(tenantText, "fixture");
  const dir = mkdtempSync(join(tmpdir(), "skills-tools-real-"));
  const keyFile = join(dir, "identity.key");
  const key = "k".repeat(40);
  writeFileSync(keyFile, `${key}\n`);
  const saved = process.env[IDENTITY_KEY_FILE_ENV];
  process.env[IDENTITY_KEY_FILE_ENV] = keyFile;
  try {
    const real = createAuthorizer({ tenant, tenantId: tenant.id, aud: "skills" });
    const store = createStore({ dir: join(dir, "repo"), knownVoices: VOICES });
    await store.init();
    const tools = createTools({ store, mongo: {}, learner: null, voices: VOICES, agentIds: () => ({ chat: "agent-chat" }), authorize: real, conversation: async () => ({ agentId: "agent-chat", userId: A }) });
    const owner = tenant.access.owner;
    const signed = (aud, email = owner, k = key) => ({ conversationId: CONV_A, headers: { [IDENTITY_HEADER]: signIdentity({ uid: A, email, aud }, k) } });
    const written = await tools.call("write_skill", { name: "checking-ci-before-merge", ...body }, signed("skills"));
    assert.equal(written.isError, false, written.text);
    assert.ok(await store.library(A).get("checking-ci-before-merge"), "the owner's signed uid names the library");
    for (const refused of [signed("dispatch"), signed("skills", owner, "z".repeat(40))]) {
      assert.equal((await tools.call("list_skills", {}, refused)).isError, true);
    }
    // a member without skills.create reads but does not write
    const member = signed("skills", "member@example.com");
    assert.equal((await tools.call("list_skills", {}, member)).isError, false);
    assert.match((await tools.call("write_skill", { name: "other-thing-here", ...other }, member)).text, /not allowed to change skills/);
  } finally {
    if (saved === undefined) delete process.env[IDENTITY_KEY_FILE_ENV];
    else process.env[IDENTITY_KEY_FILE_ENV] = saved;
    rmSync(dir, { recursive: true, force: true });
  }
});

test("the JSON-RPC handler holds no session, passes LibreChat's conversation id and the request's headers through, and ignores a malformed id", async () => {
  const seen = [];
  const rpc = createRpcHandler({ serverName: "skills", tools: [{ name: "t" }], call: async (name, args, c) => (seen.push([c.conversationId, c.headers[IDENTITY_HEADER]]), { text: "ok" }) });
  const init = await rpc({ jsonrpc: "2.0", id: 1, method: "initialize", params: {} });
  assert.equal(init.sessionId, undefined, "stateless: nothing to remember between requests");
  assert.equal(rpc.hasSession, undefined);
  await rpc({ jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "t", arguments: {}, _meta: { "librechat/conversationId": CONV_A } } }, { [IDENTITY_HEADER]: "signed-value" });
  await rpc({ jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "t", arguments: {}, _meta: { "librechat/conversationId": "not-a-uuid" } } });
  assert.deepEqual(seen, [[CONV_A, "signed-value"], [null, undefined]]);
});

test("a service that keeps things runs only its reads for a call the head marked as a temporary chat's, and everything for any other", async () => {
  const ran = [];
  const rpc = createRpcHandler({ serverName: "projects", tools: [], temporaryReads: ["read_page"], call: async (name) => (ran.push(name), { text: "done" }) });
  const call = async (name, meta) => (await rpc({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: {}, ...(meta ? { _meta: meta } : {}) } })).body.result;
  const marked = () => ({ "vera/temporary": true });
  for (const name of ["write_page", "a_tool_added_later"]) {
    assert.deepEqual(await call(name, marked()), { content: [{ type: "text", text: TEMPORARY_REFUSAL }], isError: true }, name);
  }
  assert.equal((await call("read_page", marked())).isError, false);
  assert.equal((await call("write_page")).isError, false);
  assert.deepEqual(ran, ["read_page", "write_page"]);
});

test("over a real socket: bearer required, no session needed, /status behind the same token", async () => {
  const server = serveMcp({ port: 0, token: "secret-token", serverName: "skills", tools: [{ name: "t" }], call: async () => ({ text: "ok" }), status: async () => ({ up: true }) });
  await new Promise((resolve) => server.once("listening", resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
  const post = (payload, headers = {}) => fetch(`${base}/mcp`, { method: "POST", headers: { "content-type": "application/json", authorization: "Bearer secret-token", ...headers }, body: JSON.stringify(payload) });
  try {
    assert.equal((await post({ jsonrpc: "2.0", id: 1, method: "initialize" }, { authorization: "Bearer wrong" })).status, 401);
    const init = await post({ jsonrpc: "2.0", id: 1, method: "initialize" });
    assert.equal(init.status, 200);
    assert.equal(init.headers.get("mcp-session-id"), null, "no session id is issued");
    // With no session id, or one of a process that no longer exists, the call is answered.
    for (const headers of [{}, { "mcp-session-id": "stale-123" }]) {
      const listed = await (await post({ jsonrpc: "2.0", id: 2, method: "tools/list" }, headers)).json();
      assert.deepEqual(listed.result.tools, [{ name: "t" }]);
    }
    assert.equal((await fetch(`${base}/mcp`, { headers: { authorization: "Bearer secret-token" } })).status, 405, "no standing stream");
    assert.equal((await fetch(`${base}/mcp`, { method: "DELETE", headers: { authorization: "Bearer secret-token" } })).status, 405);
    assert.equal((await fetch(`${base}/status`)).status, 401);
    assert.deepEqual(await (await fetch(`${base}/status`, { headers: { authorization: "Bearer secret-token" } })).json(), { up: true });
    assert.equal((await fetch(`${base}/elsewhere`, { headers: { authorization: "Bearer secret-token" } })).status, 404);
  } finally {
    server.close();
  }
});

test("a tool result with an image goes out as an MCP image content item after its text", async () => {
  const rpc = createRpcHandler({ serverName: "x", tools: [{ name: "t" }], call: async () => ({ text: "meta", image: { data: "AAAA", mimeType: "image/png" } }) });
  await rpc({ jsonrpc: "2.0", id: 1, method: "initialize", params: {} });
  const r = await rpc({ jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "t", arguments: {} } });
  assert.deepEqual(r.body.result.content, [{ type: "text", text: "meta" }, { type: "image", data: "AAAA", mimeType: "image/png" }]);
});
