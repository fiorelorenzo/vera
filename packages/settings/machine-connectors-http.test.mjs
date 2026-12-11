// LOR-936: `GET /v1/machine/connectors` over HTTP, on the invented `homebase` tenant: any signed-in person, the caller from the signed identity only.
import test from "node:test";
import assert from "node:assert/strict";
import { can as realCan } from "@assistant/core/capabilities.mjs";
import { makeSettings } from "./test-support.mjs";
import { createServer } from "./http.mjs";

const KEY = "k".repeat(40);
const person = (email) => ({ email, name: email, userId: `u-${email}` });
const IDENTITIES = { sam: person("sam@example.com"), nobody: person("nobody@example.com") };

async function start(t) {
  const s = await makeSettings({ can: (tenant, email, capability) => tenant !== null && realCan(tenant, email, capability) });
  const server = createServer({
    settings: s.settings,
    bearer: () => KEY,
    identify: (headers) => {
      const who = IDENTITIES[headers["x-assistant-identity"]];
      return who ? { ok: true, caller: who } : { ok: false, status: 401, reason: "the request names nobody" };
    },
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => {
    server.close();
    s.cleanup();
  });
  const base = `http://127.0.0.1:${server.address().port}`;
  return async (path, { as = "sam", headers = {} } = {}) => {
    const res = await fetch(base + path, { headers: { authorization: `Bearer ${KEY}`, "x-assistant-identity": as, ...headers } });
    return { status: res.status, json: await res.json().catch(() => null) };
  };
}

test("the installation's owner gets the connectors their voices mount, and not a service, a memory mount or a browser", async (t) => {
  const call = await start(t);
  const answer = await call("/v1/machine/connectors");
  assert.equal(answer.status, 200, JSON.stringify(answer.json));
  const names = answer.json.connectors.map((connector) => connector.name);
  for (const name of ["gws-personal", "meetings", "linear-homebase", "linear-studio", "linear-acme"]) assert.ok(names.includes(name), `${name} is a connector the owner has`);
  for (const name of ["hindsight", "team-memory", "dispatch", "watch", "browser", "browser-studio"]) assert.ok(!names.includes(name), `${name} keeps its own door on a machine`);
  const gws = answer.json.connectors.find((connector) => connector.name === "gws-personal");
  assert.equal(gws.voices.length, 1);
  assert.deepEqual({ id: gws.voices[0].id, client: gws.voices[0].client, keep: gws.voices[0].keep }, { id: "chat", client: null, keep: null });
  assert.ok(gws.voices[0].deny.includes("manage_drive_access"), "the voice's denylist for the connector comes with it");
});

test("a person the tenant file does not name gets what the member role gets, and an unsigned request is refused", async (t) => {
  const call = await start(t);
  const member = await call("/v1/machine/connectors", { as: "nobody" });
  assert.equal(member.status, 200);
  assert.ok(Array.isArray(member.json.connectors));
  assert.equal((await call("/v1/machine/connectors", { as: "forged" })).status, 401);
  assert.equal((await call("/v1/machine/connectors/extra")).status, 404);
});
