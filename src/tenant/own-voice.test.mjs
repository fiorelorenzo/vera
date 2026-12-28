// What a host service is told of an agent of a person's own: the head's own signer on one side, the services' own authorizer on the other.
import { test } from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { IDENTITY_HEADER } from "../secrets/identity.mjs";
import { testIdentity } from "../secrets/identity.fixture.mjs";
import { signingKeyFile } from "../secrets/identity-key.mjs";
import { callingVoice, lendingVoice } from "./own-voice.mjs";
import { serviceAccess } from "./service-access.mjs";

const { fillIdentity, noteOwnTurn } = createRequire(import.meta.url)("../../apps/librechat/api/server/services/tenantIdentity.js");

testIdentity("t");
const TENANT = { access: { owner: "ada@example.com", ownerUserId: "uAda", member: { grants: [] } }, roles: [] };
const ADA = { id: "uAda", email: "ada@example.com" };
const GRACE = { id: "uGrace", email: "grace@example.com" };
const RECORD = "a".repeat(24);
const AGENT = `agent_own_${RECORD}`;
const OWN = `own-${RECORD}`;
/** Every service that scopes a call by its voice, and the voice each is told for an own agent: a search is asked as the lending voice. */
const SERVICES = { workspace: OWN, projects: OWN, planning: OWN, "code-read": OWN, websearch: "chat" };

test("each service that takes a voice reads an own agent's from its person's call, and gets no identity at all from anybody else's", (t) => {
  const kept = { ...process.env };
  t.after(() => {
    process.env = kept;
  });
  process.env.VERA_IDENTITY_SIGNING_KEY_FILE = signingKeyFile("t", "head");
  process.env.VERA_TENANT_ID = "t";
  process.env.TENANT_VOICE_AGENTS = JSON.stringify({ agent_chat: "chat" });
  noteOwnTurn(ADA.id, OWN, "agent_chat");
  for (const [aud, voice] of Object.entries(SERVICES)) {
    const { authorize } = serviceAccess({ aud, tenant: TENANT, tenantId: "t" });
    const call = (user) => authorize({ [IDENTITY_HEADER]: fillIdentity(`{{VERA_IDENTITY:${aud}}}`, user, { agentId: AGENT }) });
    const hers = call(ADA);
    assert.deepEqual([hers.ok, hers.caller?.userId, hers.caller?.voice], [true, ADA.id, voice], aud);
    assert.equal(call(GRACE).ok, false, `${aud}: somebody else's agent`);
  }
});

const voice = (id, extra = {}) => ({ id, servers: ["workspace"], ...extra });

test("the voice that lends own agents is the default, else the first that no voice delegates to", () => {
  assert.equal(lendingVoice({ voices: [voice("a"), voice("b", { softDefault: true })] }).id, "b");
  assert.equal(lendingVoice({ voices: [voice("a"), voice("b", { subagents: { childVoices: ["a"] } })] }).id, "b");
});

test("a call through an own agent stands on the lending voice under its own id, and one through a voice still needs the right to it", () => {
  const tenant = { ...TENANT, voices: [voice("chat", { softDefault: true }), voice("hers", { owner: "ada@example.com" })] };
  assert.deepEqual(callingVoice(tenant, { email: GRACE.email, voice: OWN }), { voice: { ...tenant.voices[0], id: OWN }, own: true });
  assert.equal(callingVoice(tenant, { email: GRACE.email, voice: "hers" }).refused, "this person does not use this agent");
  for (const other of ["own-", "own-ghost", `${OWN}x`, "gone"]) assert.equal(callingVoice(tenant, { email: ADA.email, voice: other }).refused, "this agent is not one of the installation's", other);
});
