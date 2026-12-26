// What a chat runs without a card on a connector the product knows (`chat.mjs`). What each call then does is tested by its arguments in the
// head (`apps/librechat/packages/api/src/agents/hitl/chat.spec.ts`), on the policy kept here: `VERA_UPDATE_FIXTURES=1 node --test <this file>` writes it again.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, writeFileSync } from "node:fs";
import { chatPolicy, chatRules } from "./chat.mjs";
import { ENTRIES } from "./entries.mjs";

const FIXTURE = new URL("../../../../apps/librechat/packages/api/src/agents/hitl/chatPolicy.fixture.json", import.meta.url);
const EVERY = new URL("../../../../apps/librechat/packages/api/src/agents/hitl/chatPolicyEvery.fixture.json", import.meta.url);

const gated = (name, url, fields = {}) => ({
  name,
  transport: { kind: "streamable-http", url },
  gateUnclassified: true,
  readTools: [],
  writeTools: [],
  approval: { ask: [], deny: [] },
  ...fields,
});
const catalog = (id, name, fields) => {
  const entry = ENTRIES.find((each) => each.id === id);
  return gated(name, entry.url ?? "http://127.0.0.1:8771/mcp", { ...(entry.url ? {} : { hosted: { kind: entry.auth.hosted } }), readTools: [...entry.readTools], ...fields });
};
const WIX = "https://mcp.wix.com/mcp";

test("the policy the head's specs judge calls with is the one the render writes", () => {
  const policy = chatPolicy([catalog("google-workspace", "google"), catalog("linear", "linear"), catalog("atlassian", "jira"), gated("wix", WIX)], "/watch.json");
  const text = `${JSON.stringify(policy, null, 1)}\n`;
  if (process.env.VERA_UPDATE_FIXTURES) writeFileSync(FIXTURE, text);
  assert.equal(readFileSync(FIXTURE, "utf8"), text);
});

test("the policy of a tenant with every connector of the catalog is the one the head's schema is tested on: a head refuses its whole file for one bad field", () => {
  const policy = chatPolicy([...ENTRIES.map((entry) => catalog(entry.id, entry.id)), gated("wix", WIX)], "/watch.json");
  const text = `${JSON.stringify(policy, null, 1)}\n`;
  if (process.env.VERA_UPDATE_FIXTURES) writeFileSync(EVERY, text);
  assert.equal(readFileSync(EVERY, "utf8"), text);
});

test("what the tenant file says wins: a tool it lists, a read it left out, a connector it sorted", () => {
  const asked = chatRules(catalog("linear", "linear", { writeTools: ["Delete*"] }));
  assert.ok(!asked.writeCalls.some((rule) => rule.tools.some((tool) => tool.startsWith("Delete"))));

  const google = ENTRIES.find((entry) => entry.id === "google-workspace");
  const narrowed = chatRules(catalog("google-workspace", "google", { readTools: google.readTools.filter((tool) => tool !== "search_gmail_messages") }));
  assert.ok(narrowed.except.includes("search_gmail_messages"), "its own word does not bring it back");
  assert.ok(!narrowed.reads.includes("search_gmail_messages"));
  for (const link of ["get_gmail_attachment_content", "get_drive_file_download_url"]) assert.ok(!chatRules(catalog("google-workspace", "google", { readTools: [] })).reads.includes(link));

  const sorted = chatRules(gated("wix", WIX, { readTools: ["ListWixSites"] }));
  assert.deepEqual([sorted.reads, sorted.hinted], [[], false]);
});

test("an open server and one the product does not know are left as they are", () => {
  assert.equal(chatRules(gated("wix", WIX, { gateUnclassified: false })), undefined);
  assert.equal(chatRules(gated("other", "https://mcp.example.com/mcp")), undefined);
});
