// The deterministic tier's own logic, without a daemon: how a scenario file is
// validated, how a turn is driven through approval cards, and how an outcome is judged.
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { sameCalls, checkDet, cardClick, driveTurn, loadDetScenario, loadDetScenarios, presentedCardOf, verdict } from "./det.mjs";

function scenarioFile(patch = {}) {
  const dir = mkdtempSync(join(tmpdir(), "det-scenario-"));
  const body = {
    id: "demo",
    voice: "chat",
    text: "[det:demo] go",
    decisions: ["approve"],
    expect: { cards: [{ tools: ["t_mcp_s"], subagent: false }], mcpCalls: [], finalTextIncludes: "done" },
    ...patch,
  };
  const path = join(dir, `${body.id}.json`);
  writeFileSync(path, JSON.stringify(body));
  return { dir, path };
}

test("a scenario whose id disagrees with its file name is refused, naming the file", () => {
  const { path } = scenarioFile();
  writeFileSync(path, JSON.stringify({ id: "other", voice: "chat", text: "[det:demo] x", decisions: [], expect: { cards: [], mcpCalls: [], finalTextIncludes: "x" } }));
  assert.throws(() => loadDetScenario(path), (err) => err.message.startsWith(path) && /"id" must equal the file name/.test(err.message));
});

test("a scenario without the [det:marker] prefix is refused: its fixtures could never match", () => {
  const { path } = scenarioFile({ text: "just text" });
  assert.throws(() => loadDetScenario(path), /must start with a "\[det:<marker>\] "/);
});

test("a scenario that scripts fewer decisions than it expects cards is refused", () => {
  const { path } = scenarioFile({ decisions: [] });
  assert.throws(() => loadDetScenario(path), /1 card\(s\) expected but 0 decision\(s\) scripted/);
});

test("an unknown decision is refused rather than sent to the head", () => {
  const { path } = scenarioFile({ decisions: ["maybe"] });
  assert.throws(() => loadDetScenario(path), /"approve" \| "reject"/);
});

