import { test } from "node:test";
import assert from "node:assert/strict";
import { answerPrompt, hostTools } from "./host-tools.mjs";

test("what the service refuses is an error of the call and changes nothing, and a handoff carries what the runner saw, not what the agent said", async () => {
  const calls = [];
  let ok = false;
  const service = {
    ask: async () => ({ ok, say: ok ? "sent" : "no" }),
    handoff: async (observed, input) => (calls.push([observed, input]), { ok, say: "checked" }),
  };
  const { tools, outcome } = hostTools({ service, observe: async () => ({ head: "seen", openItems: [] }) });
  const tool = (name) => tools.find((candidate) => candidate.name === name);
  await assert.rejects(tool("ask_owner").execute({ question: "q" }), /no/);
  assert.deepEqual(outcome, { asked: false, handedOff: false });
  ok = true;
  assert.equal(await tool("ask_owner").execute({ question: "q" }), "sent");
  await tool("handoff_ready").execute({ summary: "s", head: "claimed" });
  assert.deepEqual(calls[0][0], { head: "seen", openItems: [] });
  assert.deepEqual(outcome, { asked: true, handedOff: true });
  assert.match(answerPrompt({ question: "q?", answer: "yes" }), /You asked: q\?\n\nAnswer: yes/);
});

test("ask_owner asks for one short sentence, with the detail and what follows from each choice apart", () => {
  const { tools } = hostTools({ service: {}, observe: async () => ({}) });
  const { parameters } = tools.find((tool) => tool.name === "ask_owner");
  assert.match(parameters.properties.question.description, /one short sentence/);
  assert.match(parameters.properties.context.description, /follows from each choice/);
});
