// The payer scenarios: every job Vera does for a person, done for five invented people who differ only in what they may spend (a Claude
// plan, a ChatGPT plan, both, an API key, nothing), and for each the model, the account that paid and the ledger row. Every model call of
// the run reaches the proxy double, so a job that takes a model or an account outside the person's own shows there, whichever person it
// was for: a job passes only when the calls of each account and the rows of each person are exactly the expected ones.
// Run by `tools/evals/run-det.mjs` (`pnpm run eval:det`, `--scenario payers` for these alone); `docs/evals-model-double.md`.
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { parse as parseYaml, stringify as stringifyYaml } from "yaml";
import { backdate, card, memory, projectChat, quietQuickPrompts, reflect, replyOf, schedule, sleep, turn, webResearch, webSearch } from "./jobs.mjs";

/**
 * What each person spends: their account at the proxy (`key` for the API key), its provider, and the models of theirs that a job takes:
 * `strong` for their chats, `cheap` for what is written on the side (titles, cards, quick prompts), `child` for a delegated run and
 * `background` for what runs on its own (the learner, project notes, search, research, memory).
 */
const SPENDS = {
  claude: { account: "claude-solo", provider: "claude", strong: "claude-sonnet-5", cheap: "claude-haiku-5-5", child: "claude-sonnet-5", background: "claude-sonnet-5" },
  chatgpt: { account: "chatgpt-solo", provider: "chatgpt", strong: "gpt-5", cheap: "gpt-5-mini", child: "gpt-5-mini", background: "gpt-5-mini" },
  both: { account: "claude-both", provider: "claude", strong: "claude-sonnet-5", cheap: "claude-haiku-5-5", child: "claude-sonnet-5", background: "claude-sonnet-5" },
  key: { account: "key", provider: "keys", strong: "llama-5", cheap: "llama-5-mini", child: "llama-5-mini", background: "llama-5-mini" },
  nothing: null,
};
const KINDS = Object.keys(SPENDS);

/** What a person with nothing is told when a chat, or anything that starts as one, is refused. */
const NO_MODEL = /No model is given to you/;
/** What a service tells the person it cannot work for, and the person with nothing. */
const NO_CAPABLE = /cannot run: none of the models given to the person it is for can do this job/;
const NO_ACCOUNT = /no account or key is given to/;
/** What the head says of a plan model the person holds no account for. */
const NOT_GIVEN = 'No usable Claude or ChatGPT account is given to you for this model.\n{"type":"subscription_account_missing"}';

/** A call as `<account>:<model>`, a ledger row as `<context> <provider>/<model> <account>`; both as sorted sets. */
const sorted = (values) => [...new Set(values)].sort();
const callsOf = (spends, ...models) => models.map((model) => `${spends.account}:${model}`);
const rowsOf = (spends, ...rows) => rows.map(([context, model, account = ""]) => `${context} ${spends.provider}/${model}${account && account !== "key" ? ` ${account}` : ""}`);

/** Which account of the run a proxy call spent (`key`, one of the accounts by id, or what it said when it matches none). */
function accountOf(stack, call) {
  return call.account === "key" ? "key" : (stack.accounts.find((account) => stack.prefixes.get(account.id) === call.account)?.id ?? `unknown:${call.account}`);
}

/** Each call since the last `reset` with the end of what it asked, to tell which job made a call that should not be there. */
const said = (stack) => stack.proxy("/calls").map((call) => `${accountOf(stack, call)}:${call.model} ${JSON.stringify(call.text.slice(-60))}`);

function rowsSince(stack, person) {
  const rows = stack.mongo(`db.transactions.find({ user: ObjectId(${JSON.stringify(person.id)}), tokenType: "prompt" }, { _id: 0, context: 1, model: 1, providerId: 1, accountId: 1 }).toArray()`);
  return sorted(rows.map((row) => `${row.context} ${row.providerId}/${row.model}${row.accountId ? ` ${stack.accountIds.get(row.accountId) ?? row.accountId}` : ""}`));
}

/** The calls and rows since the last `reset`, once they hold everything expected and have been quiet for three seconds. */
async function settled(stack, expected) {
  let last = "";
  let since = Date.now();
  const end = Date.now() + 45_000;
  for (;;) {
    const calls = sorted(stack.proxy("/calls").map((call) => `${accountOf(stack, call)}:${call.model}`));
    const rows = Object.fromEntries(KINDS.map((kind) => [kind, rowsSince(stack, stack.people[kind])]));
    const now = JSON.stringify([calls, rows]);
    if (now !== last) [last, since] = [now, Date.now()];
    const complete = expected.calls.every((call) => calls.includes(call)) && KINDS.every((kind) => (expected.rows[kind] ?? []).every((row) => rows[kind].includes(row)));
    if ((complete && Date.now() - since >= 3_000) || Date.now() >= end) return { calls, rows };
    await sleep(500);
  }
}

