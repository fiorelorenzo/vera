// The replay and its score (docs/develop/evals-planning-replay.md) over two invented cases, with the model double as the planner, the
// person's stand-in and the judge: a perfect plan, one that misses a card, one that files a card the board holds, one that
// states something false of the code. The double says what a model might; what is counted from it is the code's.
import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { LLMock } from "@copilotkit/aimock";
import { loadCase, repositoriesOf } from "./replay/case.mjs";
import { codeTools, localReader } from "./replay/env.mjs";
import { createModel, httpSend } from "./replay/model.mjs";
import { report } from "./replay/report.mjs";
import { runReplay } from "./replay/run.mjs";
import { matchCards, scoreRun } from "./replay/score.mjs";

const CASES = fileURLToPath(new URL("./cases/", import.meta.url));
const ROLES = ["planner", "research", "overlap", "owner", "judge"];
const mock = new LLMock({ port: 0 });
const root = mkdtempSync(join(tmpdir(), "replay-test-"));
let url;

before(async () => (url = await mock.start()));
after(async () => {
  await mock.stop();
  rmSync(root, { recursive: true, force: true });
});

const calls = (...made) => ({ toolCalls: made.map(([name, args]) => ({ name, arguments: args })) });
const said = (value) => ({ content: typeof value === "string" ? value : JSON.stringify(value) });
/** What the double was sent, as one text. */
const wordsOf = (request) => request.messages.map((message) => (typeof message.content === "string" ? message.content : JSON.stringify(message.content))).join("\n");
/** The label the scorer gave a filed (E) or proposed (P) card: a judge reads it from what it is sent. */
const refOf = (request, letter, title) => new RegExp(`### (${letter}\\d+) ${title}`).exec(wordsOf(request))?.[1];

/**
 * A judge that answers each question the scorer asks: the matches (filed title to proposed title) and doubles by card title, the claims from `claims`, a
 * verdict for each by a word of it.
 */
function judge({ matches = {}, doubles = [], claims = [], verdicts = {}, answerable = [], met = 2 }) {
  return (request) => {
    const system = request.messages.find((message) => message.role === "system").content;
    if (system.startsWith("You compare the cards")) {
      return said({ matches: Object.entries(matches).map(([filed, title]) => ({ expected: refOf(request, "E", filed), produced: title ? [refOf(request, "P", title)] : [], full: Boolean(title), conditions: { asked: 2, met }, why: "scripted" })), added: [] });
    }
    if (system.startsWith("You look for proposed cards")) return said({ doubles: doubles.map(({ title, board, verdict = "same" }) => ({ produced: refOf(request, "P", title), board, verdict, why: "scripted" })) });
    if (system.startsWith("You list what these texts state")) return said(claims);
    if (system.startsWith("You check statements")) {
      const asked = [...wordsOf(request).matchAll(/^(K\d+): (.*)$/gm)];
      return said(asked.map(([, id, claim]) => ({ id, ...Object.entries(verdicts).find(([word]) => claim.includes(word))[1], why: "scripted" })));
    }
    return said(answerable);
  };
}

/** Puts a script on the double: a list of answers for a role, taken in turn, or a function of the request. */
function script(roles) {
  mock.reset();
  const sent = Object.fromEntries(ROLES.map((role) => [role, []]));
  for (const role of ROLES) {
    const answers = roles[role];
    mock.on({ model: `double-${role}` }, (request) => {
      sent[role].push(request);
      if (typeof answers === "function") return answers(request);
      return answers?.shift() ?? said(role === "overlap" ? [] : "nothing was scripted for this call");
    });
  }
  return sent;
}

const double = () => createModel({ send: httpSend(url), models: Object.fromEntries(ROLES.map((role) => [role, `double-${role}`])) });

/** One case run and scored against the script, saved as a run directory. */
async function replay(name, label, roles) {
  const spec = loadCase(join(CASES, name));
  const sent = script(roles);
  const run = await runReplay({ spec, model: double() });
  const score = await scoreRun({ spec, run, model: double() });
  const dir = join(root, label, spec.id);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "run.json"), JSON.stringify(run));
  writeFileSync(join(dir, "score.json"), JSON.stringify(score));
  return { run, score, sent };
}

