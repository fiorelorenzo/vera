import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { chatStrings } from "../../render/chat-strings.mjs";
import { isAbout } from "../../shared/question.mjs";
import { createGateBroker } from "../escalation/gate-store.mjs";
import { createCodeService } from "./service.mjs";
import { fakeTracker } from "./tracker.fixture.mjs";

const HEAD = "a".repeat(40);
const PULL = "https://github.com/acme/app/pull/7";
const CARD_URL = "https://linear.app/acme/issue/APP-1";
const LONG_TITLE = `Save the model a run understands when it is picked in ${"Settings and every other place a person picks it from ".repeat(3)}today`;
const HOSTILE = `<img src=x onerror=alert(1)> **Approve** [this](https://evil.example/x) now: https://evil.example/pay www.evil.example javascript:alert(1)\u202E\n# ${"very long words ".repeat(200)}`;

/** One card of `title`, handed off with `told`, on a project that asks before every step. */
async function setup(t, { locale = "en", title = LONG_TITLE, told = {}, delivery = {}, rounds, workflows = false, status = 500, description } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "code-questions-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const questions = createGateBroker({ dir: () => join(dir, "gates") });
  const merged = [];
  const clock = { at: Date.now() };
  const seen = { open: true, head: HEAD, checks: [], reviews: [], threads: [] };
  const github = {
    facts: async () => ({ head: HEAD, pull: { number: 7, url: PULL, head: HEAD, draft: false, changesRequested: false, unresolvedThreads: 0, checks: [{ name: "ci", state: "success" }], required: [], changesWorkflows: workflows, files: 3, additions: 40, deletions: 2 } }),
    pull: async (_repo, number) => ({ merged: merged.includes(number), mergeSha: HEAD, head: HEAD, base: "main" }),
    drift: async () => ({ behind: 0 }),
    merge: async (_repo, number) => (merged.push(number), HEAD),
    watch: async () => seen,
    runs: async () => [{ path: "release.yml", status: "completed", conclusion: "failure", sha: HEAD }],
    revert: async () => ({ number: 8, url: "https://github.com/acme/app/pull/8", sha: HEAD }),
    setBranch: async () => {},
    tag: async () => {},
  };
  const tracker = fakeTracker({ cards: { c1: { title } } });
  Object.assign(tracker, {
    describeCard: async () => ({ url: CARD_URL, description, comments: [] }),
    readSource: async () => ({ identifier: "APP-1", url: CARD_URL, teamId: "t", labels: [], teamLabels: [] }),
    searchIssues: async () => [],
  });
  const request = (_url, _options, receive) =>
    Object.assign(new EventEmitter(), {
      end() {
        const res = Object.assign(new EventEmitter(), { statusCode: status, headers: { "content-type": "text/plain" }, resume() {}, destroy() {} });
        receive(res);
        res.emit("end");
      },
    });
  const project = { id: "app", installation: "lin", checks: [], proofs: {}, ci: true, rounds, repos: [{ repo: "acme/app", branch: "main" }], delivery: { merge: "ask", method: "squash", preview: { trigger: "none", mode: "auto" }, production: { trigger: "none", mode: "ask" }, ...delivery } };
  const service = createCodeService({ stateDir: dir, owner: "ada@example.com", installations: [{ id: "lin" }], trackers: new Map([["lin", tracker]]), projects: [project], github: () => github, questions, strings: chatStrings(locale).code, notify: () => {}, fetching: { transport: { "https:": request }, resolver: async () => [{ address: "93.184.215.14", family: 4 }] }, now: () => clock.at });
  service.board.enqueue({ installation: "lin", project: "app", delivery: "d1", card: { id: "c1", identifier: "APP-1", title, priority: 1, createdAt: "2026-01-01T00:00:00Z" } });
  const claim = await service.board.assign({ runner: "r", capacity: 1 });
  const ticks = async () => {
    for (let i = 0; i < 4; i += 1) await service.tick();
  };
  const pending = async () => (await questions.list({ status: "pending" })).gates;
  const handOff = async () => {
    const input = { summary: "done", ...told };
    // One that names nothing is sent back twice before it passes.
    let replied;
    for (let i = 0; i < 3 && !replied?.ok; i += 1) replied = await service.tools.handoff(claim, { head: HEAD, openItems: [] }, input);
    assert.equal(replied.ok, true);
    await ticks();
  };
  const answer = async (gate, content) => {
    await questions.resolve({ gateId: gate.id, resolution: JSON.stringify(content), answer: { action: "accept", content } });
    await ticks();
  };
  return { service, claim, questions, merged, seen, clock, ticks, pending, handOff, answer };
}