/** Waits for what the case before left to be written (a title, a ledger row): `ms` with no further model call. */
async function quiet(stack, ms = 5_000) {
  let last = -1;
  let since = Date.now();
  while (Date.now() - since < ms) {
    const count = stack.proxy("/calls").length;
    if (count !== last) [last, since] = [count, Date.now()];
    await sleep(500);
  }
}

/** The conversation a title call was about, by the number on its chat's first message. */
const conversationOf = (stack, call) => stack.chats?.get(/User: [^\n]*(#\d+)/.exec(call.text)?.[1]) ?? "unknown";

/** Every model call that writes a title has its own ledger row: one a person, one message per kind whose rows fall short. */
function titlesBilled(stack) {
  const calls = stack.proxy("/calls").filter((call) => call.text.includes("Write a title for this conversation"));
  const failures = [];
  for (const kind of KINDS) {
    const spends = SPENDS[kind];
    const asked = spends === null ? 0 : calls.filter((call) => accountOf(stack, call) === spends.account).length;
    const billed = stack.mongo(`db.transactions.countDocuments({ user: ObjectId(${JSON.stringify(stack.people[kind].id)}), tokenType: "prompt", context: "title" })`);
    if (billed !== asked) {
      const made = calls.filter((call) => spends !== null && accountOf(stack, call) === spends.account).map((call) => `${conversationOf(stack, call)} ${call.status ?? "unanswered"} ${call.at}`);
      const written = stack.mongo(`db.transactions.find({ user: ObjectId(${JSON.stringify(stack.people[kind].id)}), tokenType: "prompt", context: "title" }, { _id: 0, conversationId: 1 }).toArray()`).map((row) => row.conversationId);
      failures.push(`${kind}: ${asked} title call(s), ${billed} title row(s) in the ledger; calls (conversation, status, time): ${JSON.stringify(made)}; rows: ${JSON.stringify(written)}`);
    }
  }
  return failures;
}

function reset(stack) {
  stack.proxy("/calls", { method: "DELETE" });
  stack.mongo("(db.transactions.deleteMany({}), true)");
}

/**
 * Runs one job for the given people at once and compares what was spent. `job.expect(spends)` answers `{ calls, rows }` for a person
 * with something to spend; a person with nothing must call nothing, write no row and be told `job.refused` (when the job tells them).
 */
async function runJob(stack, name, kinds, job, report) {
  reset(stack);
  const told = {};
  const errors = [];
  const one = async (kind) => {
    try {
      told[kind] = await job.run(stack, stack.people[kind], kind);
    } catch (error) {
      errors.push(`${kind}: ${error.message}`);
    }
  };
  if (job.serial) for (const kind of kinds) await one(kind);
  else await Promise.all(kinds.map(one));
  const expected = { calls: [], rows: {} };
  for (const kind of kinds) {
    const spends = SPENDS[kind];
    const want = spends === null || job.refusedFor?.includes(kind) ? { calls: [], rows: [] } : job.expect(spends);
    expected.calls.push(...want.calls);
    expected.rows[kind] = sorted(want.rows);
  }
  const got = await settled(stack, expected);
  const failures = [...errors, ...titlesBilled(stack)];
  if (!isDeepStrictEqual(got.calls, sorted(expected.calls))) failures.push(`calls: ${JSON.stringify(got.calls)}, expected ${JSON.stringify(sorted(expected.calls))}; what they asked: ${JSON.stringify(said(stack))}`);
  for (const kind of KINDS) {
    const rows = expected.rows[kind] ?? [];
    if (!isDeepStrictEqual(got.rows[kind], rows)) failures.push(`${kind} ledger: ${JSON.stringify(got.rows[kind])}, expected ${JSON.stringify(rows)}`);
  }
  for (const kind of kinds) {
    if (SPENDS[kind] === null && job.refused && !job.refused.test(String(told[kind] ?? ""))) failures.push(`${kind} was told ${JSON.stringify(told[kind])}, expected ${job.refused}`);
    if (SPENDS[kind] !== null && !job.refusedFor?.includes(kind) && told[kind]) failures.push(`${kind} was told ${JSON.stringify(told[kind])}, expected the job to run`);
    if (job.refusedFor?.includes(kind) && !NO_CAPABLE.test(String(told[kind]))) failures.push(`${kind} was told ${JSON.stringify(told[kind])}, expected ${NO_CAPABLE}`);
  }
  report(name, failures);
  return told;
}

const chats = {};

/** Each job of the matrix, in the order they run: what one does for a person, and what it must spend. */
const JOBS = [
  {
    name: "chat, and its title",
    run: async (stack, person, kind) => {
      const sent = await turn(stack, person, "chat", "[payers:chat] hello");
      chats[kind] = sent.conversationId;
      return sent.refusal;
    },
    expect: (s) => ({ calls: callsOf(s, s.strong, s.cheap), rows: rowsOf(s, ["message", s.strong], ["title", s.cheap]) }),
    refused: NO_MODEL,
  },
  {
    name: "delegated run",
    run: async (stack, person) => (await turn(stack, person, "chat", "[payers:delegate] please")).refusal,
    expect: (s) => ({ calls: callsOf(s, s.strong, s.cheap, s.child), rows: rowsOf(s, ["message", s.strong], ["title", s.cheap], ["subagent", s.child]) }),
    refused: NO_MODEL,
  },
  {
    name: "approval card",
    run: async (stack, person) => (await card(stack, person, "[payers:write] a note")).refusal,
    expect: (s) => ({ calls: callsOf(s, s.strong, s.cheap), rows: rowsOf(s, ["message", s.strong], ["title", s.cheap], ["approval-card", s.cheap]) }),
    refused: NO_MODEL,
  },
  {
    name: "schedule",
    // One after another: the head skips a run by hand while it is at capacity with another.
    serial: true,
    run: async (stack, person) => (await schedule(stack, person)).refusal,
    expect: (s) => ({ calls: callsOf(s, s.strong), rows: rowsOf(s, ["message", s.strong]) }),
    refused: NO_MODEL,
  },
  {
    name: "quick prompts",
    // The head's job writes them once a person's last chat has been quiet for half an hour.
    run: async (stack, person) => {
      quietQuickPrompts(stack, person);
      return null;
    },
    expect: (s) => ({ calls: callsOf(s, s.cheap), rows: rowsOf(s, ["quick-prompts", s.cheap]) }),
  },
  {
    name: "learner",
    run: async (stack, person, kind) => {
      const { said } = reflect(stack, person, chats[kind]);
      return /^Skipped/.test(said) ? said : null;
    },
    expect: (s) => ({ calls: callsOf(s, s.background), rows: rowsOf(s, ["skills", s.background, s.account]) }),
    refused: /Skipped: it waits/,
  },
  {
    name: "web search",
    run: async (stack, person) => {
      const answer = webSearch(stack, person);
      return answer.failed ? answer.said : null;
    },
    expect: (s) => ({ calls: callsOf(s, s.background), rows: rowsOf(s, ["research", s.background, s.account]) }),
    refused: NO_ACCOUNT,
    // A model of an OpenAI-compatible endpoint has no web search of its own.
    refusedFor: ["key"],
  },
  {
    name: "web research",
    // The double's answer is no plan, so the run ends after planning; what it spent on the way is what is counted.
    run: async (stack, person) => {
      const answer = webResearch(stack, person);
      return /cannot run/.test(answer.said) ? answer.said : null;
    },
    expect: (s) => ({ calls: callsOf(s, s.background), rows: rowsOf(s, ["research", s.background, s.account]) }),
    refused: NO_ACCOUNT,
    refusedFor: ["key"],
  },
  {
    name: "project notes",
    run: async (stack, person) => {
      const sent = await projectChat(stack, person, "[payers:notes] we ship on Friday");
      if (sent.conversationId) backdate(stack, sent.conversationId, 20);
      return sent.refusal;
    },
    expect: (s) => ({ calls: callsOf(s, s.strong, s.cheap, s.background), rows: rowsOf(s, ["message", s.strong], ["title", s.cheap], ["skills", s.background, s.account]) }),
    refused: NO_MODEL,
  },
  {
    name: "memory",
    run: async (stack, person) => {
      const answer = memory(stack, person);
      return answer.payer === "person" && answer.status === 200 ? null : (answer.reason ?? JSON.stringify(answer));
    },
    expect: (s) => ({ calls: callsOf(s, s.background), rows: rowsOf(s, ["memory", s.background, s.account]) }),
    refused: /no account|No account|none|not given/i,
  },
];

/** A JSON request to the proxy double's controls. */
const post = (body) => ({ method: "POST", headers: { "content-type": "application/json" }, body });

/** The tenant file of the run, rewritten by `change`. */
function editTenant(stack, change) {
  const file = join(stack.runDir, "tenant", "tenant.yaml");
  const doc = parseYaml(readFileSync(file, "utf8"));
  change(doc);
  writeFileSync(file, stringifyYaml(doc));
}

/** A further turn of an existing conversation, as `{ refusal }`. */
async function followUp(stack, person, voice, conversationId, text) {
  const last = stack.mongo(`db.messages.find({ conversationId: ${JSON.stringify(conversationId)}, isCreatedByUser: false }, { _id: 0, messageId: 1 }).sort({ createdAt: -1 }).limit(1).toArray()`)[0];
  const res = await fetch(`${stack.origin}/api/agents/chat/agents`, {
    method: "POST",
    headers: { ...person.headers, "X-LibreChat-Generation-Protocol": "2" },
    body: JSON.stringify({ endpoint: "agents", agent_id: stack.agentIds[voice], text, conversationId, parentMessageId: last.messageId, generationProtocolVersion: 2 }),
  });
  const value = await res.json().catch(() => null);
  if (value?.status !== "started") return { refusal: `${res.status} ${JSON.stringify(value)}` };
  return { refusal: (await replyOf(stack, person, conversationId)).error };
}

/** Compares the calls and rows since `reset` with what is expected, plus the words the person was told. */
async function check(stack, name, report, { calls = [], rows = {}, told = null, refusal = null, failed = [] }) {
  const got = await settled(stack, { calls, rows });
  const failures = [...failed, ...titlesBilled(stack)];
  if (!isDeepStrictEqual(got.calls, sorted(calls))) failures.push(`calls: ${JSON.stringify(got.calls)}, expected ${JSON.stringify(sorted(calls))}; what they asked: ${JSON.stringify(said(stack))}`);
  for (const kind of KINDS) {
    if (!isDeepStrictEqual(got.rows[kind], sorted(rows[kind] ?? []))) failures.push(`${kind} ledger: ${JSON.stringify(got.rows[kind])}, expected ${JSON.stringify(sorted(rows[kind] ?? []))}`);
  }
  if (told === null && refusal !== null) failures.push(`the person was told ${JSON.stringify(refusal)}, expected the turn to run`);
  if (told !== null && !(told instanceof RegExp ? told.test(String(refusal)) : told === refusal)) failures.push(`the person was told ${JSON.stringify(refusal)}, expected ${told}`);
  report(name, failures);
}

/** The cases that are not one job for everybody, each on the state the one before left. */
const setAccount = (stack, id, status, message = "") => {
  const account = stack.accounts.find((entry) => entry.id === id);
  stack.proxy("/accounts/status", post({ name: account.name, status, message }));
};

/** Sets the person's own model for one job, as Settings, Your models does; `null` goes back to automatic. */
async function choose(stack, person, job, ref) {
  const res = await fetch(`${stack.origin}/api/tenant/accounts/jobs`, { method: "PUT", headers: person.headers, body: JSON.stringify({ job, ref }) });
  if (!res.ok) throw new Error(`choosing ${ref} for ${job} answered ${res.status}: ${(await res.text()).slice(0, 200)}`);
}

/** The cases that are not one job for everybody, each on the state the one before left. */
const CASES = [
  {
    name: "a person who chose a model for one job: that job takes it, in the head and in a service",
    run: async (stack, report, name) => {
      const { claude } = SPENDS;
      const person = stack.people.claude;
      // The other way round from automatic: the strong model for titles, which the head writes, and the small one for search, which a service does.
      await choose(stack, person, "titles", `claude/${claude.strong}`);
      await choose(stack, person, "research", `claude/${claude.cheap}`);
      try {
        const { refusal } = await turn(stack, person, "chat", "[payers:chosen] hello");
        const search = webSearch(stack, person);
        const rows = rowsOf(claude, ["message", claude.strong], ["title", claude.strong], ["research", claude.cheap, claude.account]);
        await check(stack, name, report, { calls: callsOf(claude, claude.strong, claude.cheap), rows: { claude: rows }, refusal: refusal ?? (search.failed ? search.said : null) });
      } finally {
        await choose(stack, person, "titles", null);
        await choose(stack, person, "research", null);
      }
    },
  },
  {
    name: "a voice with no model runs on the person's own",
    run: async (stack, report, name) => {
      const { chatgpt } = SPENDS;
      const { refusal } = await turn(stack, stack.people.chatgpt, "plain", "[payers:plain] hello");
      await check(stack, name, report, { calls: callsOf(chatgpt, chatgpt.strong, chatgpt.cheap), rows: { chatgpt: rowsOf(chatgpt, ["message", chatgpt.strong], ["title", chatgpt.cheap]) }, refusal });
    },
  },
  {
    name: "Claude signed out, both plans: refused with the reason, nothing spent",
    run: async (stack, report, name) => {
      setAccount(stack, "claude-both", "error", "the sign-in expired");
      const { refusal } = await turn(stack, stack.people.both, "plain", "[payers:plain] signed out");
      // A refused chat is not moved and gets no title: nothing of theirs is spent, on either plan.
      await check(stack, name, report, { told: /signed out or not working/, refusal });
      // A title, were one asked for, comes after the refusal: waited for, so that the next case does not hide it.
      await quiet(stack, 15_000);
    },
  },
  {
    name: "back on Claude when it recovers",
    run: async (stack, report, name) => {
      const { both } = SPENDS;
      setAccount(stack, "claude-both", "active");
      // The head and Settings keep an account's state for a few seconds.
      await sleep(10_000);
      reset(stack);
      const { refusal } = await turn(stack, stack.people.both, "plain", "[payers:plain] back again");
      await check(stack, name, report, { calls: callsOf(both, both.strong, both.cheap), rows: { both: rowsOf(both, ["message", both.strong], ["title", both.cheap]) }, refusal });
    },
  },
  {
    name: "the proxy restarting mid-chat: the chat keeps its model",
    run: async (stack, report, name) => {
      const { chatgpt } = SPENDS;
      const kept = await turn(stack, stack.people.chatgpt, "chat", "[payers:kept] hello");
      await quiet(stack);
      reset(stack);
      stack.proxy("/restart", post({ ms: 3_000 }));
      const { refusal } = await followUp(stack, stack.people.chatgpt, "chat", kept.conversationId, "[payers:kept] and now");
      await check(stack, name, report, { calls: callsOf(chatgpt, chatgpt.strong), rows: { chatgpt: rowsOf(chatgpt, ["message", chatgpt.strong]) }, refusal });
    },
  },
  {
    name: "Settings not answering which model: a kept plan model still runs, a key model no longer granted is not spent",
    run: async (stack, report, name) => {
      const { chatgpt } = SPENDS;
      // Both chats are on a voice whose model is a Claude plan neither holds, so Vera moved them and keeps the model it moved to.
      const onPlan = await turn(stack, stack.people.chatgpt, "chat", "[payers:silent] hello");
      const onKey = await turn(stack, stack.people.key, "chat", "[payers:silent] hello");
      // Both chats must have run, or there is no kept model for the question to leave in place.
      if (onPlan.refusal !== null || onKey.refusal !== null) throw new Error(`the chats to go on with were refused: ${JSON.stringify([onPlan.refusal, onKey.refusal])}`);
      await quiet(stack);
      editTenant(stack, (doc) => (doc.models.providers.find((provider) => provider.id === "keys").grants = []));
      /** A further turn with the question of the model unanswered; fails too when the head never asked it. */
      const half = async (label, person, conversationId, expected) => {
        await quiet(stack);
        reset(stack);
        stack.proxy("/settings/mute", post({ path: "/v1/accounts/model" }));
        const { refusal } = await followUp(stack, person, "chat", conversationId, "[payers:silent] and now");
        const failed = stack.proxy("/settings/dropped").dropped > 0 ? [] : ["the head never asked the muted question, so this shows nothing about its silence"];
        await check(stack, `${name} (${label})`, report, { ...expected, refusal, failed });
      };
      try {
        await half("the plan", stack.people.chatgpt, onPlan.conversationId, { calls: callsOf(chatgpt, chatgpt.strong), rows: { chatgpt: rowsOf(chatgpt, ["message", chatgpt.strong]) } });
        await half("the key", stack.people.key, onKey.conversationId, { told: NOT_GIVEN });
      } finally {
        stack.proxy("/settings/mute", post({ path: null }));
      }
    },
  },
];

/** Runs every job for every person, then the cases, and answers how many of them failed. */
export async function runPayerScenarios(stack, { print = console.log } = {}) {
  stack.accountIds = new Map(stack.accounts.map((account) => [account.name, account.id]));
  stack.prefixes = new Map(stack.accounts.map((account) => [account.id, account.prefix]));
  let total = 0;
  let red = 0;
  const report = (name, failures) => {
    total += 1;
    if (failures.length > 0) red += 1;
    print(`${failures.length > 0 ? "FAIL" : "PASS"} payers: ${name}`);
    for (const failure of failures) print(`  - ${failure}`);
  };
  for (const job of JOBS) await runJob(stack, job.name, KINDS, job, report);
  for (const { name, run } of CASES) {
    try {
      await quiet(stack);
      reset(stack);
      await run(stack, report, name);
    } catch (error) {
      report(name, [error.message]);
    }
  }
  print(`${total - red}/${total} payer scenarios as expected`);
  return red;
}