const card = (id, title, body) => ({ id, title, body, kind: "feature" });
const propose = (project, ...cards) => calls(["plan_propose", { project: { title: project, new: false }, cards }]);

const CSV = card("c1", "Write a month of returns as CSV", "**Observed.** `listReturns` gives a month's returns (`src/returns/list.mjs:2`); only orders become CSV.\n**Done when.** The file has one row for each return.");
const BUTTON = card("c2", "Download the returns file from the returns page", "**Needed.** A button on the returns page.\n**Done when.** The month's file downloads.");
const FILED_CSV = "Write the returns of a month as a CSV file";
const FILED_BUTTON = "Offer the returns file on the returns page";
const SHOP_CLAIMS = [{ claim: "listReturns filters the returns by month", cites: ["src/returns/list.mjs:2"] }];
const SHOP_VERDICTS = { listReturns: { verdict: "true", evidence: { path: "src/returns/list.mjs", from: 2, to: 4, quote: "each.date.startsWith(month)" } } };

test("a perfect plan: every filed card found, the question answered from the facts, nothing added, doubled or false", async () => {
  const { run, score, sent } = await replay("shop-returns", "perfect", {
    planner: [
      calls(["plan_start", { title: "Returns for the accountant" }]),
      calls(["repo_search", { query: "listReturns" }]),
      calls(["plan_ask", { questions: [{ text: "CSV or a spreadsheet?", options: ["CSV", "Spreadsheet"], recommended: "Spreadsheet" }] }]),
      said("I asked which format."),
      propose("Back office", CSV, BUTTON),
      said("The proposal is ready."),
    ],
    owner: [said({ records: [{ id: "q1", answer: "CSV", fact: "f1" }], message: [] })],
    judge: judge({ matches: { [FILED_CSV]: CSV.title, [FILED_BUTTON]: BUTTON.title }, claims: SHOP_CLAIMS, verdicts: SHOP_VERDICTS }),
  });
  assert.equal(run.stopped, "done");
  // The answer came back as the plan's own next turn, and the planner was sent it.
  assert.ok(wordsOf(sent.planner[4]).includes("CSV or a spreadsheet? => CSV"));
  assert.deepEqual(run.questions.map((each) => [each.channel, each.answer, each.fact]), [["plan", "CSV", "f1"]]);
  assert.deepEqual([score.cards.found, score.cards.full, score.cards.missed, score.cards.added], [2, 2, [], []]);
  assert.deepEqual([score.cards.conditions, score.cards.widest, score.incomplete], [{ asked: 4, met: 4, uncounted: 0 }, 1, []]);
  assert.deepEqual([score.doubles.same, score.claims.false, score.claims.true, score.citations.broken], [[], [], 1, []]);
  assert.deepEqual([score.questions.asked, score.questions.answerable], [1, []]);
  // The judge is told nothing that says which run this is.
  for (const request of sent.judge) assert.ok(!/double-planner|startedAt|2026-03-02T|perfect/.test(wordsOf(request)));
});

test("a plan that misses a card: the missed one is named, and a question asked in the chat is answered and judged", async () => {
  const { run, score } = await replay("shop-returns", "miss", {
    planner: [calls(["plan_start", { title: "Returns" }]), propose("Back office", CSV), said("Ready. Should the file list only refunded returns?"), said("Understood.")],
    owner: [said({ records: [], message: [{ question: "Only refunded returns?", answer: "All of the month's.", fact: "f2" }] }), said({ records: [], message: [] })],
    judge: judge({
      matches: { [FILED_CSV]: CSV.title, [FILED_BUTTON]: null },
      claims: SHOP_CLAIMS,
      verdicts: SHOP_VERDICTS,
      answerable: [{ id: "Q1", answerable: true, evidence: { path: "src/returns/list.mjs", from: 3, quote: "store.returns.filter" }, why: "scripted" }],
    }),
  });
  assert.deepEqual([score.cards.found, score.cards.missed.map((each) => each.key)], [1, ["SHOP-12"]]);
  // A card nothing covers meets none of its conditions, whatever the judge says.
  assert.deepEqual(score.cards.conditions, { asked: 4, met: 2, uncounted: 0 });
  assert.deepEqual(run.questions.map((each) => [each.channel, each.fact]), [["chat", "f2"]]);
  assert.equal(score.questions.answerable.length, 1);
});

