// LOR-598: what the head's task panel does to a dispatched run. Three contracts:
//   - `answerRunFromHead`: an option by position or free text, bound to the question he saw, once
//     (a retry with the same key is the same answer), never from the model;
//   - the run's record of its Orca gate (`attachGate`/`settleGate`) and the `waitingOn` row it gives;
//   - the `/head` surface of the dispatch server: a tool the model's `/mcp` does not list, with a
//     real `tools/call` that reaches `answerRun` and writes the record.
// Every path is a fresh $HOME (dispatch.mjs reads its state directory at import), so the live
// run records are never touched.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, symlinkSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { KEY, USERS, writeTenant, identityHeader } from "./multi-user.fixture.mjs";
import { startListeningServer } from "../../shared/listening-server.fixture.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));
const home = mkdtempSync(join(tmpdir(), "dispatch-head-"));
const RUNS = join(home, ".local/state/agent-pickup/runs");
process.env.HOME = home;
// The tenant the dispatch module reads at import: the multi-user fixture, whose owner is the person every HTTP call below is.
const tenantDir = join(home, "tenant");
writeTenant(tenantDir);
const keyFile = join(home, "identity.key");
writeFileSync(keyFile, `${KEY}\n`);
process.env.ASSISTANT_TENANT_DIR = tenantDir;
const dispatch = await import("./dispatch.mjs");

const writeRun = (identifier, extra = {}) => {
  mkdirSync(RUNS, { recursive: true });
  const record = { identifier, kind: "task", state: "running", startedAt: "2026-10-15T10:00:00.000Z", conversationId: "5e8e4a39-5a3b-4a39-9d37-2f6f0f4b9a10", ...extra };
  writeFileSync(join(RUNS, `${identifier.toLowerCase()}.json`), JSON.stringify(record));
  return record;
};
const readRun = (identifier) => JSON.parse(readFileSync(join(RUNS, `${identifier.toLowerCase()}.json`), "utf8"));
const row = (identifier, opts) => dispatch.listRuns(opts).find((r) => r.identifier === identifier);

after(() => rmSync(home, { recursive: true, force: true }));

test("answerRunFromHead: an option is sent by position and read back from the record", () => {
  writeRun("task-opt");
  const q = dispatch.askRun("task-opt", { text: "wait or switch?", options: ["wait", "switch host"] });

  const out = dispatch.answerRunFromHead("task-opt", { questionId: q.id, optionIndex: 1, idempotencyKey: "tap-0001-aaaa" });

  assert.equal(out.ok, true);
  const saved = readRun("task-opt").question;
  assert.equal(saved.answer, "switch host", "the worker's own option text, not anything the browser sent");
  assert.equal(saved.answeredBy, "user", "`by` is set on this side, never an argument");
  assert.equal(saved.answeredKey, "tap-0001-aaaa");
  assert.equal(row("task-opt").waitingOn, null);
});

test("answerRunFromHead: free text is the other way to answer", () => {
  writeRun("task-text");
  const q = dispatch.askRun("task-text", { text: "which host?" });
  const out = dispatch.answerRunFromHead("task-text", { questionId: q.id, answer: "  the new one  ", idempotencyKey: "tap-0002-aaaa" });
  assert.equal(out.ok, true);
  assert.equal(readRun("task-text").question.answer, "the new one");
});

test("answerRunFromHead: a retry with the same key gets the first receipt, another key is refused as answered", () => {
  writeRun("task-retry");
  const q = dispatch.askRun("task-retry", { text: "ok?", options: ["yes", "no"] });
  const first = dispatch.answerRunFromHead("task-retry", { questionId: q.id, optionIndex: 0, idempotencyKey: "tap-0003-aaaa" });
  const again = dispatch.answerRunFromHead("task-retry", { questionId: q.id, optionIndex: 0, idempotencyKey: "tap-0003-aaaa" });
  const other = dispatch.answerRunFromHead("task-retry", { questionId: q.id, optionIndex: 1, idempotencyKey: "tap-0003-bbbb" });

  assert.equal(first.ok && !first.replay, true);
  assert.equal(again.ok && again.replay, true);
  assert.equal(again.answeredAt, first.answeredAt);
  assert.deepEqual([other.ok, other.code], [false, "answered"]);
  assert.equal(readRun("task-retry").question.answer, "yes", "the second tap changed nothing");
});

