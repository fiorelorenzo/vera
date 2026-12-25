// What Vera's check is allowed to ask, on an invented tenant: each voice its own mounts, only tools known to read and that the voice holds.
import test from "node:test";
import assert from "node:assert/strict";
import { initiativeSources } from "./initiative-sources.mjs";

const google = { name: "post", hosted: { kind: "google-workspace" }, transport: { url: "http://127.0.0.1:9001/mcp" } };
const tracker = { name: "board", transport: { url: "https://mcp.linear.app/mcp" } };
const tenant = (voices, servers = [google, tracker]) => ({ access: { owner: "owner@example.com" }, servers, voices });
const kinds = (answer, id) => answer.voices.find((voice) => voice.id === id).sources.map((source) => `${source.server}:${source.kind}`);
const ask = (doc) => initiativeSources(doc, { email: "owner@example.com" });

test("each voice is asked only about the connectors it mounts", () => {
  const answer = ask(tenant([{ id: "chat", servers: ["post"] }, { id: "acme", servers: ["board"] }]));
  assert.deepEqual(kinds(answer, "chat"), ["post:mail", "post:calendar"]);
  assert.deepEqual(kinds(answer, "acme"), ["board:tracker"]);
});

test("a tool the voice does not hold, or that the file says asks or writes, is never named", () => {
  const denied = ask(tenant([{ id: "chat", servers: ["post"], deny: { post: ["search_gmail_messages"] } }]));
  assert.deepEqual(kinds(denied, "chat"), ["post:calendar"]);
  const asks = ask(tenant([{ id: "chat", servers: ["post"] }], [{ ...google, approval: { ask: ["get_events"] } }]));
  assert.deepEqual(kinds(asks, "chat"), ["post:mail"]);
  const writes = ask(tenant([{ id: "chat", servers: ["board"] }], [{ ...tracker, writeTools: ["ListIssues", "list_issues"] }]));
  assert.deepEqual(kinds(writes, "chat"), []);
});

test("a server the catalog does not know gives no probe", () => {
  assert.deepEqual(kinds(ask(tenant([{ id: "chat", servers: ["own"] }], [{ name: "own", transport: { url: "http://127.0.0.1:1/mcp" } }])), "chat"), []);
});