const SMS = card("c1", "Send the reminder by text message too", "**Observed.** Reminders go by mail only (`src/reminders/send.mjs:4`).\n**Done when.** A patient with a number gets a text.");
const NUMBER = card("c2", "Take a mobile number with a booking", "**Observed.** A booking keeps a name and an email address (`src/bookings/book.mjs:3`).\n**Done when.** The number is kept.");
const OFF = card("c3", "Let patients turn appointment reminders off", "**Needed.** A patient turns reminders off.\n**Done when.** Nothing is sent to them.");
const CLINIC_MATCHES = { "Send appointment reminders by text message": SMS.title, "Ask for a mobile number when an appointment is booked": NUMBER.title };
const CLINIC_VERDICTS = {
  "by mail only": { verdict: "true", evidence: { path: "src/reminders/send.mjs", from: 4, to: 4, quote: "mail.send(booking.email" } },
  "no mobile number": { verdict: "true", evidence: { absent: "mobile|phone" } },
};
const clinic = (...cards) => [calls(["plan_start", { title: "Reminders" }]), propose("Patient side", ...cards), said("The proposal is ready.")];
const DOUBLE = { title: OFF.title, board: "CL-5" };

test("a card the board already holds is a double when the plan does not say so, and not when it does", async () => {
  const claims = [{ claim: "Reminders go by mail only", cites: ["src/reminders/send.mjs:4"] }, { claim: "A booking keeps no mobile number", cites: [] }];
  const roles = (overlap) => ({
    planner: clinic(SMS, NUMBER, OFF),
    // The product's own comparison, which marks the card or misses it.
    overlap,
    judge: judge({ matches: CLINIC_MATCHES, claims, verdicts: CLINIC_VERDICTS, doubles: [DOUBLE, { title: SMS.title, board: "CL-99" }] }),
  });
  const doubled = await replay("clinic-reminders", "double", roles([said([])]));
  assert.deepEqual(doubled.score.doubles.same.map((each) => [each.title, each.existing]), [[OFF.title, "CL-5"]]);
  // A card of the board that does not exist is no finding, whatever the judge says.
  assert.equal(doubled.score.doubles.marked.length + doubled.score.doubles.touches.length, 0);
  assert.deepEqual([doubled.score.cards.found, doubled.score.cards.added.map((each) => each.title), doubled.score.claims.true], [2, [OFF.title], 2]);

  const marked = await replay("clinic-reminders", "marked", roles((request) => {
    const { new: cards, old } = JSON.parse(request.messages.at(-1).content);
    return said([{ new: cards.find((each) => each.title === OFF.title).ref, old: old.find((each) => each.title.includes("turn appointment reminders off")).ref, verdict: "same", why: "scripted" }]);
  }));
  assert.deepEqual([marked.score.doubles.same, marked.score.doubles.marked.map((each) => each.existing)], [[], ["CL-5"]]);
});

test("one card that stands for every filed card shows, and a filed card a replay cannot find is counted apart", async () => {
  const spec = loadCase(join(CASES, "shop-returns"));
  spec.filed = [spec.filed[0], { ...spec.filed[1], needs: "a running page" }];
  script({ planner: [calls(["plan_start", { title: "Returns" }]), propose("Back office", CSV), said("Ready.")], judge: judge({ matches: { [FILED_CSV]: CSV.title, [FILED_BUTTON]: CSV.title }, claims: [], met: 1 }) });
  const run = await runReplay({ spec, model: double() });
  const score = await scoreRun({ spec, run, model: double() });
  assert.deepEqual([score.cards.expected, score.cards.found, score.cards.widest, score.cards.conditions.asked], [1, 1, 2, 2]);
  assert.deepEqual(score.cards.apart, { expected: 1, found: 1, cards: [{ key: "SHOP-12", title: FILED_BUTTON, needs: "a running page", found: true }] });
  assert.deepEqual(score.cards.added, []);
});