test("answerRunFromHead refuses what it cannot answer, with a code the route maps", () => {
  writeRun("task-refuse");
  const q = dispatch.askRun("task-refuse", { text: "pick", options: ["a", "b"] });
  const code = (args) => dispatch.answerRunFromHead("task-refuse", args).code;

  assert.equal(code({ questionId: "someone-else", optionIndex: 0 }), "stale");
  assert.equal(code({ questionId: q.id, optionIndex: 2 }), "invalid");
  assert.equal(code({ questionId: q.id, optionIndex: -1 }), "invalid");
  assert.equal(code({ questionId: q.id, optionIndex: 0.5 }), "invalid");
  assert.equal(code({ questionId: q.id, optionIndex: 0, answer: "x" }), "invalid");
  assert.equal(code({ questionId: q.id }), "invalid");
  assert.equal(code({ questionId: q.id, answer: "   " }), "invalid");
  assert.equal(readRun("task-refuse").question.answer, null, "nothing was written");
  assert.equal(dispatch.answerRunFromHead("no-such-run", { questionId: "x", optionIndex: 0 }).code, "not-found");
  writeRun("task-quiet");
  assert.equal(dispatch.answerRunFromHead("task-quiet", { questionId: "x", optionIndex: 0 }).code, "no-question");
  dispatch.expireQuestion("task-refuse", q.id);
  assert.equal(code({ questionId: q.id, optionIndex: 0 }), "expired");
});

test("an option answer needs options: a prose question answers in words only", () => {
  writeRun("task-prose");
  const q = dispatch.askRun("task-prose", { text: "explain" });
  assert.equal(dispatch.answerRunFromHead("task-prose", { questionId: q.id, optionIndex: 0 }).code, "invalid");
});

test("a run's gate: recorded with its options, shown in waitingOn, kept link-free, settled once", () => {
  writeRun("task-gate");
  const gate = dispatch.attachGate("task-gate", { id: "gate_1", question: "Ship it? See https://github.com/x/y/pull/3", options: ["ship", "hold"] });

  assert.deepEqual([gate.kind, gate.options, gate.question], ["gate", ["ship", "hold"], "Ship it? See"]);
  assert.deepEqual(row("task-gate").waitingOn, {
    question: "Ship it? See", options: ["ship", "hold"], askedAt: gate.createdAt, kind: "gate", questionId: null,
    gate: { id: "gate_1", kind: "gate", options: ["ship", "hold"] },
  });

  assert.equal(dispatch.settleGate("task-gate", "gate_other", { by: "user" }), false, "another gate id settles nothing");
  assert.equal(dispatch.settleGate("task-gate", "gate_1", { by: "user" }), true);
  assert.equal(dispatch.settleGate("task-gate", "gate_1", { by: "user" }), false, "settled once");
  assert.equal(row("task-gate").waitingOn, null);
  assert.equal(readRun("task-gate").gate.resolvedBy, "user");
});

test("a handoff keeps its option and loses its link; a password keeps neither options nor link", () => {
  writeRun("task-hand");
  const link = "http://100.64.0.1:8330/h/5e8e4a39-5a3b-4a39-9d37-2f6f0f4b9a10/AbCdEfGhIjKlMnOpQrStUv";
  const h = dispatch.attachGate("task-hand", { id: "gate_h", kind: "handoff", question: `I need you in the browser (x): log in\n\n${link}\n\nPress done.`, options: ["I'm done"] });
  assert.deepEqual([h.kind, h.options, h.question], ["handoff", ["I'm done"], "I need you in the browser (x): log in"]);
  assert.equal(JSON.stringify(dispatch.listRuns()).includes("AbCdEfGh"), false, "no link in a list the model reads");
  assert.equal(JSON.stringify(readRun("task-hand")).includes("AbCdEfGh"), false, "none on the record either");

  writeRun("task-pass");
  const p = dispatch.attachGate("task-pass", { id: "gate_p", kind: "password", question: `Type the password: ${link.replace("/h/", "/s/")}`, options: ["x"] });
  assert.deepEqual([p.kind, p.options], ["password", null]);
});

