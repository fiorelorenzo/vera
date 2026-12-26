// `GET /v1/machine/connectors` over HTTP, on the invented `homebase` tenant: any signed-in person, the caller from the signed identity only.
import test from "node:test";
import assert from "node:assert/strict";
import { can as realCan } from "../../tenant/capabilities.mjs";
import { makeSettings } from "./test-support.mjs";
import { createServer } from "./http.mjs";
import { createMachineConnectors, outsideConnectors } from "./machine-connectors.mjs";
import { databaseTransport } from "./connector-catalog/database.mjs";

const KEY = "k".repeat(40);
const person = (email) => ({ email, name: email, userId: `u-${email}` });
const IDENTITIES = { sam: person("sam@example.com"), nobody: person("nobody@example.com") };

async function start(t) {
  const s = await makeSettings({ can: (tenant, email, capability) => tenant !== null && realCan(tenant, email, capability) });
  const server = createServer({
    settings: s.settings,
    bearer: () => KEY,
    identify: (headers) => {
      const who = IDENTITIES[headers["x-vera-identity"]];
      return who ? { ok: true, caller: who } : { ok: false, status: 401, reason: "the request names nobody" };
    },
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => {
    server.close();
    s.cleanup();
  });
  const base = `http://127.0.0.1:${server.address().port}`;
  return async (path, { as = "sam", headers = {}, body } = {}) => {
    const res = await fetch(base + path, { method: body ? "POST" : "GET", headers: { authorization: `Bearer ${KEY}`, "x-vera-identity": as, "content-type": "application/json", ...headers }, body: body && JSON.stringify(body) });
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

test("an app gets the person's connectors whatever their machine scope, never a database, a service or a browser, and each tool's level", async (t) => {
  const call = await start(t);
  const names = (await call("/v1/outside/connectors")).json.connectors.map((connector) => connector.name);
  for (const name of ["gws-personal", "linear-homebase"]) assert.ok(names.includes(name), name);
  for (const name of ["hindsight", "team-memory", "dispatch", "browser", "browser-studio"]) assert.ok(!names.includes(name), name);
  const tools = [
    { connector: "gws-personal", name: "get_events" },
    { connector: "gws-personal", name: "send_gmail_message" },
    { connector: "gws-personal", name: "brand_new_tool", annotations: { readOnlyHint: true } },
    { connector: "browser", name: "browser_click" },
    { connector: "no-such", name: "get_events" },
  ];
  assert.deepEqual((await call("/v1/outside/levels", { body: { tools } })).json.levels, ["read", "send", "unknown", "never", "never"]);

  const said = (digest) => ({ tools: [{ connector: "gws-personal", name: "get_events", digest }] });
  const level = async (digest) => (await call("/v1/outside/levels", { body: said(digest) })).json.levels[0];
  assert.equal(await level("first"), "read");
  assert.equal(await level("second"), "unknown");
  assert.equal(await level("first"), "read");
  // The press for what the chat asks about accepts nothing an app reads; only the form that was shown is accepted.
  const post = (path, body) => call(`/v1/connectors/gws-personal/${path}`, { body });
  assert.equal((await post("seen", {})).status, 404);
  assert.equal((await post("accept", { tools: { get_events: "another" } })).status, 409);
  assert.equal(await level("second"), "unknown");
  assert.deepEqual((await post("accept", { tools: { get_events: "second" } })).json, { ok: true, accepted: 1 });
  assert.equal(await level("second"), "read");
});

test("a database connector is served to no app, however it is started", () => {
  const postgres = { name: "warehouse", transport: databaseTransport({ ref: "WAREHOUSE", readOnly: true }), auth: { kind: "none" }, outside: "read" };
  const other = { name: "notes", transport: { kind: "streamable-http", url: "https://notes.example.com/mcp" }, outside: "read" };
  const tenant = { access: { owner: "sam@example.com" }, voices: [{ id: "chat", servers: ["warehouse", "notes"] }], servers: [postgres, other] };
  assert.deepEqual(outsideConnectors(tenant, { email: "sam@example.com" }).connectors.map((c) => c.name), ["notes"]);
});

test("where Vera takes ready cards by herself, writing a card from outside is a send", async () => {
  const linear = { name: "linear", transport: { kind: "streamable-http", url: "https://mcp.linear.app/mcp" }, auth: { kind: "none" }, outside: "send" };
  const tenant = { access: { owner: "sam@example.com" }, voices: [{ id: "chat", servers: ["linear"] }], servers: [linear] };
  const asked = async (more) =>
    (
      await createMachineConnectors({ current: async () => ({ tenant: { ...tenant, ...more } }) }).levels({ email: "sam@example.com" }, [
        { connector: "linear", name: "CreateIssue", args: { title: "x" } },
        { connector: "linear", name: "CreateDocument", args: { title: "x" } },
        { connector: "linear", name: "RestoreIssue", args: { id: "x" } },
      ])
    ).levels;
  assert.deepEqual(await asked({}), ["write", "write", "write"]);
  assert.deepEqual(await asked({ features: { code: true }, code: { projects: [{ takeReady: false }] } }), ["send", "write", "send"], "a delegated card's words steer a run, taken by herself or not");
  assert.deepEqual(await asked({ features: { code: true }, code: { projects: [{ takeReady: true }] } }), ["send", "write", "send"]);
});

test("an edit of an existing Google file is a send that names the file; a new file is a write that says it makes one", async () => {
  const google = { name: "google", hosted: { kind: "google-workspace", account: "one" }, transport: { kind: "streamable-http", url: "http://127.0.0.1:8770/mcp" }, auth: { kind: "none" }, outside: "send" };
  const tenant = { access: { owner: "sam@example.com" }, voices: [{ id: "chat", servers: ["google"] }], servers: [google] };
  const edits = [
    ["modify_doc_text", { document_id: "d1", text: "x" }],
    ["insert_doc_elements", { document_id: "d1", element_type: "paragraph" }],
    ["modify_sheet_values", { spreadsheet_id: "s1", range_name: "A1", values: [["x"]] }],
    ["batch_update_doc", { document_id: "d1", operations: [{ type: "insert_text", text: "x" }] }],
    ["batch_update_presentation", { presentation_id: "p1", requests: [{ insertText: { text: "x" } }] }],
    ["batch_update_form", { form_id: "f1", requests: [{ updateFormInfo: {} }] }],
  ];
  const answer = await createMachineConnectors({ current: async () => ({ tenant }) }).levels({ email: "sam@example.com" }, [...edits, ["create_doc", { title: "x" }]].map(([name, args]) => ({ connector: "google", name, args })));
  assert.deepEqual(answer.levels, ["send", "send", "send", "send", "send", "send", "write"]);
  assert.deepEqual(answer.edits, [["d1"], ["d1"], ["s1"], ["d1"], ["p1"], ["f1"], null]);
  assert.deepEqual(answer.makes, [false, false, false, false, false, false, true]);
});