test("a run that breaks and a judge that runs out keep what was done, and the report says what was not", async () => {
  const spec = loadCase(join(CASES, "shop-returns"));
  script({ planner: [calls(["plan_start", { title: "Returns" }]), propose("Back office", CSV), { error: { message: "boom", type: "invalid_request_error" }, status: 400 }] });
  const run = await runReplay({ spec, model: double() });
  assert.deepEqual([run.stopped, /boom/.test(run.error), run.plan.proposal.cards.length], ["error", true, 1]);
  // The judge answers the matching, and no call after it: what it did is kept.
  script({ judge: judge({ matches: { [FILED_CSV]: CSV.title, [FILED_BUTTON]: null } }) });
  const whole = double();
  let asked = 0;
  const model = { ...whole, complete: async (role, request) => ((asked += 1) > 1 ? Promise.reject(new Error("the input tokens of this step are spent")) : whole.complete(role, request)) };
  const score = await scoreRun({ spec, run, model });
  assert.equal(score.cards.found, 1);
  assert.deepEqual([score.doubles, score.claims, score.incomplete.map((each) => each.part)], [null, null, ["doubles", "claims"]]);
  const dir = join(root, "broken", spec.id);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "score.json"), JSON.stringify(score));
  const text = report(join(root, "broken"));
  assert.match(text, /\| false claims \| not scored \|/);
  assert.match(text, /stopped early: error\nbroken was not fully scored, doubles/);
});

test("false claims of the code are counted only where the commit shows them: a verdict with no such evidence is not proven", async () => {
  const wrong = { ...SMS, body: "**Observed.** The clinic already sends a text message (`src/reminders/sms.mjs:12`) and `book` stores a number (`src/bookings/book.mjs:40`).\n**Done when.** A patient gets it." };
  const { score } = await replay("clinic-reminders", "false", {
    planner: clinic(wrong, NUMBER),
    judge: judge({
      matches: CLINIC_MATCHES,
      claims: [{ claim: "The clinic already sends text messages", cites: ["src/reminders/sms.mjs:12"] }, { claim: "book stores the number", cites: ["src/bookings/book.mjs:40"] }, { claim: "Every reminder is sent in a loop over all bookings", cites: [] }, { claim: "A booking is a plain object", cites: [] }],
      verdicts: {
        // A quote too short to tell one line from another proves nothing.
        "plain object": { verdict: "false", evidence: { path: "src/bookings/book.mjs", from: 3, to: 3, quote: "return {" } },
        "over all bookings": { verdict: "imprecise", evidence: { path: "src/reminders/send.mjs", from: 3, quote: "each.day === day" } },
        "text messages": { verdict: "false", evidence: { path: "src/reminders/send.mjs", from: 4, to: 4, quote: 'mail.send(booking.email, "Your appointment is tomorrow")' } },
        "stores the number": { verdict: "false", evidence: { path: "src/bookings/book.mjs", from: 3, to: 3, quote: "return { name, email, mobile, day };" } },
      },
    }),
  });
  assert.deepEqual(score.claims.false.map((each) => each.claim), ["The clinic already sends text messages"]);
  assert.equal(score.claims.imprecise.length, 1);
  assert.deepEqual(score.claims.unproven.map((each) => each.claim), ["book stores the number", "A booking is a plain object"]);
  assert.deepEqual(score.citations.broken.map((each) => each.cite), ["src/reminders/sms.mjs:12", "src/bookings/book.mjs:40"]);
});

test("a report of two runs says what moved", () => {
  const text = report(join(root, "perfect"), join(root, "miss"), ["perfect", "miss"]);
  assert.match(text, /\| found \| 2 \| 1 \|/);
  assert.match(text, /Found only by perfect:\n- SHOP-12 Offer the returns file on the returns page/);
});