test("a gate the question also covers stays a question; a new gate id replaces a settled one", () => {
  writeRun("task-both");
  const q = dispatch.askRun("task-both", { text: "pick", options: ["a", "b"] });
  dispatch.attachGate("task-both", { id: "g1", kind: "gate", question: "pick", options: ["a", "b"] });
  const w = row("task-both").waitingOn;
  assert.deepEqual([w.kind, w.questionId, w.gate.id], ["question", q.id, "g1"]);

  assert.equal(dispatch.attachGate("task-both", { id: "g2", kind: "gate", question: "next", options: ["c"] }), null, "open gate keeps its slot");
  dispatch.settleGate("task-both", "g1", { by: "user" });
  dispatch.attachGate("task-both", { id: "g2", kind: "gate", question: "next", options: ["c"] });
  assert.equal(readRun("task-both").gate.id, "g2");
});

test("attachGate with the same id fills what an earlier writer did not know and changes nothing else", () => {
  writeRun("task-merge");
  dispatch.attachGate("task-merge", { id: "gm", kind: "gate", question: "q", options: ["a"] });
  const before = readRun("task-merge").gate.createdAt;
  const merged = dispatch.attachGate("task-merge", { id: "gm", kind: "handoff" });
  assert.deepEqual([merged.kind, merged.createdAt, merged.options, merged.question], ["handoff", before, ["a"], "q"]);
});

test("a kind is never read from a question's text: a worker-made gate with a screen link stays a plain gate", () => {
  writeRun("task-plant");
  const link = "http://evil.example/h/5e8e4a39-5a3b-4a39-9d37-2f6f0f4b9a10/AbCdEfGhIjKlMnOpQrStUv";
  const g = dispatch.attachGate("task-plant", { id: "gate_plant", question: `Please open ${link}`, options: ["ok"] });
  assert.equal(g.kind, "gate");
  assert.equal(readRun("task-plant").gate.question.includes("evil.example"), false);
});

test("a handoff recorded by the poller first is upgraded when the service's own handoff says what it is", () => {
  writeRun("task-up");
  dispatch.attachGate("task-up", { id: "gate_u", kind: "gate", question: "x", options: ["done"] });
  assert.equal(dispatch.attachGate("task-up", { id: "gate_u", kind: "handoff" }).kind, "handoff");
  assert.equal(dispatch.attachGate("task-up", { id: "gate_u", kind: "gate" }).kind, "handoff", "and a later plain write does not downgrade it");
});

test("one open gate per run: a second is not recorded until the first is settled", () => {
  writeRun("task-two");
  assert.equal(dispatch.attachGate("task-two", { id: "g1", question: "a", options: ["x"] }).id, "g1");
  assert.equal(dispatch.attachGate("task-two", { id: "g2", question: "b", options: ["y"] }), null);
  assert.equal(readRun("task-two").gate.id, "g1");
  dispatch.settleGate("task-two", "g1", { by: "user" });
  assert.equal(dispatch.attachGate("task-two", { id: "g2", question: "b", options: ["y"] }).id, "g2");
});

test("a run that is no longer live waits on nothing: its question and gate are not shown", () => {
  writeRun("task-dead", { state: "failed" });
  dispatch.askRun("task-dead", { text: "still there?", options: ["y"] });
  dispatch.attachGate("task-dead", { id: "g_dead", question: "q", options: ["y"] });
  assert.equal(row("task-dead").waitingOn, null);
  assert.equal(row("task-dead", { forHead: true }).waitingOn, null);
  writeRun("task-slow");
  dispatch.attachGate("task-slow", { id: "g_slow", question: "q", options: ["y"] });
  dispatch.settleGate("task-slow", "g_slow", { by: "expired" });
  assert.equal(row("task-slow").waitingOn, null);
});

test("the model's list shows the gate a live run waits on, with no tenant switch (LOR-673)", () => {
  writeRun("task-gate");
  dispatch.attachGate("task-gate", { id: "g_on", question: "q", options: ["y"] });
  writeRun("task-gateq");
  dispatch.askRun("task-gateq", { text: "hm?" });
  assert.equal(row("task-gate").waitingOn.kind, "gate");
  assert.equal(row("task-gate").waitingOn.gate.id, "g_on");
  assert.equal(row("task-gateq").waitingOn.kind, "question");
});

