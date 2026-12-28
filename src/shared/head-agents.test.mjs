import { test } from "node:test";
import assert from "node:assert/strict";
import { headAgents } from "./head-agents.mjs";

test("the head's agents are read past the first page, with the query on every one", async () => {
  const asked = [];
  const pages = [{ data: [{ id: "agent_own_1" }], has_more: true, after: "c 1" }, { data: [{ id: "agent_voice" }], has_more: false }];
  const fetchImpl = async (url) => {
    asked.push(url);
    return { json: async () => pages[asked.length - 1] };
  };
  const agents = await headAgents({ base: "http://head", headers: {}, query: "&category=x", fetchImpl });
  assert.deepEqual(agents.map((agent) => agent.id), ["agent_own_1", "agent_voice"]);
  assert.deepEqual(asked, ["http://head/api/agents?limit=100&category=x", "http://head/api/agents?limit=100&category=x&cursor=c%201"]);
});
