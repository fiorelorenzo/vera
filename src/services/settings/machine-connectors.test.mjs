// The connectors a connected machine receives (`machine-connectors.mjs`).
import test from "node:test";
import assert from "node:assert/strict";
import { clientOfVoice, createMachineConnectors, holdsTool, machineConnectors } from "./machine-connectors.mjs";

const http = (name, extra = {}) => ({ name, transport: { kind: "streamable-http", url: `https://${name}.example.com/mcp` }, ...extra });

const tenant = {
  access: { owner: "owner@example.com", member: { grants: [], voices: ["none"], connectors: ["none"] } },
  roles: [
    { name: "Staff", admin: false, members: ["ben@example.com"], grants: [], voices: ["chat"], connectors: ["linear-homebase", "mail-homebase"] },
    { name: "Studio", admin: false, members: ["ann@example.com"], grants: [], voices: ["chat", "acme"], connectors: ["linear-acme", "notes-ann"] },
  ],
  servers: [
    http("memory", { memory: "personal" }),
    http("team-memory", { memory: "group" }),
    http("dispatch"),
    http("skills"),
    http("browser", { owner: "owner@example.com" }),
    http("browser-acme", { owner: "owner@example.com" }),
    http("linear-homebase"),
    http("mail-homebase"),
    http("linear-acme"),
    http("notes-ann", { owner: "ann@example.com" }),
    http("unmounted"),
  ],
  voices: [
    {
      id: "chat",
      label: { en: "Chat", it: "Chat" },
      servers: ["memory", "dispatch", "skills", "browser", "linear-homebase", "mail-homebase", "notes-ann"],
      deny: { "linear-homebase": ["delete_issue"] },
      keep: {},
    },
    {
      id: "acme",
      label: "Acme",
      client: "acme",
      servers: ["memory", "browser-acme", "linear-acme", "linear-homebase"],
      deny: { "linear-homebase": ["delete_issue", "create_issue"] },
      keep: {},
    },
  ],
};

const names = (answer) => answer.connectors.map((connector) => connector.name);

test("a person gets the connectors they reach and a voice of theirs mounts, and never a service, a memory mount or a browser", () => {
  const owner = machineConnectors(tenant, { email: "owner@example.com" });
  assert.deepEqual(names(owner), ["linear-homebase", "mail-homebase", "linear-acme"]);
});

test("each connector carries the voices that mount it and the client each works for", () => {
  const owner = machineConnectors(tenant, { email: "owner@example.com" });
  const linear = owner.connectors.find((connector) => connector.name === "linear-homebase");
  assert.deepEqual(
    linear.voices.map(({ id, label, client }) => ({ id, label, client })),
    [
      { id: "chat", label: "Chat", client: null },
      { id: "acme", label: "Acme", client: "acme" },
    ],
  );
  const acme = owner.connectors.find((connector) => connector.name === "linear-acme");
  assert.deepEqual(acme.voices.map(({ id, client }) => ({ id, client })), [{ id: "acme", client: "acme" }]);
});

test("a role's connectors and voices bound what a person has: a connector no voice of theirs mounts is not theirs", () => {
  assert.deepEqual(names(machineConnectors(tenant, { email: "ben@example.com" })), ["linear-homebase", "mail-homebase"]);
  // Ann's role lists linear-acme, which only the voice she may use (acme) mounts; she reaches no shared connector of the chat voice.
  assert.deepEqual(names(machineConnectors(tenant, { email: "ann@example.com" })), ["linear-acme", "notes-ann"]);
  assert.deepEqual(names(machineConnectors(tenant, { email: "nobody@example.com" })), []);
});

test("a personal connector is its owner's alone, whatever role anyone else holds", () => {
  assert.ok(!names(machineConnectors(tenant, { email: "owner@example.com" })).includes("notes-ann"));
  assert.ok(!names(machineConnectors(tenant, { email: "ben@example.com" })).includes("notes-ann"));
  assert.ok(names(machineConnectors(tenant, { email: "ann@example.com" })).includes("notes-ann"));
});

