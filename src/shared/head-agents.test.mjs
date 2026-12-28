import { test } from "node:test";
import assert from "node:assert/strict";
import { headAgents } from "./head-agents.mjs";

test("the head's agents are read past the first page, with the query on every one", async () => {
  const asked = [];
  const pages = [{ data: [{ id: "agent_own_1" }], has_more: true, after: "c 1" }, { data: [{ id: "agent_voice" }], has_more: false }];
  const fetchImpl = async (url) => {
    asked.push(url);
    return { ok: true, json: async () => pages[asked.length - 1] };
  };
  const agents = await headAgents({ base: "http://head", headers: {}, query: "&category=x", fetchImpl });
  assert.deepEqual(agents.map((agent) => agent.id), ["agent_own_1", "agent_voice"]);
  assert.deepEqual(asked, ["http://head/api/agents?limit=100&category=x", "http://head/api/agents?limit=100&category=x&cursor=c%201"]);
});

test("a page that did not answer fails the whole list, naming the page", async () => {
  let calls = 0;
  const fetchImpl = async () => (++calls === 1 ? { ok: true, json: async () => ({ data: [{ id: "agent_1" }], has_more: true, after: "c" }) } : { ok: false, status: 429, json: async () => ({}) });
  await assert.rejects(headAgents({ base: "http://head", headers: {}, fetchImpl }), /page 2 \(\/api\/agents\?limit=100&cursor=c\) answered 429/);
});