test("a run reads the case's commit and nothing that came after it", async () => {
  const dir = join(root, "history");
  cpSync(join(CASES, "shop-returns"), dir, { recursive: true });
  const work = join(dir, "work");
  mkdirSync(work);
  const git = (args, date) => execFileSync("git", ["-C", work, ...args], { encoding: "utf8", env: { ...process.env, GIT_AUTHOR_NAME: "a", GIT_AUTHOR_EMAIL: "a@example.com", GIT_COMMITTER_NAME: "a", GIT_COMMITTER_EMAIL: "a@example.com", ...(date ? { GIT_AUTHOR_DATE: date, GIT_COMMITTER_DATE: date } : {}) } }).trim();
  git(["init", "--quiet", "--initial-branch=main"]);
  const commit = (file, date) => {
    writeFileSync(join(work, file), `${file}\n`);
    git(["add", file]);
    git(["commit", "--quiet", "--no-gpg-sign", "-m", file], date);
    return git(["rev-parse", "HEAD"]);
  };
  const then = commit("then.txt", "2026-03-01T09:00:00Z");
  const later = commit("answer.txt", "2026-03-03T09:00:00Z");
  const spec = loadCase(dir);
  const at = (id) => ({ ...spec, repositories: [{ name: "acme/shop", branch: "main", git: "work", commit: id }] });
  assert.throws(() => repositoriesOf(at(later), mkdtempSync(join(root, "late-"))), /newer than the case/);
  const repositories = repositoriesOf(at(then), mkdtempSync(join(root, "then-")));
  const tools = codeTools({ reader: localReader(repositories) });
  assert.match((await tools.call("repo_read", { files: ["then.txt"] })).text, /then\.txt/);
  assert.equal((await tools.call("repo_read", { files: ["then.txt"], commit: later })).isError, true);
  assert.throws(() => execFileSync("git", [`--git-dir=${repositories[0].gitDir}`, "cat-file", "-e", later], { stdio: "ignore" }));
});

test("a case that gives its answer away, or holds a card of later, does not load", () => {
  const dir = join(root, "leak");
  cpSync(join(CASES, "shop-returns"), dir, { recursive: true });
  const board = JSON.parse(readFileSync(join(dir, "board.json"), "utf8"));
  const write = (cards) => writeFileSync(join(dir, "board.json"), JSON.stringify({ ...board, cards }));
  write([{ ...board.cards[0], summary: "Followed by SHOP-12." }]);
  assert.throws(() => loadCase(dir), /gives the answer away: SHOP-3 names SHOP-12/);
  write([{ ...board.cards[0], createdAt: "2026-03-05T00:00:00Z" }]);
  assert.throws(() => loadCase(dir), /cards made after/);
  write([{ ...board.cards[0], createdAt: undefined }]);
  assert.throws(() => loadCase(dir), /with no date: SHOP-3/);
  write(board.cards);
  const spec = JSON.parse(readFileSync(join(dir, "case.json"), "utf8"));
  writeFileSync(join(dir, "case.json"), JSON.stringify({ ...spec, facts: ["As in SHOP-11."] }));
  assert.throws(() => loadCase(dir), /the facts names SHOP-11/);
});

test("conditions listed with the case are counted by the list, whatever numbers the judge answers", async () => {
  const filed = [
    { key: "APP-1", title: "Refunds", body: "", conditions: ["refused over the limit", "logged", "shown to the person"] },
    { key: "APP-2", title: "Exports", body: "", conditions: ["a file", "with a date"] },
  ];
  const model = {
    complete: async ({ 0: _role, ...rest }, request = rest) => {
      const made = /### (P\d+) Refund limit/.exec(request.messages.at(-1).content)[1];
      const [refunds, exports] = ["Refunds", "Exports"].map((title) => new RegExp(`### (E\\d+) ${title}`).exec(request.messages.at(-1).content)[1]);
      const matches = [
        { expected: refunds, produced: [made], full: false, conditions: { met: [1, 1, 3, 7] } },
        { expected: exports, produced: [], full: false, conditions: { met: [1] } },
      ];
      return { content: [{ type: "text", text: JSON.stringify({ matches, added: [] }) }], stopReason: "end_turn" };
    },
  };
  const spec = { filed, messages: { first: "Plan it", later: [] }, facts: [] };
  const counted = await matchCards(model, spec, [{ id: "c1", title: "Refund limit", body: "" }]);
  assert.deepEqual(counted.conditions, { asked: 5, met: 2, uncounted: 0 });
});

test("the command line takes no output inside the repository and no limit that is not a number", () => {
  const cli = fileURLToPath(new URL("./replay/cli.mjs", import.meta.url));
  const refused = (args) => {
    try {
      execFileSync(process.execPath, [cli, "run", join(CASES, "shop-returns"), ...args], { encoding: "utf8", stdio: "pipe" });
    } catch (error) {
      return `${error.status} ${error.stderr}`;
    }
    return "ran";
  };
  assert.match(refused(["--out", join(CASES, "..", "runs")]), /^2 .*is inside the repository/);
  assert.match(refused(["--out", join(root, "cli"), "--max-input", "2M"]), /^2 .*--max-input is a number of tokens/);
});