test("holdsTool: a tool is held while any voice that mounts the connector holds it; keep wins over deny", () => {
  const linear = machineConnectors(tenant, { email: "owner@example.com" }).connectors.find((connector) => connector.name === "linear-homebase");
  assert.equal(holdsTool(linear, "list_issues"), true);
  assert.equal(holdsTool(linear, "delete_issue"), false, "both voices deny it");
  assert.equal(holdsTool(linear, "create_issue"), true, "the chat voice does not deny it");
  assert.equal(holdsTool(linear, "DeleteIssue"), false, "a denied tool stays denied when its maker writes the name another way");
  const keeping = { name: "mail", voices: [{ deny: ["a"], keep: ["a_mcp_mail"] }] };
  assert.equal(holdsTool(keeping, "a"), true, "the allowlist names tool keys");
  assert.equal(holdsTool(keeping, "b"), false);
  assert.equal(holdsTool({ name: "mail", voices: [{ deny: [], keep: null }, { deny: [], keep: ["only_mcp_mail"] }] }, "x"), true);
});

test("clientOfVoice reads the client from a tagged memory mount, null for a voice of the person's own", () => {
  assert.equal(clientOfVoice(tenant, "acme"), "acme");
  assert.equal(clientOfVoice(tenant, "chat"), null);
  assert.equal(clientOfVoice(tenant, "missing"), null);
});

test("the service lists nothing while the configuration does not load", async () => {
  assert.deepEqual(await createMachineConnectors({ current: async () => ({ tenant: null }) }).list({ email: "owner@example.com" }), { connectors: [] });
  assert.deepEqual(names(await createMachineConnectors({ current: async () => ({ tenant }) }).list({ email: "ben@example.com" })), ["linear-homebase", "mail-homebase"]);
});

test("a connector's machine scope keeps it off a machine, and the web search is off every machine unless the file says so", () => {
  const tenant = {
    access: { roles: { member: { connectors: ["*"] } }, defaultRole: "member" },
    voices: [{ id: "chat", label: "Chat", servers: ["listed", "nowhere", "everywhere", "websearch"] }],
    servers: [{ name: "listed", machines: ["ada@example.com/laptop"] }, { name: "nowhere", machines: "none" }, { name: "everywhere" }, { name: "websearch" }],
  };
  const names = (machine) => machineConnectors(tenant, { email: "ada@example.com" }, machine).connectors.map((connector) => connector.name);
  assert.deepEqual(names("laptop"), ["listed", "everywhere"]);
  assert.deepEqual(names("desktop"), ["everywhere"]);
  tenant.servers[3].machines = "all";
  assert.deepEqual(names("desktop"), ["everywhere", "websearch"]);
});

test("a connector no voice mounts reaches the machines the file names it for, with every tool, and no other", () => {
  const tenant = { access: { roles: { member: { connectors: ["*"] } }, defaultRole: "member" }, voices: [{ id: "chat", label: "Chat", servers: [] }], servers: [{ name: "unused", machines: ["ada@example.com/laptop"] }, { name: "idle" }] };
  const on = (machine) => machineConnectors(tenant, { email: "ada@example.com" }, machine).connectors;
  assert.deepEqual(on("laptop").map((connector) => connector.name), ["unused"]);
  assert.equal(holdsTool(on("laptop")[0], "anything"), true);
  assert.deepEqual(on("desktop"), []);
  // Mounted on a voice this person cannot use: its limits are that voice's, so it is not theirs to have whole.
  tenant.access.member = { voices: ["chat"] };
  tenant.voices.push({ id: "client", label: "Client", servers: ["unused"], deny: { unused: ["delete"] } });
  assert.deepEqual(on("laptop"), []);
});

test("a service on the installation's own address reaches no machine until the file names it, unlike an outside or a hosted connector", () => {
  const at = (name, url, extra = {}) => ({ name, transport: { kind: "streamable-http", url }, ...extra });
  const tenant = {
    access: { member: { connectors: ["*"] } },
    voices: [{ id: "chat", label: "Chat", servers: ["new-service", "by-name", "outside", "google"] }],
    servers: [at("new-service", "http://127.0.0.1:8399/mcp"), at("by-name", "http://indexer:8400/mcp"), at("outside", "https://mcp.example.com/mcp"), at("google", "http://127.0.0.1:8780/mcp", { hosted: { kind: "google-workspace" } })],
  };
  const names = () => machineConnectors(tenant, { email: "ada@example.com" }, "laptop").connectors.map((connector) => connector.name);
  assert.deepEqual(names(), ["outside", "google"]);
  tenant.servers[0].machines = "all";
  assert.deepEqual(names(), ["new-service", "outside", "google"]);
});