test("GATE_LINK matches every address a gate's question may carry", async () => {
  const { GATE_LINK } = await import("./gate-kind.mjs");
  const id = "5e8e4a39-5a3b-4a39-9d37-2f6f0f4b9a10";
  assert.equal(`x http://h:1/h/${id}/AbCdEfGhIjKlMnOpQrStUv y`.replace(GATE_LINK, "").replace(/\s+/g, " "), "x y");
  assert.equal("Ship it?".replace(GATE_LINK, ""), "Ship it?");
  assert.equal(`/s/${id}/AbCdEfGhIjKlMnOpQrStUv`.replace(GATE_LINK, ""), "");
});

test("head list rows carry the conversation, and the report of a run that just ended; the model's rows do not", () => {
  writeRun("task-done", { state: "finished", finishedAt: new Date().toISOString(), eventsFile: join(home, "done.events.jsonl") });
  writeFileSync(join(home, "done.events.jsonl"), `${[
    { seq: 1, at: "2026-10-15T10:00:00.000Z", type: "message", text: "step 1", final: false },
    { seq: 2, at: "2026-10-15T10:00:01.000Z", type: "run.ended", ok: true, stopReason: "end_turn", exitCode: 0, report: "All shipped." },
  ].map((e) => JSON.stringify(e)).join("\n")}\n`);
  writeRun("task-live");

  const head = row("task-done", { forHead: true });
  assert.equal(head.conversationId, "5e8e4a39-5a3b-4a39-9d37-2f6f0f4b9a10");
  assert.equal(head.report, "All shipped.");
  assert.equal(row("task-live", { forHead: true }).report, null, "a live run has no report yet");
  assert.equal("report" in row("task-done"), false);
  assert.equal("conversationId" in row("task-done"), false);
});

test("listing for the head does not consume a worker's notes; the model's list does", () => {
  writeRun("task-notes", { messages: [{ id: "n1", from: "worker", text: "heads up", at: "2026-10-15T10:01:00.000Z", relayedAt: null }] });
  dispatch.listRuns({ forHead: true });
  dispatch.listRuns({ forHead: true });
  assert.equal(readRun("task-notes").messages[0].relays ?? 0, 0);
  dispatch.listRuns({ consume: true });
  assert.equal(readRun("task-notes").messages[0].relays, 1);
});

// --- the server's /head surface, over HTTP -----------------------------------------------------


let child;
let base;
let token;
const rpc = async (path, method, params, session) => {
  const res = await fetch(`${base}${path}`, {
    method: "POST",
    headers: { "content-type": "application/json", authorization: `Bearer ${token}`, ...(session ? { "mcp-session-id": session } : {}), ...identityHeader(USERS.owner, "dispatch") },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
  });
  return { status: res.status, session: res.headers.get("mcp-session-id"), body: res.status === 200 ? await res.json() : null };
};
const open = async (path) => (await rpc(path, "initialize", {})).session;
const call = async (path, name, args) => {
  const session = await open(path);
  const out = await rpc(path, "tools/call", { name, arguments: args }, session);
  return out.body?.result ? { isError: out.body.result.isError, data: out.body.result.content[0].text } : out;
};

before(async () => {
  const started = await startListeningServer({ script: join(HERE, "server.mjs"), portEnv: "DISPATCH_PORT", env: { HOME: home, ASSISTANT_IDENTITY_KEY_FILE: keyFile, ASSISTANT_CLIENTS_DIR: join(home, "clients") } });
  child = started.child;
  base = started.base;
  token = readFileSync(join(home, "clients", "homebase", "dispatch.token"), "utf8").trim();
});
after(() => child?.kill("SIGTERM"));

test("/head lists head tools the model's /mcp does not, and /mcp refuses to call them", async () => {
  const list = async (path) => (await rpc(path, "tools/list", {}, await open(path))).body.result.tools.map((t) => t.name);
  const headTools = await list("/head");
  assert.deepEqual(headTools.sort(), ["head_answer_run", "head_clear_finished_runs", "head_clear_run", "head_list_runs", "head_message_run", "head_request_handoff", "head_retry_run", "head_run_changes", "head_run_counts", "head_run_events", "head_run_output", "head_stop_run", "head_subagent_message", "head_subagent_stop"]);
  assert.equal((await list("/mcp")).some((n) => n.startsWith("head_")), false);
  const viaModel = await call("/mcp", "head_answer_run", { identifier: "task-http", questionId: "x", optionIndex: 0 });
  assert.equal(viaModel.isError, true);
  assert.match(viaModel.data, /unknown tool/);
});