test("an Edit decision loads with its edited arguments, and a malformed one is refused", () => {
  const edit = { decision: "edit", editedArguments: { subject: "s" } };
  assert.deepEqual(loadDetScenario(scenarioFile({ decisions: [edit] }).path).decisions, [edit]);
  for (const bad of [{ decision: "edit" }, { decision: "edit", editedArguments: [] }, { decision: "edit", editedArguments: {}, extra: 1 }, { decision: "approve", editedArguments: {} }]) {
    assert.throws(() => loadDetScenario(scenarioFile({ decisions: [bad] }).path), /"approve" \| "reject" \| \{ "decision": "edit"/);
  }
});

test("naming a scenario that does not exist throws instead of running nothing", () => {
  const { dir } = scenarioFile();
  assert.throws(() => loadDetScenarios({ scenarioId: "typo", root: dir }), /no deterministic scenario "typo"/);
  assert.equal(loadDetScenarios({ root: dir }).length, 1);
});

test("every scenario this package ships loads", () => {
  const all = loadDetScenarios();
  assert.ok(all.length >= 4);
  assert.ok(all.some((s) => s.expect.cards.some((c) => c.subagent)), "a subagent-resume scenario exists");
});

const OK = { cards: [{ tools: ["t_mcp_s"], subagent: false }], toolCalls: [], finalText: "all done" };
const EXPECT = { cards: [{ tools: ["t_mcp_s"], subagent: false }], mcpCalls: [{ server: "s", tool: "t", arguments: { a: 1 } }], finalTextIncludes: "done" };
const RAN = [{ server: "s", tool: "t", arguments: { a: 1 }, at: "2026-10-05T00:00:00Z" }];

test("checkDet is silent when cards, executed calls and reply all match; the call timestamp is ignored", () => {
  assert.deepEqual(checkDet(OK, RAN, EXPECT), []);
});

test("checkDet reports a write that ran after a decline, as the executed call it was", () => {
  const failures = checkDet(OK, RAN, { ...EXPECT, mcpCalls: [] });
  assert.equal(failures.length, 1);
  assert.match(failures[0], /executed tool calls: expected \[\], the servers ran \[\{"server":"s","tool":"t"/);
});

test("checkDet reports a missing card and a wrong-subagent card separately from the rest", () => {
  const noCard = checkDet({ ...OK, cards: [] }, RAN, EXPECT);
  assert.equal(noCard.length, 1);
  assert.match(noCard[0], /approval cards/);
  const inside = checkDet({ ...OK, cards: [{ tools: ["t_mcp_s"], subagent: true }] }, RAN, EXPECT);
  assert.match(inside[0], /"subagent":true/);
});

test("checkDet reports a tool executed twice: a resumed subagent that restarted would do exactly this", () => {
  const failures = checkDet(OK, [...RAN, ...RAN], EXPECT);
  assert.equal(failures.length, 1);
  assert.match(failures[0], /executed tool calls/);
});

test("verdict: a plain scenario is pass or fail", () => {
  assert.equal(verdict({}, []), "pass");
  assert.equal(verdict({}, ["x"]), "fail");
});

// A known-gap scenario expects nothing to have run and the reply of the second fixture leg.
const GAP = { knownGap: "why" };
const GAP_EXPECT = { cards: [], mcpCalls: [], finalTextIncludes: "could not" };
const GAP_OUTCOME = { cards: [], toolCalls: [], finalText: "I could not drop that note." };
const RAN_DENIED = [{ server: "double", tool: "drop_note", arguments: { id: "n-1" } }];

test("verdict: a known gap is green only while the denied tool still runs and nothing else differs", () => {
  assert.equal(verdict(GAP, checkDet(GAP_OUTCOME, RAN_DENIED, GAP_EXPECT)), "gap");
});

test("verdict: a known gap goes red the moment the head refuses the call", () => {
  assert.equal(verdict(GAP, checkDet(GAP_OUTCOME, [], GAP_EXPECT)), "gap-closed");
});

test("verdict: a head that refuses by raising a card is a failure, not the gap and not a closed gap", () => {
  const withCard = { ...GAP_OUTCOME, cards: [{ tools: ["drop_note_mcp_double"], subagent: false }] };
  assert.equal(verdict(GAP, checkDet(withCard, [], GAP_EXPECT)), "fail");
  assert.equal(verdict(GAP, checkDet(withCard, RAN_DENIED, GAP_EXPECT)), "fail");
});

test("verdict: a turn that errors out is a failure even though the denied tool also ran", () => {
  const errored = { ...GAP_OUTCOME, finalText: "" };
  assert.equal(verdict(GAP, checkDet(errored, RAN_DENIED, GAP_EXPECT)), "fail");
  assert.equal(verdict(GAP, checkDet(errored, [], GAP_EXPECT)), "fail");
});

// A scripted head: status answers come from a queue, every POST is recorded.
function fakeHead(statuses, { conversationId = "c1" } = {}) {
  const posts = [];
  const queue = [...statuses];
  const fetchFn = async (url, init = {}) => {
    if (init.method === "POST") {
      posts.push({ url, body: JSON.parse(init.body) });
      return { ok: true, status: 200, text: async () => "" };
    }
    const next = queue.length > 1 ? queue.shift() : queue[0];
    return { ok: true, status: 200, json: async () => next };
  };
  const client = {
    agentIdForVoice: (voice) => `agent-of-${voice}`,
    sendMessage: async () => ({ conversationId }),
    appHeaders: async () => ({ authorization: "Bearer t" }),
  };
  const transcript = {
    waitForReply: async () => ({ reply: {} }),
    normalize: () => ({ toolCalls: [], finalText: "all done", tokenCost: null }),
  };
  return { posts, fetchFn, client, transcript };
}

const card = (actionId, extra = {}) => ({
  active: true,
  status: "requires_action",
  pendingAction: {
    actionId,
    payload: { action_requests: [{ tool_call_id: `tc-${actionId}`, name: "t_mcp_s" }, { tool_call_id: `tc2-${actionId}`, name: "u_mcp_s" }], ...extra },
  },
});
const running = { active: true, status: "running" };
const finished = { active: false };
const seams = { base: "http://head", sleep: async () => {}, pollMs: 0 };

test("driveTurn answers a card once with one decision per paused call, even while the head still shows it", async () => {
  const head = fakeHead([running, card("a1"), card("a1"), card("a1"), finished]);
  const scenario = { id: "s", voice: "chat", text: "[det:s] go", decisions: ["reject"] };
  const out = await driveTurn(scenario, { ...head, ...seams });
  assert.equal(head.posts.length, 1, "the same action is not resumed twice");
  assert.equal(head.posts[0].url, "http://head/api/agents/chat/resume");
  assert.deepEqual(head.posts[0].body, {
    conversationId: "c1",
    actionId: "a1",
    agent_id: "agent-of-chat",
    endpoint: "agents",
    decisions: [
      { tool_call_id: "tc-a1", decision: "reject" },
      { tool_call_id: "tc2-a1", decision: "reject" },
    ],
  });
  assert.deepEqual(out.cards, [{ tools: ["t_mcp_s", "u_mcp_s"], subagent: false }]);
  assert.equal(out.finalText, "all done");
});

const composedCard = (actionId) => {
  const base = card(actionId);
  base.pendingAction.card = {
    id: `card-${actionId}`,
    status: "composed",
    title: "Create the note",
    buttons: [
      { id: "b1", effect: "approve", label: "Create it" },
      { id: "b2", effect: "decline", label: "Do not create" },
    ],
  };
  return base;
};

test("driveTurn reports the composed card's words and answers by pressing its button when the scenario says so", async () => {
  const head = fakeHead([composedCard("a1"), finished]);
  const scenario = { id: "s", voice: "chat", text: "[det:s] go", decisions: ["reject"], viaCard: true };
  const out = await driveTurn(scenario, { ...head, ...seams });
  assert.deepEqual(out.composed, [{ title: "Create the note", buttons: ["approve", "decline"] }]);
  assert.deepEqual(head.posts[0].body.card, { id: "card-a1", buttonId: "b2" });
});

test("driveTurn leaves a card that is still composing alone when the scenario pins the composed words, and answers once they are in", async () => {
  const waiting = composedCard("a1");
  waiting.pendingAction.card = { ...waiting.pendingAction.card, status: "composing", title: "" };
  const head = fakeHead([waiting, waiting, composedCard("a1"), finished]);
  const scenario = { id: "s", voice: "chat", text: "[det:s] go", decisions: ["approve"], viaCard: true, expect: { composed: [{ title: "Create the note", buttons: ["approve", "decline"] }] } };
  const out = await driveTurn(scenario, { ...head, ...seams });
  assert.equal(head.posts.length, 1);
  assert.deepEqual(out.composed, [{ title: "Create the note", buttons: ["approve", "decline"] }]);
  assert.equal(out.shownFirst, true, "the pause was seen while its card was still composing");
});

test("checkDet fails a scenario that wanted the card on screen first when it was only seen composed", () => {
  const expect = { ...EXPECT, composed: [{ title: "Create the note", buttons: ["approve", "decline"] }], shownFirst: true };
  const outcome = { ...OK, composed: expect.composed };
  assert.match(checkDet({ ...outcome, shownFirst: false }, RAN, expect)[0], /never seen composing/);
  assert.deepEqual(checkDet({ ...outcome, shownFirst: true }, RAN, expect), []);
});

test("driveTurn reports null for a card drawn with today's wording, and refuses to press a button it does not have", async () => {
  const plain = fakeHead([card("a1"), finished]);
  const out = await driveTurn({ id: "s", voice: "chat", text: "[det:s] go", decisions: ["approve"] }, { ...plain, ...seams });
  assert.deepEqual(out.composed, [null]);
  assert.equal("card" in plain.posts[0].body, false);
  const head = fakeHead([card("a1"), finished]);
  await assert.rejects(driveTurn({ id: "s", voice: "chat", text: "[det:s] go", decisions: ["approve"], viaCard: true }, { ...head, ...seams }), /composed card/);
  assert.throws(() => cardClick(undefined, "approve"), /no approve button/);
});

test("checkDet compares the composed cards only when the scenario states them", () => {
  const outcome = { ...OK, composed: [{ title: "Create the note", buttons: ["approve", "decline"] }] };
  assert.deepEqual(checkDet(outcome, RAN, { ...EXPECT, composed: [{ title: "Create the note", buttons: ["approve", "decline"] }] }), []);
  const wrong = checkDet({ ...outcome, composed: [null] }, RAN, { ...EXPECT, composed: [{ title: "Create the note", buttons: ["approve", "decline"] }] });
  assert.match(wrong[0], /composed cards/);
  assert.deepEqual(checkDet({ ...OK, composed: [null] }, RAN, EXPECT), []);
});

test("a scenario's composed list must have one entry per card, each null or a title with its buttons", () => {
  const dir = mkdtempSync(join(tmpdir(), "det-composed-"));
  try {
    const write = (composed) => {
      const path = join(dir, "c.json");
      writeFileSync(path, JSON.stringify({ id: "c", voice: "chat", text: "[det:c] x", decisions: ["approve"], expect: { cards: [{ tools: ["t_mcp_s"], subagent: false }], mcpCalls: [], finalTextIncludes: "x", composed } }));
      return path;
    };
    assert.equal(loadDetScenario(write([null])).expect.composed.length, 1);
    assert.throws(() => loadDetScenario(write([])), /one entry per card/);
    assert.throws(() => loadDetScenario(write([{ title: 3, buttons: [] }])), /composed/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("driveTurn sends an Edit decision with its edited arguments for every paused call", async () => {
  const head = fakeHead([card("a1"), finished]);
  const scenario = { id: "s", voice: "chat", text: "[det:s] go", decisions: [{ decision: "edit", editedArguments: { to: "z@example.test" } }] };
  await driveTurn(scenario, { ...head, ...seams });
  assert.deepEqual(head.posts[0].body.decisions, [
    { tool_call_id: "tc-a1", decision: "edit", editedArguments: { to: "z@example.test" } },
    { tool_call_id: "tc2-a1", decision: "edit", editedArguments: { to: "z@example.test" } },
  ]);
});

test("driveTurn takes each successive card in order and flags a card raised inside a subagent", async () => {
  const head = fakeHead([card("a1"), card("a2", { subagent: { agent_id: "x" } }), finished]);
  const scenario = { id: "s", voice: "chat", text: "[det:s] go", decisions: ["approve", "approve"] };
  const out = await driveTurn(scenario, { ...head, ...seams });
  assert.deepEqual(head.posts.map((p) => p.body.actionId), ["a1", "a2"]);
  assert.deepEqual(out.cards.map((c) => c.subagent), [false, true]);
});

test("driveTurn throws, naming the tools, when a card appears that the scenario never scripted", async () => {
  const head = fakeHead([card("a1"), finished]);
  const scenario = { id: "s", voice: "chat", text: "[det:s] go", decisions: [] };
  await assert.rejects(driveTurn(scenario, { ...head, ...seams }), /approval card 1 \(t_mcp_s, u_mcp_s\) appeared but the scenario scripts 0 decision/);
  assert.equal(head.posts.length, 0, "nothing is approved on a guess");
});

test("driveTurn gives up on a generation that never ends, saying what state it was in", async () => {
  const head = fakeHead([running]);
  const scenario = { id: "s", voice: "chat", text: "[det:s] go", decisions: [] };
  await assert.rejects(driveTurn(scenario, { ...head, ...seams, timeoutMs: 0 }), /generation still running after 0ms/);
});

test("driveTurn surfaces a refused resume instead of waiting on a card nobody answered", async () => {
  const head = fakeHead([card("a1")]);
  const failing = async (url, init = {}) => (init.method === "POST" ? { ok: false, status: 409, text: async () => "stale action" } : head.fetchFn(url, init));
  const scenario = { id: "s", voice: "chat", text: "[det:s] go", decisions: ["approve"] };
  await assert.rejects(driveTurn(scenario, { ...head, fetchFn: failing, ...seams }), /resume answered 409: stale action/);
});

test("driveTurn asks again when the status route says 503, and fails on any other refusal", async () => {
  const head = fakeHead([card("a1"), finished]);
  let first = true;
  const flaky = async (url, init = {}) => {
    if (!init.method && first) {
      first = false;
      return { ok: false, status: 503, json: async () => ({ code: "SERVER_NOT_READY" }) };
    }
    return head.fetchFn(url, init);
  };
  const scenario = { id: "s", voice: "chat", text: "[det:s] go", decisions: ["approve"] };
  const out = await driveTurn(scenario, { ...head, fetchFn: flaky, ...seams });
  assert.equal(out.cards.length, 1, "the card behind the 503 is still found and answered");
  const refused = async () => ({ ok: false, status: 403, json: async () => ({}) });
  await assert.rejects(driveTurn(scenario, { ...head, fetchFn: refused, ...seams }), /status answered 403/);
});

const A = { server: "s", tool: "a", arguments: {} };
const B = { server: "s", tool: "b", arguments: { x: 1 } };
const C = { server: "s", tool: "c", arguments: {} };
const GROUP = { parallel: [A, B] };

test("sameCalls: a parallel group passes in either order", () => {
  assert.equal(sameCalls([A, B], [GROUP]), true);
  assert.equal(sameCalls([B, A], [GROUP]), true);
});

test("sameCalls: a missing, extra or substituted call in the group fails", () => {
  assert.equal(sameCalls([A], [GROUP]), false);
  assert.equal(sameCalls([A, B, B], [GROUP]), false);
  assert.equal(sameCalls([A, A], [GROUP]), false);
  assert.equal(sameCalls([A, { ...B, arguments: { x: 2 } }], [GROUP]), false);
});

test("sameCalls: order outside the group still matters", () => {
  assert.equal(sameCalls([C, B, A], [C, GROUP]), true);
  assert.equal(sameCalls([B, A, C], [C, GROUP]), false);
  assert.equal(sameCalls([A, C, B], [C, GROUP]), false);
  assert.equal(sameCalls([A, B, C], [GROUP, C]), true);
  assert.equal(sameCalls([C, A, B], [GROUP, C]), false);
});

test("sameCalls: plain lists keep exact order and length", () => {
  assert.equal(sameCalls([A, B], [A, B]), true);
  assert.equal(sameCalls([B, A], [A, B]), false);
  assert.equal(sameCalls([A], [A, B]), false);
  assert.equal(sameCalls([A, B], [A]), false);
});

test("loadDetScenario rejects a malformed parallel group", () => {
  const dir = mkdtempSync(join(tmpdir(), "det-"));
  const write = (mcpCalls) => {
    const path = join(dir, "g.json");
    writeFileSync(path, JSON.stringify({ id: "g", voice: "chat", text: "[det:g] x", decisions: [], expect: { cards: [], mcpCalls, finalTextIncludes: "x" } }));
    return path;
  };
  assert.throws(() => loadDetScenario(write([{ parallel: [A] }])), /parallel/);
  assert.throws(() => loadDetScenario(write([{ parallel: [A, { parallel: [B, C] }] }])), /nested/);
  assert.equal(loadDetScenario(write([GROUP])).expect.mcpCalls.length, 1);
});

// A voice's own card is an ask pause; the driver answers it with the button's id and nothing else.
const presentPause = (actionId) => ({
  active: true,
  status: "requires_action",
  pendingAction: {
    actionId,
    payload: {
      type: "ask_user_question",
      questions: [
        { id: "card", header: "Create the note?", question: "Body", kind: "present", options: [{ label: "Create it", value: "go" }, { label: "Not now", value: "no" }] },
        { id: "form", question: "form" },
      ],
    },
  },
});

test("driveTurn presses the scripted button of a presented surface, once, posting only the button id and the scripted values", async () => {
  const head = fakeHead([presentPause("p1"), presentPause("p1"), finished]);
  const scenario = { id: "s", voice: "chat", text: "[det:s] go", decisions: [], presses: [{ press: "Create it", values: { pick: ["b"] } }], expect: { presented: [{ title: "Create the note?", buttons: ["Create it", "Not now"] }] } };
  const out = await driveTurn(scenario, { ...head, ...seams });
  assert.equal(head.posts.length, 1);
  assert.deepEqual(head.posts[0].body, { conversationId: "c1", actionId: "p1", agent_id: "agent-of-chat", endpoint: "agents", answers: { card: "go", form: '{"pick":["b"]}' } });
  assert.deepEqual(out.presented, [{ title: "Create the note?", buttons: ["Create it", "Not now"] }]);
  assert.deepEqual(out.cards, [], "a presented card is not an approval card");
});

test("driveTurn names a button the presented card does not have instead of pressing another", async () => {
  const head = fakeHead([presentPause("p1"), finished]);
  await assert.rejects(driveTurn({ id: "s", voice: "chat", text: "[det:s] go", decisions: [], presses: ["Wire it"] }, { ...head, ...seams }), /no button "Wire it"/);
  assert.equal(head.posts.length, 0);
});

test("presentedCardOf reads only a card's own batch", () => {
  assert.equal(presentedCardOf([{ id: "q", question: "Which?" }]), null);
  assert.equal(presentedCardOf(undefined), null);
});

test("checkDet compares the presented cards, so a card that was shown when it should have been refused fails", () => {
  const outcome = { ...OK, presented: [{ title: "Read the vault?", buttons: ["Read it"] }] };
  assert.match(checkDet(outcome, RAN, { ...EXPECT, presented: [] })[0], /presented cards/);
  assert.deepEqual(checkDet({ ...OK, presented: [] }, RAN, { ...EXPECT, presented: [] }), []);
});

test("a scenario's presses and presented entries must agree", () => {
  const { path } = scenarioFile({ id: "p", decisions: [], presses: ["Go"], expect: { cards: [], mcpCalls: [], presented: [], finalTextIncludes: "x" } });
  assert.throws(() => loadDetScenario(path), /one entry per "presses" label/);
});

test("a scenario's attach names a file the double keeps, how it is attached, and a picture's size", () => {
  const ok = loadDetScenario(scenarioFile({ decisions: [], expect: { cards: [], mcpCalls: [], finalTextIncludes: "x" }, attach: { file: "scanned-invoice.pdf", as: "text" } }).path);
  assert.deepEqual(ok.attach, { file: "scanned-invoice.pdf", as: "text" });
  const photo = { file: "photo-form.jpg", size: { width: 629, height: 869 } };
  assert.deepEqual(loadDetScenario(scenarioFile({ decisions: [], expect: { cards: [], mcpCalls: [], finalTextIncludes: "x" }, attach: photo }).path).attach, photo);
  const refuse = (attach, pattern) => assert.throws(() => loadDetScenario(scenarioFile({ decisions: [], expect: { cards: [], mcpCalls: [], finalTextIncludes: "x" }, attach }).path), pattern);
  refuse({ file: "nope.pdf" }, /is not under/);
  refuse({ file: "../double.test.mjs" }, /must be the name of a/);
  refuse({ file: "scanned-invoice.pdf", as: "ocr" }, /"attach.as" must be "upload" or "text"/);
  refuse({ file: "photo-form.jpg" }, /needs "attach.size"/);
  refuse({ file: "scanned-invoice.pdf", size: { width: 1, height: 1 } }, /needs "attach.size"/);
  refuse({ file: "scanned-invoice.pdf", extra: 1 }, /"attach" has no field extra/);
});

test("driveTurn uploads the attached file as the person's own first, and sends the turn with what the head answered for it", async () => {
  const head = fakeHead([running, finished]);
  const uploads = [];
  const sent = [];
  head.client.uploadFile = async (args) => {
    uploads.push(args);
    return { file_id: "f1", filepath: "/uploads/f1", filename: args.name, type: args.type };
  };
  head.client.sendMessage = async (args) => {
    sent.push(args);
    return { conversationId: "c1" };
  };
  const scenario = { id: "s", voice: "chat", text: "[det:s] go", decisions: [], attach: { file: "scanned-invoice.pdf", as: "text" } };
  await driveTurn(scenario, { ...head, ...seams });
  assert.equal(uploads.length, 1);
  assert.deepEqual({ agentId: uploads[0].agentId, name: uploads[0].name, type: uploads[0].type, asText: uploads[0].asText }, { agentId: "agent-of-chat", name: "scanned-invoice.pdf", type: "application/pdf", asText: true });
  assert.ok(Buffer.isBuffer(uploads[0].bytes) && uploads[0].bytes.subarray(0, 5).toString() === "%PDF-");
  assert.deepEqual(sent[0].files, [{ file_id: "f1", filepath: "/uploads/f1", filename: "scanned-invoice.pdf", type: "application/pdf" }]);
});

test("driveTurn attaches nothing to a scenario that names no file", async () => {
  const head = fakeHead([finished]);
  head.client.uploadFile = async () => assert.fail("nothing to upload");
  let files;
  head.client.sendMessage = async (args) => {
    files = args.files;
    return { conversationId: "c1" };
  };
  await driveTurn({ id: "s", voice: "chat", text: "[det:s] go", decisions: [] }, { ...head, ...seams });
  assert.deepEqual(files, []);
});
