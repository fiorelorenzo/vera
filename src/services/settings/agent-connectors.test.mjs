// What a person's own agent may use of a connector, on an invented tenant: what only reads, what every voice denies, and the
// connectors whose calls cannot be told ahead.
import test from "node:test";
import assert from "node:assert/strict";
import { agentConnectorTools } from "./agent-connectors.mjs";
import { ENTRIES } from "./connector-catalog/entries.mjs";

const lists = { approval: { ask: [], deny: [] }, writeTools: [], readTools: [], readCalls: [], askCalls: [] };
const server = (name, extra = {}) => ({ name, transport: { url: "http://127.0.0.1:1/mcp", kind: "streamable-http" }, ...lists, ...extra });
const tenant = (voices, servers) => ({ access: { owner: "owner@example.com" }, servers, voices });
const owner = { email: "owner@example.com" };
const listed = (...names) => names.map((name) => (typeof name === "string" ? { name } : name));
const ask = (doc, tools, watch) => agentConnectorTools(doc, owner, { tools }, watch).servers;

test("only a read the file or an accepted declaration names reads, never a tool the file says asks or writes", () => {
  const own = server("own", { gateUnclassified: true, readTools: ["get_*"], writeTools: ["get_and_mark"], approval: { ask: ["peek"], deny: [] } });
  const tools = { own: listed("get_item", "get_and_mark", { name: "peek", readOnly: true }, { name: "declared", readOnly: true }, { name: "declared_later", readOnly: true }, "drop_item") };
  const watch = { version: 1, servers: { own: { hinted: ["declared", "peek"] } } };
  assert.deepEqual(ask(tenant([], [own]), tools, watch), { own: { reads: ["get_item", "declared"], denied: [] } });
});

test("what the product knows to only read on a gated connector reads too, beside what its file lists", () => {
  const board = server("board", { transport: { url: "https://mcp.linear.app/mcp", kind: "streamable-http" }, gateUnclassified: true, readTools: [...ENTRIES.find((entry) => entry.id === "linear").readTools] });
  const { reads } = ask(tenant([], [board]), { board: listed("ListIssues", "ViewImage", "DeleteIssue") }).board;
  assert.deepEqual(reads, ["ListIssues", "ViewImage"]);
});

test("a tool every voice that mounts the server denies stays denied, and one some voice holds does not", () => {
  const box = server("box", { gateUnclassified: true, readTools: ["get_a", "get_b"] });
  const doc = tenant(
    [
      { id: "chat", servers: ["box"], deny: { box: ["wipe", "get_a", "send"] } },
      { id: "acme", servers: ["box"], keep: { box: ["send_mcp_box"] } },
      { id: "other", servers: [] },
    ],
    [box],
  );
  assert.deepEqual(ask(doc, { box: listed("get_a", "get_b", "send", "wipe") }).box, { reads: ["get_b"], denied: ["get_a", "wipe"] });
});

test("a server no voice mounts has its own rules alone, and one the file does not declare nothing known to read", () => {
  const mine = server("mine", { owner: "owner@example.com", gateUnclassified: true, readTools: ["look"] });
  const doc = tenant([{ id: "chat", servers: [] }], [mine]);
  assert.deepEqual(ask(doc, { mine: listed("look", "send"), added: listed({ name: "look", readOnly: true }) }), {
    mine: { reads: ["look"], denied: [] },
    added: { reads: [], denied: [] },
  });
});

test("a browser mount is told apart only as it runs, and the product's web search only reads", () => {
  const web = server("websearch", { auth: { kind: "header", ref: "WEBSEARCH_API_KEY" } });
  const doc = tenant([{ id: "chat", servers: ["browser", "websearch"] }], [server("browser"), web]);
  assert.deepEqual(ask(doc, { browser: listed("take_snapshot", "click"), websearch: listed("web_search", "web_fetch", "other") }), {
    browser: { reads: [], denied: [], writeOnly: true },
    websearch: { reads: ["web_search", "web_fetch"], denied: [] },
  });
});

test("a connector the person does not reach is not answered", () => {
  const theirs = server("theirs", { owner: "someone@example.com" });
  assert.deepEqual(ask(tenant([], [theirs]), { theirs: listed("look") }), {});
});