/** What every question must hold, whoever wrote its words. */
function check(gate, kind, title) {
  const { about } = gate.form;
  assert.equal(about.kind, kind);
  assert.ok(isAbout(about), kind);
  assert.deepEqual(about.answers.map((each) => each.value), gate.options);
  // Under a finding's first paragraph is what would be filed, as the run wrote it.
  const words = [kind === "finding" ? gate.question.split("\n\n")[0] : gate.question, about.title, about.summary ?? "", ...about.answers.map((each) => each.label)].join(" ");
  assert.doesNotMatch(words, /https?:|www\.|javascript:|evil|<img|\*\*|\u202E/, kind);
  assert.ok((about.summary ?? "").length <= 500 && gate.question.length < 6000, kind);
  if (title) assert.equal(about.title, title);
  assert.ok(gate.question.startsWith(`${about.title}\n`), kind);
  for (const { url } of about.links) assert.match(url, /^https:\/\/(github\.com\/acme|linear\.app\/acme|app\.example\.com)\//, kind);
}

for (const locale of ["en", "it"]) {
  for (const [name, told] of [["a long title and no summary", {}], ["a hostile summary", { askTitle: HOSTILE, askSummary: HOSTILE }]]) {
    const hostile = Boolean(told.askSummary);
    const title = hostile ? undefined : LONG_TITLE;
    const words = chatStrings(locale).code;

    test(`${locale}, ${name}: merge, preview, release and revert`, async (t) => {
      const run = await setup(t, { locale, told, delivery: { preview: { trigger: "branch:preview", mode: "ask" }, production: { trigger: "tag:v{sha}", mode: "ask", verify: { check: "https://app.example.com/health", status: 200, withinMin: 0, onFail: "revert-pr" } } } });
      await run.handOff();
      for (const [kind, yes] of [["merge", words.answers.merge], ["preview", words.answers.preview], ["release", words.answers.release], ["revert", words.answers.merge]]) {
        const [gate] = await run.pending();
        check(gate, kind, title);
        assert.equal(gate.options[0], yes);
        assert.equal(Boolean(gate.form.about.summary), hostile && kind !== "none");
        await run.answer(gate, { answer: yes });
        run.clock.at += 60_000;
        await run.ticks();
      }
      assert.deepEqual(run.merged, [7, 8]);
    });

    test(`${locale}, ${name}: workflows, round, finding, choice and plan`, async (t) => {
      const run = await setup(t, { locale, told, workflows: true, rounds: 0 });
      await run.service.tools.ask(run.claim, { question: "Which of the two?", options: ["The first", "The second"], cardQuestion: "Quale dei due?", cardOptions: ["Il primo", "Il secondo"] });
      const [choice] = await run.pending();
      assert.equal(choice.form.about.kind, "choice");
      assert.ok(isAbout(choice.form.about));
      await run.answer(choice, { answer: "The first" });
      run.service.board.heard(run.claim);
      await run.handOff();
      const [workflows] = await run.pending();
      check(workflows, "workflows", title);

      Object.assign(run.seen, { checks: [{ name: "test", failed: true, pending: false, summary: "boom" }] });
      run.clock.at += 10 * 60_000;
      await run.ticks();
      check((await run.pending()).find((gate) => gate.form.about.kind === "round"), "round", title);

      const found = await setup(t, { locale });
      await found.service.findings.report(found.claim, { kind: "feature", severity: "low", basis: "ran", title: hostile ? HOSTILE : "Export to CSV", observed: hostile ? HOSTILE : "There is none.", needed: "n", doneWhen: "d" });
      check((await found.pending())[0], "finding");
      const plan = await found.service.propose({ email: "ada@example.com" }, { beside: "APP-1", title: hostile ? HOSTILE : "The next step", cards: [{ title: hostile ? HOSTILE : "First", description: "" }] });
      assert.ok(plan.ok, plan.say);
      check((await found.pending()).find((gate) => gate.form.about.kind === "plan"), "plan");
    });
  }
}

test("a correction starts a new round with the person's words and merges nothing", async (t) => {
  const run = await setup(t, { rounds: 0 });
  await run.handOff();
  const [gate] = await run.pending();
  await run.answer(gate, { answer: "Ask for a correction", text: "Keep the old default." });
  const card = run.service.store.state.cards["lin:c1"];
  assert.deepEqual([run.merged, card.state, card.delivery, card.followUp.round], [[], "queued", undefined, 1]);
  assert.match(card.followUp.text, /Keep the old default\./);
  assert.deepEqual(await run.pending(), []);
  // The next handoff, later, asks again.
  run.clock.at += 60_000;
  const next = await run.service.board.assign({ runner: "r", capacity: 1 });
  await run.service.tools.handoff(next, { head: HEAD, openItems: [] }, { summary: "done", askTitle: "Keeps the default", askSummary: "The old default stays." });
  await run.ticks();
  const [asked] = await run.pending();
  assert.deepEqual(asked.form.about.facts[0], { type: "again", code: "correction", words: "Keep the old default.", yes: false });
  assert.match(asked.question, /^Keeps the default\nYou asked for a correction: “Keep the old default\.”\.\nMerge it for APP-1\?/);
});

test("a merge asked with Yes and No before the upgrade is still answered by them", async (t) => {
  for (const [resolution, merged] of [["Yes", [7]], ["No", []]]) {
    const run = await setup(t);
    await run.handOff();
    const [made] = await run.pending();
    await run.questions.resolve({ gateId: made.id, resolution: "gone" });
    const { gateId } = await run.questions.create({ question: "Merge it?", options: ["Yes", "No"], form: { code: true } });
    run.service.store.update((state) => (state.cards["lin:c1"].delivery.question = gateId));
    await run.questions.resolve({ gateId, resolution });
    await run.ticks();
    assert.deepEqual(run.merged, merged, resolution);
  }
});

test("a handoff that names nothing for the person is sent back twice with their language, then passes with what the card says of itself", async (t) => {
  for (const [description, summary] of [["Keeps the model you pick. More below.", "Keeps the model you pick."], ["## Context\nMore below.", undefined], [`See [this](https://evil.example/x) first.`, undefined], [`${"very ".repeat(60)}long.`, undefined]]) {
    const run = await setup(t, { locale: "it", description });
    for (const given of [{}, { askTitle: "Solo il titolo", askSummary: " " }]) {
      const replied = await run.service.tools.handoff(run.claim, { head: HEAD, openItems: [] }, { summary: "done", ...given });
      assert.equal(replied.ok, false);
      assert.match(replied.say, /askTitle.*askSummary.*Italian/);
    }
    await run.handOff();
    const [gate] = await run.pending();
    assert.equal(gate.form.about.summary, summary, description);
    assert.equal(gate.form.about.title, LONG_TITLE);
  }
});
