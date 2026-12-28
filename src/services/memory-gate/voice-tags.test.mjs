import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync, utimesSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadTenant } from "../../tenant/tenant.mjs";
import { createVoiceTags } from "./voice-tags.mjs";

const tenantWith = (voices) => ({ voices });
const CHAT = { id: "chat" };
const ACME = { id: "acme", client: "acme" };

/** A scratch directory with `tenant.yaml` (its text names which of `tenants` it is) and `agents.json`. */
function setup(t, { tenants, agents }) {
  const dir = mkdtempSync(join(tmpdir(), "voice-tags-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const tenantFile = join(dir, "tenant.yaml");
  const agentsFile = join(dir, "agents.json");
  const write = (file, text, second) => { writeFileSync(file, text); utimesSync(file, second, second); };
  write(tenantFile, "v1", 1000);
  if (agents !== undefined) write(agentsFile, JSON.stringify(agents), 1000);
  let loads = 0;
  const load = () => {
    loads += 1;
    return structuredClone(tenants[readFileSync(tenantFile, "utf8")]);
  };
  return { tenantFile, agentsFile, write, load, loadsOf: () => loads };
}

test("the tags of an agent are its voice's: the client's for a client voice, none for any other", (t) => {
  const s = setup(t, { tenants: { v1: tenantWith([CHAT, ACME]) }, agents: { chat: "agent_chat", acme: "agent_acme" } });
  const voices = createVoiceTags(s);
  assert.deepEqual(voices("agent_acme"), ["client:acme"]);
  assert.deepEqual(voices("agent_chat"), []);
});

test("an agent the sync did not record is refused when the tenant has a client voice, and untagged when it has none", (t) => {
  const withClient = setup(t, { tenants: { v1: tenantWith([CHAT, ACME]) }, agents: { chat: "agent_chat", acme: "agent_acme" } });
  assert.equal(createVoiceTags(withClient)("agent_other"), null);
  const without = setup(t, { tenants: { v1: tenantWith([CHAT]) }, agents: { chat: "agent_chat" } });
  assert.deepEqual(createVoiceTags(without)("agent_other"), []);
});

test("an agent of a person's own writes with no client tag, and nothing that only looks like one does", (t) => {
  const s = setup(t, { tenants: { v1: tenantWith([CHAT, ACME]) }, agents: { chat: "agent_chat", acme: "agent_acme" } });
  const voices = createVoiceTags(s);
  const own = `agent_own_${"a".repeat(24)}`;
  assert.deepEqual(voices(own), []);
  assert.deepEqual(voices(`${own}____1`), [], "added beside another conversation");
  for (const other of ["agent_own_", "agent_own_ghost", `${own}x`, `agent_${"a".repeat(24)}`]) assert.equal(voices(other), null, other);
  assert.deepEqual(voices("agent_outsider"), [], "the agent of somebody only in a team works for no client");
});

test("a voice the agent map names but the tenant lacks is refused like an unknown agent", (t) => {
  const s = setup(t, { tenants: { v1: tenantWith([CHAT, ACME]) }, agents: { chat: "agent_chat", gone: "agent_gone" } });
  assert.equal(createVoiceTags(s)("agent_gone"), null);
});

test("the files are read again when they change, and parsed once while they do not", (t) => {
  const s = setup(t, { tenants: { v1: tenantWith([CHAT, ACME]), v2: tenantWith([CHAT, { id: "acme", client: "acme-2" }]) }, agents: { acme: "agent_acme" } });
  const voices = createVoiceTags(s);
  assert.deepEqual(voices("agent_acme"), ["client:acme"]);
  assert.deepEqual(voices("agent_acme"), ["client:acme"]);
  assert.equal(s.loadsOf(), 1, "an unchanged tenant file is parsed once");
  s.write(s.tenantFile, "v2", 2000);
  assert.deepEqual(voices("agent_acme"), ["client:acme-2"], "a changed client takes effect without restarting the gate");
  s.write(s.agentsFile, JSON.stringify({ acme: "agent_acme_new" }), 3000);
  assert.equal(voices("agent_acme"), null, "the agent the sync replaced is no longer the voice");
  assert.deepEqual(voices("agent_acme_new"), ["client:acme-2"]);
});

test("a half-written file keeps the last good value, and a file that never was read refuses", (t) => {
  const s = setup(t, { tenants: { v1: tenantWith([CHAT, ACME]) }, agents: { acme: "agent_acme" } });
  const voices = createVoiceTags(s);
  assert.deepEqual(voices("agent_acme"), ["client:acme"]);
  s.write(s.agentsFile, "{ half", 2000);
  assert.deepEqual(voices("agent_acme"), ["client:acme"]);
  const missing = setup(t, { tenants: { v1: tenantWith([CHAT, ACME]) } });
  assert.equal(createVoiceTags(missing)("agent_acme"), null, "no agent map: nothing can be tagged, so a write is refused");
});

test("through the real tenant file: the fixture's client voice is tagged with its client and its chat voice is not", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "voice-tags-fixture-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const tenantFile = join(dir, "tenant.yaml");
  writeFileSync(tenantFile, readFileSync(new URL("../../tenant/tenant.homebase.fixture.yaml", import.meta.url), "utf8"));
  const agentsFile = join(dir, "agents.json");
  writeFileSync(agentsFile, JSON.stringify({ chat: "agent_chat", acme: "agent_acme", studio: "agent_studio" }));
  const voices = createVoiceTags({ tenantFile, agentsFile, load: () => loadTenant(dir) });
  assert.deepEqual(voices("agent_acme"), ["client:acme"]);
  assert.deepEqual(voices("agent_chat"), []);
  assert.deepEqual(voices("agent_studio"), []);
  assert.equal(voices("agent_unknown"), null, "the fixture has a client voice, so an agent it does not know is refused");
});
