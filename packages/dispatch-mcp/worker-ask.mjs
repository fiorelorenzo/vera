#!/usr/bin/env node
// The worker's end of the question channel (asked for on 2026-09-12): a dispatched run that
// needs the owner asks HERE and blocks, the assistant sees the question in `list_runs`, carries
// it into the chat he already has open, and writes his answer back with `answer_run`. This
// process wakes up with that answer and the run continues instead of guessing or dying.
//
// Why not just a gate: a gate is a decision with options, it is answered in
// the head's task panel or question card, and it blocks the run there. That is the right shape for "A or B" and the wrong shape for "the
// image host is down, do you want me to switch it or wait", which is prose, and for the case
// where the person is on his phone in a chat and not in the app. Both are offered: with
// `--gate` this also opens a gate on the run's orchestration task, and whichever surface
// answers first wins, because both write into the same record. A run with no conversation always
// opens one: there is no chat to carry a question that sits only on the record.
//
// Usage, from inside a dispatched worktree:
//   worker-ask.mjs "one precise question"                       block until answered
//   worker-ask.mjs "pick one" --options "wait,switch host"      offer choices
//   worker-ask.mjs "..." --timeout-min 30                       give up after 30 minutes
//   worker-ask.mjs "..." --gate                                 also open a gate
//   worker-ask.mjs --run task-4f2a1c "..."                      name the run explicitly
//
// Exit codes: 0 answered (the answer is on stdout), 3 timed out, 2 usage or no run found.
// A timeout is not a licence to guess: the contract in the worker prompts says to leave the
// branch committed, say what is still unanswered, and stop.

import { askRun, answerRun, readAnswer, runByWorktree, runUserOf, chatTargetOf, expireQuestion, attachGate, settleGate } from "./dispatch.mjs";
// The `--gate` path opens a gate in the gate store (`packages/harness-local/gate-broker.mjs`), the directory of files the escalation service owns.
import { gateBroker } from "@assistant/harness-local/gate-broker.mjs";

// The gate takes the run's stamp (LOR-637): it is answered by, and pushed to, the person the run is for.
const openGate = async ({ runId, question, options }) => (await gateBroker.create({ runId, kind: "gate", question, options, userId: runUserOf(runId) })).gateId;
const readGate = async (gateId) => (await gateBroker.list({ gateId })).gates[0] ?? null;
const closeGate = async ({ gateId, resolution }) => {
  try {
    await gateBroker.resolve({ gateId, resolution });
  } catch (e) {
    if (e?.code !== "ALREADY_RESOLVED") throw e; // answered on the other door first: nothing to close
  }
};

const argv = process.argv.slice(2);
const flag = (name, fallback = null) => {
  const i = argv.indexOf(`--${name}`);
  return i >= 0 && argv[i + 1] && !argv[i + 1].startsWith("--") ? argv[i + 1] : fallback;
};
const has = (name) => argv.includes(`--${name}`);
const positional = argv.filter((a, i) => !a.startsWith("--") && !(i > 0 && argv[i - 1].startsWith("--") && !["--gate", "--json"].includes(argv[i - 1])));

const text = flag("question") ?? positional.join(" ").trim();
if (!text) {
  process.stderr.write("worker-ask: give the question as the first argument or with --question\n");
  process.exit(2);
}

const options = (flag("options") ?? "").split(",").map((s) => s.trim()).filter(Boolean);
const timeoutMin = Number(flag("timeout-min", "60"));
const pollMs = Number(flag("poll-ms", "5000"));

// The run is identified by where this process is standing. A worker always runs inside its own
// worktree, so the cwd is the one piece of identity it cannot get wrong, and `--run` exists for
// the case where it is called from somewhere else.
const identifier = flag("run") ?? runByWorktree(process.cwd())?.identifier;
if (!identifier) {
  process.stderr.write(`worker-ask: no assignment owns ${process.cwd()}; pass --run <identifier>\n`);
  process.exit(2);
}

const question = askRun(identifier, { text, options });

// The gate is opened AFTER the question is recorded, so a failure here costs the second
// surface and not the question itself. A run with no conversation (started from the dispatch
// service) has no chat to carry its question to the owner, so the gate, which reaches his devices
// as a push and is answered in the head's question card, is its only way to him (LOR-1196).
let gateId = null;
if (has("gate") || chatTargetOf(identifier) == null) {
  try {
    gateId = await openGate({ runId: identifier, question: text, options });
    // The run keeps the gate's id (and its options), so the head can show what this run waits on
    // and the escalation service knows which run the gate belongs to (LOR-598). A failure to
    // record it costs the head's view of the gate, not the question or the gate itself.
    if (gateId) {
      try { attachGate(identifier, { id: gateId, kind: "gate", question: text, options }); } catch { /* the gate is open either way */ }
    }
  } catch (e) {
    process.stderr.write(`worker-ask: the question was recorded but the gate could not be opened: ${String(e.message || e).slice(0, 200)}\n`);
  }
}

const deadline = Date.now() + timeoutMin * 60_000;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

while (Date.now() < deadline) {
  const answered = readAnswer(identifier, question.id);
  if (answered) {
    if (gateId) {
      try {
        await closeGate({ gateId, resolution: answered.answer });
      } catch { /* the gate outlived its usefulness; the answer is what matters */ }
      settleGate(identifier, gateId, { by: answered.answeredBy ?? "assistant" });
    }
    process.stdout.write(has("json")
      ? `${JSON.stringify({ identifier, questionId: question.id, ...answered }, null, 2)}\n`
      : `${answered.answer}\n`);
    process.exit(0);
  }
  // A gate answered in the head's panel or card is the same answer arriving by the other door: fold it
  // into the record so the run has one history and `list_runs` stops showing it as waiting.
  if (gateId) {
    try {
      const mine = await readGate(gateId);
      if (mine && mine.status !== "pending" && mine.resolution) {
        answerRun(identifier, { answer: String(mine.resolution), by: "gate" });
        continue;
      }
    } catch { /* keep waiting on the record */ }
  }
  await sleep(pollMs);
}

expireQuestion(identifier, question.id);
// The worker stops listening, so its gate must not stay answerable (in the head).
if (gateId) {
  try { await closeGate({ gateId, resolution: "expired: the agent stopped waiting" }); } catch { /* the store is unreachable; the record below is what the head reads */ }
  settleGate(identifier, gateId, { by: "expired" });
}
process.stderr.write(`worker-ask: no answer within ${timeoutMin} minutes\n`);
process.exit(3);