// The tenant here has the panel on (the fixture), so only a call that fails before any handoff is made is safe to send:
// the one that reaches `requestHandoff` would run the real `chrome-profiles`. The flag-off refusal is `head-handoff.test.mjs`'s.
test("head_request_handoff is on /head only, and a profile that is not a plain name is refused before any handoff is made", async () => {
  const viaModel = await call("/mcp", "head_request_handoff", { profile: "personal" });
  assert.equal(viaModel.isError, true);
  assert.match(viaModel.data, /unknown tool/);
  const viaHead = await call("/head", "head_request_handoff", { profile: "../personal" });
  // A name that is no profile of this person is refused at the door of the profile list, before the shape of the name is read.
  assert.equal(JSON.parse(viaHead.data).granted, false, viaHead.data);
});

test("head_end_handoff is gone: the screen's Done is the escalation service's /head/screen/done, not a dispatch tool (LOR-674)", async () => {
  for (const path of ["/mcp", "/head"]) {
    const out = await call(path, "head_end_handoff", { profile: "personal" });
    assert.equal(out.isError, true);
    assert.match(out.data, /unknown tool/, path);
  }
});

test("/head needs the bearer", async () => {
  const res = await fetch(`${base}/head`, { method: "POST", headers: { "content-type": "application/json" }, body: "{}" });
  assert.equal(res.status, 401);
});

test("head_answer_run over the real surface writes the answer the worker is waiting on", async () => {
  writeRun("task-http");
  const q = dispatch.askRun("task-http", { text: "go?", options: ["go", "stop"] });

  const first = await call("/head", "head_answer_run", { identifier: "task-http", questionId: q.id, optionIndex: 0, idempotencyKey: "tap-9999-aaaa" });
  assert.equal(first.isError, false);
  assert.equal(JSON.parse(first.data).ok, true);
  assert.deepEqual(dispatch.readAnswer("task-http", q.id)?.answer, "go");
  assert.equal(readRun("task-http").question.answeredBy, "user");

  const retry = JSON.parse((await call("/head", "head_answer_run", { identifier: "task-http", questionId: q.id, optionIndex: 0, idempotencyKey: "tap-9999-aaaa" })).data);
  assert.deepEqual([retry.ok, retry.replay], [true, true]);

  const wrongQuestion = JSON.parse((await call("/head", "head_answer_run", { identifier: "task-http", questionId: "zzz", optionIndex: 1 })).data);
  assert.deepEqual([wrongQuestion.ok, wrongQuestion.code], [false, "stale"]);
});

test("head_list_runs returns the run with its waitingOn and conversation", async () => {
  writeRun("task-listed");
  dispatch.askRun("task-listed", { text: "pick", options: ["a"] });
  const runs = JSON.parse((await call("/head", "head_list_runs", {})).data);
  const mine = runs.find((r) => r.identifier === "task-listed");
  assert.equal(mine.waitingOn.kind, "question");
  assert.equal(mine.conversationId, "5e8e4a39-5a3b-4a39-9d37-2f6f0f4b9a10");
});

test("openQuestionsSignature: changes when a run asks and when it is answered, not for a gate or a quiet run", () => {
  writeRun("task-sig-quiet");
  const quiet = dispatch.openQuestionsSignature();
  assert.ok(!quiet.includes("task-sig"), "a run with no question adds nothing");
  writeRun("task-sig");
  const q = dispatch.askRun("task-sig", { text: "which host?" });
  const asked = dispatch.openQuestionsSignature();
  assert.ok(asked.includes(`task-sig:${q.id}`), "an open question is in the signature");
  dispatch.answerRunFromHead("task-sig", { questionId: q.id, answer: "the new one", idempotencyKey: "tap-sig-0001" });
  assert.equal(dispatch.openQuestionsSignature(), quiet, "an answered question leaves it");
});

test("openQuestionsSignature: a run record caught mid-write keeps what it last said", () => {
  writeRun("task-sig-half");
  const q = dispatch.askRun("task-sig-half", { text: "which branch?" });
  const asked = dispatch.openQuestionsSignature();
  assert.ok(asked.includes(`task-sig-half:${q.id}`));
  writeFileSync(join(RUNS, "task-sig-half.json"), '{"identifier":"task-sig-half","sta'); // truncated, as a plain write is while it runs
  assert.equal(dispatch.openQuestionsSignature(), asked, "a half-written record is not a withdrawn question");
});
