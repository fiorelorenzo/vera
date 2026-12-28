// What a person's own agent may use of a connector, on an invented tenant: what only reads, what every voice denies, and the
// connectors whose calls cannot be told ahead.
import test from "node:test";
import assert from "node:assert/strict";
import { agentConnectorCall, agentConnectorTools } from "./agent-connectors.mjs";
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
  assert.deepEqual(ask(tenant([], [own]), tools, watch), { own: { reads: ["get_item", "declared"], prepares: ["get_item", "declared"], judged: [], denied: [] } });
});

test("a read the file writes without the server's own name in front is a read all the same", () => {
  const box = server("box", { gateUnclassified: true, readTools: ["look"] });
  assert.deepEqual(ask(tenant([], [box]), { box: listed("box_look", "box_drop") }).box.reads, ["box_look"]);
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
  const { reads, denied } = ask(doc, { box: listed("get_a", "get_b", "send", "wipe") }).box;
  assert.deepEqual([reads, denied], [["get_b"], ["get_a", "wipe"]]);
});

test("a server no voice mounts has its own rules alone, and one the file does not declare nothing known to read", () => {
  const mine = server("mine", { owner: "owner@example.com", gateUnclassified: true, readTools: ["look"] });
  const doc = tenant([{ id: "chat", servers: [] }], [mine]);
  assert.deepEqual(ask(doc, { mine: listed("look", "send"), added: listed({ name: "look", readOnly: true }) }), {
    mine: { reads: ["look"], prepares: ["look"], judged: [], denied: [] },
    added: { reads: [], prepares: [], judged: [], denied: [] },
  });
});

test("a browser mount is told apart only as it runs, and the product's web search only reads", () => {
  const web = server("websearch", { auth: { kind: "header", ref: "WEBSEARCH_API_KEY" } });
  const doc = tenant([{ id: "chat", servers: ["browser", "websearch"] }], [server("browser"), web]);
  assert.deepEqual(ask(doc, { browser: listed("take_snapshot", "click"), websearch: listed("web_search", "web_fetch", "other") }), {
    browser: { reads: [], prepares: [], judged: [], denied: [], writeOnly: true },
    websearch: { reads: ["web_search", "web_fetch"], prepares: ["web_search", "web_fetch"], judged: [], denied: [] },
  });
});

test("a connector the person does not reach is not answered", () => {
  const theirs = server("theirs", { owner: "someone@example.com" });
  assert.deepEqual(ask(tenant([], [theirs]), { theirs: listed("look") }), {});
});

const catalogServer = (id, extra = {}) => {
  const entry = ENTRIES.find((each) => each.id === id);
  const where = entry.auth.kind === "hosted" ? { hosted: { kind: entry.auth.hosted }, transport: { url: "http://127.0.0.1:8770/mcp", kind: "streamable-http" } } : { transport: { url: entry.url, kind: "streamable-http" } };
  return server(id, { ...where, gateUnclassified: true, readTools: [...entry.readTools], ...extra });
};

test("reads and prepares changes what the catalog classifies, never what deletes, archives, restores, sends, publishes, shares or pays", () => {
  const linear = catalogServer("linear");
  const google = catalogServer("google-workspace");
  const stripe = catalogServer("stripe");
  const doc = tenant([], [linear, google, stripe]);
  const answer = ask(doc, {
    linear: listed("CreateIssue", "PinDocument", "DeleteIssue", "RestoreIssue", "RetireIssueLabel", "PostComment", "ShareDocument", "DeleteAutomation", "NewSinceTheCatalog"),
    "google-workspace": listed("create_doc", "draft_gmail_message", "send_gmail_message", "set_publish_settings", "manage_drive_access", "something_new"),
    stripe: listed("stripe_api_write"),
  });
  assert.deepEqual(answer.linear.prepares, ["CreateIssue", "PinDocument"]);
  assert.deepEqual(answer.linear.judged, ["CreateIssue"]);
  assert.deepEqual(answer["google-workspace"].prepares, ["create_doc", "draft_gmail_message"]);
  assert.deepEqual(answer.stripe.prepares, []);
});

test("a call of a change is judged by its arguments", () => {
  const doc = tenant([], [catalogServer("linear"), catalogServer("google-workspace"), server("own", { gateUnclassified: true, readTools: ["look"] })]);
  const may = (name, tool, args) => agentConnectorCall(doc, owner, { server: name, tool, args }).prepares;
  const google = (tool, args) => may("google-workspace", tool, args);
  assert.equal(may("linear", "UpdateIssue", { id: "A-1", title: "x" }), true);
  assert.equal(may("linear", "UpdateIssue", { id: "A-1", isArchived: true }), false);
  assert.equal(may("linear", "UpdateInboxNotification", { id: "n", isArchived: false }), false);
  assert.equal(may("linear", "DeleteIssue", { id: "A-1" }), false);
  assert.equal(google("modify_gmail_message_labels", { message_id: "m", add_label_ids: ["STARRED"] }), true);
  for (const labels of [{ add_label_ids: ["TRASH"] }, { add_label_ids: ["SPAM"] }, { remove_label_ids: ["INBOX"] }, { remove_label_ids: "[\"TRASH\"]" }]) assert.equal(google("modify_gmail_message_labels", { message_id: "m", ...labels }), false, JSON.stringify(labels));
  assert.equal(google("modify_sheet_values", { spreadsheet_id: "s", values: [["a"]] }), true);
  assert.equal(google("modify_sheet_values", { spreadsheet_id: "s", clear_values: true }), false);
  assert.equal(google("update_drive_file", { file_id: "f", name: "new" }), true);
  for (const trashed of [true, false]) assert.equal(google("update_drive_file", { file_id: "f", trashed }), false);
  assert.equal(google("find_and_replace_doc", { document_id: "d", find_text: "a", replace_text: "" }), false);
  assert.equal(google("manage_event", { action: "create", summary: "s" }), true);
  assert.equal(google("manage_event", { action: "create", attendees: ["a@example.com"] }), false);
  assert.equal(may("own", "look", {}), true);
  assert.equal(may("own", "drop", {}), false);
  assert.equal(may("absent", "look", {}), false);
});
