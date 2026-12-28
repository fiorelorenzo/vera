import assert from "node:assert/strict";
import { test } from "node:test";
import { LIBRECHAT_OWN_TOOLS, ASK_TOOLS, PICTURE_TOOLS } from "./tool-cost.mjs";
import { delegatedExtras, voiceTools } from "./voice-tools.mjs";

const DOOR = "repo_tree_mcp_code-reader";
const READER = [DOOR, "repo_read_mcp_code-reader"];
const MAIL = "search_mcp_mail";
const costs = Object.fromEntries([[MAIL, 1000], [DOOR, 400], [READER[1], 400]].map(([key, estimate]) => [key, { estimate }]));
const ASKS = ASK_TOOLS.ask_user_question + ASK_TOOLS.present;
const { tool_search: SEARCH, subagent: SPAWN } = LIBRECHAT_OWN_TOOLS;

const voice = (ceiling, more = {}) => ({ id: "chat", eager: [MAIL], servers: ["mail", "code-reader"], ceiling, ...more });
const fit = (of, mounted = [MAIL, ...READER], more = {}) => voiceTools(of, mounted, { costs, known: {}, reader: true, ...more });

test("what a delegated run loads besides its eager set is priced, for a voice another delegates to alone", () => {
  const RUN = "run_mcp_workspace";
  const RECALL = "recall_mcp_memory";
  const tenant = { servers: [{ name: "workspace" }, { name: "memory", memory: "personal" }, { name: "mail" }], voices: [voice(1, { subagents: { childVoices: ["client"] } }), voice(1, { id: "client" })] };
  const set = { mounted: [MAIL, RUN, RECALL], eager: [MAIL], costs: { [RUN]: { estimate: 700 } }, known: {} };
  const extra = delegatedExtras(tenant, tenant.voices[1], set);
  assert.deepEqual([extra.keys, extra.total, extra.unmeasured], [[RUN, RECALL], 700, [RECALL]]);
  assert.equal(delegatedExtras(tenant, tenant.voices[0], set), null);
  assert.equal(delegatedExtras(tenant, tenant.voices[1], { ...set, eager: [MAIL, RUN, RECALL] }), null);
});

test("the door is loaded where it fits, else it waits, else the voice goes without the reader", () => {
  assert.deepEqual(fit(voice(1000 + 400 + SEARCH)).eager, [MAIL, DOOR]);
  const waiting = fit(voice(1000 + SEARCH));
  assert.deepEqual([waiting.eager, waiting.mounted, waiting.noRoom], [[MAIL], [MAIL, ...READER], undefined]);
  // Nothing was deferred, so the reader alone would bring `tool_search` over the ceiling.
  const without = fit(voice(1000 + SEARCH - 1));
  assert.deepEqual([without.eager, without.mounted, without.total, without.noRoom], [[MAIL], [MAIL], 1000, true]);
});

test("the door is priced with everything the voice really holds, and never costs it its ask tools", () => {
  const subagents = { enabled: true };
  const real = 1000 + SEARCH + SPAWN + PICTURE_TOOLS.generate_picture;
  const full = fit(voice(real + 400 - 1, { pictures: true }), undefined, { subagents });
  assert.deepEqual([full.eager, full.noRoom], [[MAIL], undefined]);
  assert.ok(full.total <= real + 400 - 1);

  const asking = fit(voice(1000 + SEARCH + ASKS + 399, { asks: true }));
  assert.deepEqual([asking.eager, asking.asking.asks], [[MAIL], true]);
  const tight = fit(voice(1000 + ASKS + 10, { asks: true }));
  assert.deepEqual([tight.mounted, tight.asking.asks, tight.noRoom], [[MAIL], true, true]);
});

test("a helper that loaded everything keeps that, and a server of the same name that is not the reader is left alone", () => {
  // Without the reader its one tool fits loaded; with it they do not all fit, and nothing would load.
  const helper = fit(voice(1500, { helperOf: "main", eager: [] }));
  assert.deepEqual([helper.mounted, helper.eager, helper.noRoom], [[MAIL], [MAIL], true]);
  const theirs = voiceTools(voice(1000), [MAIL, ...READER], { costs, known: {} });
  assert.deepEqual([theirs.mounted, theirs.noRoom], [[MAIL, ...READER], undefined]);
});

test("the reader never takes the room of the door to planning", () => {
  const PLAN = "plan_start_mcp_planning";
  const priced = { ...costs, [PLAN]: { estimate: 500 } };
  const fitted = voiceTools(voice(1000 + SEARCH + 500), [MAIL, PLAN, ...READER], { costs: priced, known: {}, reader: true });
  assert.deepEqual([fitted.eager, fitted.mounted.includes(DOOR), fitted.noRoom], [[MAIL, PLAN], true, undefined]);
});
