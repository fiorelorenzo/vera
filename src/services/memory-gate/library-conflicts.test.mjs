// Memories against a person's rules and skills, against a real skills working copy (git, the lint, the proposals) reached over HTTP through the gate's client, with a fake Hindsight and a model double.
import { test } from "node:test";
import assert from "node:assert/strict";
import { LIBRARY_LIMITS, findLibraryConflicts, passagesOf, planLibraryCandidates, sourcePassages } from "./library-conflicts.mjs";
import { answerConflict, confirmedChecker, findConflicts, isInOpenConflict, listOpenConflicts, listSettledConflicts, undoSettled } from "./conflicts.mjs";
import { hasOpenConflicts } from "./conflict-marks.mjs";
import { reconcileRuleRecords } from "./library-answers.mjs";
import { runGateTool } from "./gate-tools.mjs";
import { personActor, teamActor } from "../skills/store.mjs";
import { BANK, GROUP, NOW, PERSON, POSTS_MEMORY, REPLACEMENT, REPORT_MEMORY, RULES, SKILL, TEAM_MEMORY, UNRELATED, ago, fact, git, modelDouble, withWorld } from "./library-world.fixture.mjs";

const find = (env, facts, { bank = BANK, group = false, model = modelDouble(), limits } = {}) => findLibraryConflicts({ callModel: model.callModel, facts, store: env.conflicts, bank, group, library: env.library, now: () => NOW, ...(limits ? { limits } : {}) });
const answer = (env, id, given, { bank = BANK, by = "owner" } = {}) => answerConflict({ store: env.conflicts, call: env.hindsight.call, bank, id, answer: given, library: env.library, by, now: () => NOW });

// ---------------------------------------------------------------------------------------------------------------------------------------------------------------------
// Shortlist

test("passages are exact excerpts: a line of a list, a run of plain lines, never a heading or a code fence", () => {
  const text = ["# Title", "", "- first item of the list that is long enough", "- second item of the list that is long enough", "", "A paragraph that spans", "two lines of plain text.", "", "```", "not a passage, inside a fence of code", "```", "short"].join("\n");
  assert.deepEqual(passagesOf(text), ["- first item of the list that is long enough", "- second item of the list that is long enough", "A paragraph that spans\ntwo lines of plain text."]);
  for (const passage of passagesOf(text)) assert.equal(text.split(passage).length - 1, 1);
});

test("a passage that occurs twice in its file is not offered: it could not be replaced exactly", () => {
  const passages = sourcePassages({ rules: [{ target: "rules/rules.md", text: "- Never push to main without a review.\n- Never push to main without a review.\n- Ask before deploying to production.\n", updatedAt: null }] });
  assert.deepEqual(passages.map((p) => p.passage), ["- Ask before deploying to production."]);
});

test("only a memory that shares the rare words of a passage is a candidate, and no model is asked about the rest", async () => {
  await withWorld({}, async (env) => {
    const model = modelDouble();
    const done = await find(env, [...UNRELATED, POSTS_MEMORY], { model });
    assert.deepEqual(model.asked, ["m-posts"], "40 unrelated memories cost no candidate");
    assert.equal(done.counts.libraryModelCalls, 1);
    assert.equal(done.counts.libraryCandidates, 1);
  });
});

test("a run asks the model at most callsPerRun times and says how many candidates wait", async () => {
  await withWorld({}, async (env) => {
    const many = Array.from({ length: 5 }, (_, n) => fact(`p${n}`, `The social posts of the harbour client go out on Monday and Friday at 18:30, note ${n}.`, { mentioned_at: ago(n + 1) }));
    const model = modelDouble({});
    const done = await find(env, many, { model, limits: { ...LIBRARY_LIMITS, callsPerRun: 1, candidatesPerCall: 2 } });
    assert.equal(done.counts.libraryModelCalls, 1);
    assert.equal(model.asked.length, 2);
    assert.equal(done.counts.libraryPending, 3);
    // What was judged is not asked again: the next run takes the next ones.
    const next = await find(env, many, { model, limits: { ...LIBRARY_LIMITS, callsPerRun: 1, candidatesPerCall: 2 } });
    assert.equal(new Set(model.asked).size, 4);
    assert.equal(next.counts.libraryPending, 1);
  });
});

test("planLibraryCandidates pairs each memory with its single best passage, strongest overlap first", async () => {
  const passages = sourcePassages({ rules: [{ target: "rules/rules.md", text: RULES }], skills: [{ scope: "library", ...SKILL }] });
  const { candidates } = await planLibraryCandidates([REPORT_MEMORY, POSTS_MEMORY, ...UNRELATED], passages);
  assert.deepEqual(candidates.map((c) => c.fact.id).sort(), ["m-posts", "m-report"]);
  assert.match(candidates.find((c) => c.fact.id === "m-posts").source.passage, /social posts of the harbour client/);
  assert.match(candidates.find((c) => c.fact.id === "m-report").source.passage, /Send the finished report/);
});

// ---------------------------------------------------------------------------------------------------------------------------------------------------------------------
// A rule: one proposal through the proposals path

test("a memory that contradicts an always-on rule opens one proposal naming both texts with their dates, and asking again opens no second", async () => {
  await withWorld({ skill: null, team: null }, async (env) => {
    const model = modelDouble();
    const done = await find(env, [...UNRELATED, POSTS_MEMORY], { model });
    assert.equal(done.counts.libraryProposals, 1);
    assert.deepEqual(done.failures, []);
    const open = await env.lib.proposals.list({ state: "open" });
    assert.equal(open.length, 1);
    const [proposal] = open;
    assert.equal(proposal.target, "rules/rules.md");
    assert.equal(proposal.before, "- Publish the social posts of the harbour client on Monday and Friday at 18:30.");
    assert.equal(proposal.after, REPLACEMENT["m-posts"].replacement);
    assert.equal(proposal.by, `cleanup:${PERSON}`);
    assert.match(proposal.why, /moved the social posts of the harbour client to Tuesday and Thursday/, "the memory's text");
    assert.match(proposal.why, /recorded 2026-12-14/, "the memory's date");
    assert.match(proposal.why, /Publish the social posts of the harbour client on Monday and Friday/, "the rule's text");
    const ruleDay = (await env.lib.history({ file: "rules/rules.md", limit: 1 }))[0].at.slice(0, 10);
    assert.ok(proposal.why.includes(`last changed ${ruleDay}`), "the rule's date");
    assert.equal(proposal.evidence.memory.id, "m-posts");
    // The record points at the proposal and shows on the Maintenance tab as a question about a rule.
    const [question] = listOpenConflicts(env.conflicts, BANK);
    assert.equal(question.kind, "rule");
    assert.equal(question.rule.proposal, proposal.id);
    assert.equal(question.b.text, proposal.before);
    // Idempotent per pair: the second run neither asks the model nor opens another proposal.
    const again = await find(env, [...UNRELATED, POSTS_MEMORY], { model });
    assert.equal(again.counts.libraryModelCalls, 0);
    assert.equal((await env.lib.proposals.list()).length, 1);
    // A crash between opening the proposal and writing the record cannot open a second one either: the reference makes the call idempotent.
    const twice = await env.library.propose(BANK, { target: proposal.target, before: proposal.before, after: proposal.after, why: "again", ref: question.id });
    assert.equal(twice.id, proposal.id);
  });
});

test("a rule changes only when the person approves: yes applies the proposal, nothing is invalidated", async () => {
  await withWorld({ skill: null, team: null }, async (env) => {
    await find(env, [POSTS_MEMORY]);
    const [question] = listOpenConflicts(env.conflicts, BANK);
    assert.equal((await env.lib.rules.get()).files.rules, RULES, "nothing changed yet");
    await answer(env, question.id, { kind: "update_rule" });
    assert.match((await env.lib.rules.get()).files.rules, /Publish the social posts of the harbour client on Tuesday and Thursday at 18:30/);
    assert.equal((await env.lib.proposals.list({ state: "approved" })).length, 1);
    assert.equal(env.conflicts.read(BANK).records[question.id].state, "answered");
    assert.deepEqual(env.hindsight.patches(), []);
  });
});

test("a rejected proposal invalidates the memory with an undo, and the rule is left as it is", async () => {
  await withWorld({ skill: null, team: null }, async (env) => {
    await find(env, [POSTS_MEMORY]);
    const [question] = listOpenConflicts(env.conflicts, BANK);
    await answer(env, question.id, { kind: "memory_wrong" });
    assert.equal((await env.lib.rules.get()).files.rules, RULES);
    assert.equal((await env.lib.proposals.list({ state: "refused" })).length, 1);
    const [patch] = env.hindsight.patches();
    assert.equal(patch.path, "/memories/m-posts");
    assert.equal(patch.body.state, "invalidated");
    const [settled] = listSettledConflicts(env.conflicts, BANK);
    assert.equal(settled.source, "rule");
    assert.equal(settled.settled.invalidated, "m-posts");
    await undoSettled({ store: env.conflicts, call: env.hindsight.call, bank: BANK, id: question.id, by: "owner", now: () => NOW });
    assert.equal(env.hindsight.patches().at(-1).body.state, "valid");
    assert.equal(listOpenConflicts(env.conflicts, BANK).length, 0, "the proposal is decided: undoing does not reopen a question about it");
  });
});

test("a proposal decided on the rules page closes its record: approved keeps the memory, refused invalidates it", async () => {
  await withWorld({ skill: null, team: null }, async (env) => {
    const second = fact("m-second", "From 2026-12-15 the harbour client wants the social posts on Wednesday only at 18:30, no longer Monday and Friday.", { mentioned_at: "2026-12-15T09:00:00Z" });
    await find(env, [POSTS_MEMORY]);
    const [first] = listOpenConflicts(env.conflicts, BANK);
    const [proposal] = await env.lib.proposals.list({ state: "open" });
    await env.lib.proposals.decide(proposal.id, "refuse", personActor(PERSON));
    assert.equal(await reconcileRuleRecords({ store: env.conflicts, call: env.hindsight.call, bank: BANK, library: env.library, now: () => NOW }), 1);
    assert.equal(env.hindsight.patches()[0].path, "/memories/m-posts");
    assert.equal(env.conflicts.read(BANK).records[first.id].state, "settled");
    // The rule is still as it was, so another memory about it opens its own proposal, and approving that one closes its record without touching the memory.
    await find(env, [second], { model: modelDouble({ "m-second": { reason: "Wednesday only against Monday and Friday.", replacement: "- Publish the social posts of the harbour client on Wednesday at 18:30." } }) });
    const [next] = await env.lib.proposals.list({ state: "open" });
    await env.lib.proposals.decide(next.id, "approve", personActor(PERSON));
    assert.equal(await reconcileRuleRecords({ store: env.conflicts, call: env.hindsight.call, bank: BANK, library: env.library, now: () => NOW }), 1);
    assert.equal(env.hindsight.patches().length, 1);
    assert.equal(listOpenConflicts(env.conflicts, BANK).length, 0);
  });
});

test("while a proposal about a rule is open, a second memory about the same rule waits for it", async () => {
  await withWorld({ skill: null, team: null }, async (env) => {
    const second = fact("m-second", "From 2026-12-15 the harbour client wants the social posts on Wednesday only at 18:30, no longer Monday and Friday.", { mentioned_at: "2026-12-15T09:00:00Z" });
    const model = modelDouble({ ...REPLACEMENT, "m-second": { reason: "Wednesday only.", replacement: "- Publish the social posts of the harbour client on Wednesday at 18:30." } });
    await find(env, [POSTS_MEMORY, second], { model });
    assert.equal((await env.lib.proposals.list({ state: "open" })).length, 1);
  });
});

test("a rewritten rule the lint refuses opens no proposal and is not asked again", async () => {
  await withWorld({ skill: null, team: null }, async (env) => {
    const model = modelDouble({ "m-posts": { reason: "Monday against Tuesday.", replacement: "- Publish the social posts of the harbour client on Tuesday \u2014 and Thursday at 18:30." } });
    const done = await find(env, [POSTS_MEMORY], { model });
    assert.equal(done.counts.libraryProposals, 0);
    assert.equal(done.failures.length, 1);
    assert.equal((await env.lib.proposals.list()).length, 0);
    const again = await find(env, [POSTS_MEMORY], { model });
    assert.equal(again.counts.libraryModelCalls, 0);
  });
});

// ---------------------------------------------------------------------------------------------------------------------------------------------------------------------
// A skill of the library: a question, and the answer edits the skill

test("a memory that contradicts a library skill is one question to the person, and no proposal", async () => {
  await withWorld({ rules: null, team: null }, async (env) => {
    const done = await find(env, [...UNRELATED, REPORT_MEMORY]);
    assert.equal(done.counts.libraryQuestions, 1);
    assert.equal(done.counts.libraryProposals, 0);
    const questions = listOpenConflicts(env.conflicts, BANK);
    assert.equal(questions.length, 1);
    const [question] = questions;
    assert.equal(question.kind, "skill");
    assert.equal(question.skill.scope, "library");
    assert.equal(question.skill.name, "weekly-harbour-report");
    assert.equal(question.a.id, "m-report");
    assert.match(question.b.text, /every Thursday morning/);
    assert.deepEqual(await env.lib.proposals.list(), []);
    const again = await find(env, [REPORT_MEMORY]);
    assert.equal(again.counts.libraryModelCalls, 0, "one question per pair, however many runs");
    assert.equal(listOpenConflicts(env.conflicts, BANK).length, 1);
  });
});

test("answering 'update the skill' edits the skill through the skills service with a commit that can be undone", async () => {
  await withWorld({ rules: null, team: null }, async (env) => {
    await find(env, [REPORT_MEMORY]);
    const [question] = listOpenConflicts(env.conflicts, BANK);
    const before = (await env.lib.get("weekly-harbour-report")).body;
    await answer(env, question.id, { kind: "update_skill" });
    const edited = (await env.lib.get("weekly-harbour-report")).body;
    assert.match(edited, /Send the finished report to the harbour client every Friday afternoon/);
    assert.doesNotMatch(edited, /Thursday morning/);
    assert.match(edited, /Collect the tide tables/, "the rest of the skill is untouched");
    const closed = env.conflicts.read(BANK).records[question.id];
    assert.equal(closed.state, "answered");
    assert.equal(closed.answer.kind, "update_skill");
    assert.match(closed.answer.commit, /^[0-9a-f]{40}$/);
    // The edit is one commit of the skill's own history, by the person's answer, and the library undoes it.
    assert.equal(git(env.dir, "rev-parse", "HEAD").trim(), closed.answer.commit);
    assert.match(git(env.dir, "log", "-1", "--format=%s%n%b"), new RegExp(`skill\\(people/${PERSON}/weekly-harbour-report\\): update[\\s\\S]*Actor: person:${PERSON}`));
    const history = await env.lib.history({ name: "weekly-harbour-report" });
    assert.equal(history[0].commit, closed.answer.commit);
    await env.lib.revert(closed.answer.commit, personActor(PERSON), { why: "undo the answer" });
    assert.equal((await env.lib.get("weekly-harbour-report")).body, before);
    // The memory the person kept is confirmed: the cleanup never invalidates or merges it.
    assert.ok(confirmedChecker(env.conflicts, BANK)({ id: "m-report" }));
    assert.deepEqual(env.hindsight.patches(), []);
  });
});

test("a rewrite the skills service's lint would refuse is no question, and is not asked again; a skill that changed since leaves the question open", async () => {
  await withWorld({ rules: null, team: null }, async (env) => {
    const refusing = modelDouble({ "m-report": { reason: "Thursday against Friday.", replacement: "2. Send the finished report \u2014 every Friday afternoon." } });
    const done = await find(env, [REPORT_MEMORY], { model: refusing });
    assert.equal(done.counts.libraryQuestions, 0);
    assert.equal(done.failures.length, 1);
    assert.equal(listOpenConflicts(env.conflicts, BANK).length, 0);
    assert.equal((await find(env, [REPORT_MEMORY], { model: refusing })).counts.libraryModelCalls, 0);

    // A question whose excerpt was edited away since: the answer is refused, nothing changes and the question stays.
    const other = fact("m-report-2", "Since 2026-12-13 the weekly harbour report is sent to the harbour client every Wednesday evening, not on Thursday morning.", { mentioned_at: "2026-12-13T09:00:00Z" });
    await find(env, [other], { model: modelDouble({ "m-report-2": { reason: "Thursday against Wednesday.", replacement: "2. Send the finished report to the harbour client every Wednesday evening." } }) });
    const [question] = listOpenConflicts(env.conflicts, BANK);
    await env.lib.edit({ name: "weekly-harbour-report", oldText: "every Thursday morning before ten", newText: "every day before ten" }, personActor(PERSON), { why: "the skill changed meanwhile" });
    const before = (await env.lib.get("weekly-harbour-report")).body;
    await assert.rejects(answer(env, question.id, { kind: "update_skill" }), (err) => err.status === 422);
    assert.equal((await env.lib.get("weekly-harbour-report")).body, before);
    assert.equal(env.conflicts.read(BANK).records[question.id].state, "open");
  });
});

test("'the memory is wrong' invalidates the memory with an undo, and 'both hold' keeps both", async () => {
  await withWorld({ rules: null, team: null }, async (env) => {
    await find(env, [REPORT_MEMORY]);
    const [question] = listOpenConflicts(env.conflicts, BANK);
    await answer(env, question.id, { kind: "memory_wrong" });
    assert.equal(env.hindsight.patches()[0].path, "/memories/m-report");
    assert.equal(env.hindsight.patches()[0].body.state, "invalidated");
    assert.match((await env.lib.get("weekly-harbour-report")).body, /Thursday morning/, "the skill is not touched");
    const [settled] = listSettledConflicts(env.conflicts, BANK);
    assert.equal(settled.source, "skill");
    // The undo puts the memory back and the pair is a question again.
    await undoSettled({ store: env.conflicts, call: env.hindsight.call, bank: BANK, id: question.id, by: "owner", now: () => NOW });
    assert.equal(env.hindsight.patches().at(-1).body.state, "valid");
    assert.equal(listOpenConflicts(env.conflicts, BANK).length, 1);
    await answer(env, question.id, { kind: "both" });
    assert.equal(env.hindsight.patches().length, 2, "both hold invalidates nothing");
    assert.ok(confirmedChecker(env.conflicts, BANK)({ id: "m-report" }));
    assert.equal(listOpenConflicts(env.conflicts, BANK).length, 0);
  });
});

test("an answer a kind of question does not take is refused", async () => {
  await withWorld({}, async (env) => {
    await find(env, [REPORT_MEMORY]);
    const [question] = listOpenConflicts(env.conflicts, BANK);
    for (const kind of ["keep_a", "keep_b", "own", "update_rule"]) await assert.rejects(answer(env, question.id, { kind }), (err) => err.status === 400);
    assert.equal(env.hindsight.patches().length, 0);
  });
});

// ---------------------------------------------------------------------------------------------------------------------------------------------------------------------
// A team skill: the group archive's question, for the administrators

test("the group archive's memories are compared with the team's skills, and 'update the skill' edits the team skill with an undo", async () => {
  await withWorld({}, async (env) => {
    const done = await find(env, [TEAM_MEMORY], { bank: GROUP, group: true });
    assert.equal(done.counts.libraryQuestions, 1);
    const [question] = listOpenConflicts(env.conflicts, GROUP);
    assert.equal(question.kind, "skill");
    assert.equal(question.skill.scope, "team");
    assert.equal(question.class, "team_skill_conflict");
    const before = (await env.store.teamGet("onboarding-new-sitters")).body;
    await answer(env, question.id, { kind: "update_skill" }, { bank: GROUP, by: "admin" });
    const edited = (await env.store.teamGet("onboarding-new-sitters")).body;
    assert.match(edited, /planned on the Thursday of the week they join/);
    const closed = env.conflicts.read(GROUP).records[question.id];
    assert.match(closed.answer.commit, /^[0-9a-f]{40}$/);
    assert.match(git(env.dir, "log", "-1", "--format=%s%n%b"), /skill\(team\/onboarding-new-sitters\): update[\s\S]*Actor: team:admin/);
    await env.store.teamRevert(closed.answer.commit, teamActor("admin@example.com"), { why: "undo" });
    assert.equal((await env.store.teamGet("onboarding-new-sitters")).body, before);
  });
});

test("a person's own archive is never compared with the team's skills: an administrator would read their memory", async () => {
  await withWorld({ rules: null, skill: null }, async (env) => {
    const model = modelDouble();
    const done = await find(env, [TEAM_MEMORY], { model });
    assert.equal(done.counts.libraryCandidates, 0);
    assert.deepEqual(model.asked, []);
    assert.equal(listOpenConflicts(env.conflicts, BANK).length, 0);
  });
});

test("the group archive has no rules and no library: a bank that is no person's reads nothing of one", async () => {
  await withWorld({ team: null }, async (env) => {
    const model = modelDouble();
    const done = await find(env, [POSTS_MEMORY, REPORT_MEMORY], { bank: GROUP, group: true, model });
    assert.equal(done.counts.libraryCandidates, 0);
    assert.deepEqual(model.asked, []);
  });
});

// ---------------------------------------------------------------------------------------------------------------------------------------------------------------------
// What these questions are not

test("a recall is not marked for a memory that contradicts a rule or a skill, and a voice cannot answer such a question", async () => {
  await withWorld({}, async (env) => {
    await find(env, [POSTS_MEMORY, REPORT_MEMORY]);
    assert.equal(listOpenConflicts(env.conflicts, BANK).length, 2);
    assert.equal(isInOpenConflict(env.conflicts, BANK, ["m-posts", "m-report"]).size, 0);
    assert.equal(hasOpenConflicts(env.conflicts, BANK), false);
    const [question] = listOpenConflicts(env.conflicts, BANK);
    const result = await runGateTool({ name: "answer_memory_conflict", args: { conflict_id: question.id, answer: "both" }, bank: BANK, store: env.conflicts, call: env.hindsight.call, by: "chat", now: () => NOW });
    assert.equal(result.isError, true);
    assert.match(result.text, /Memory page/);
    assert.equal(env.conflicts.read(BANK).records[question.id].state, "open");
  });
});

test("a memory that left the archive closes its question", async () => {
  await withWorld({ rules: null, team: null }, async (env) => {
    await find(env, [REPORT_MEMORY]);
    await findConflicts({ call: env.hindsight.call, callModel: async () => ({ content: [] }), facts: [], store: env.conflicts, bank: BANK, now: () => NOW });
    assert.equal(listOpenConflicts(env.conflicts, BANK).length, 0);
  });
});

// ---------------------------------------------------------------------------------------------------------------------------------------------------------------------
// Which is the newer: the memory or the text

const NEWER_TEXT = "2026-12-19T10:00:00Z";

test("a skill changed after the memory was recorded is a question with no rewrite, first 'the memory is out of date', and the model is told both dates", async () => {
  await withWorld({ rules: null, team: null, writtenAt: NEWER_TEXT }, async (env) => {
    const model = modelDouble();
    const done = await find(env, [REPORT_MEMORY], { model });
    assert.equal(done.counts.libraryQuestions, 1);
    assert.match(model.requests[0], /recorded 2026-12-12/);
    assert.match(model.requests[0], /last changed 2026-12-19/);
    assert.match(model.requests[0], /changed AFTER the memory was recorded: write no replacement/);
    const [question] = listOpenConflicts(env.conflicts, BANK);
    assert.equal(question.sourceNewer, true);
    assert.equal(question.skill.newText, null, "no rewrite of a skill that is the likelier truth");
    const before = (await env.lib.get("weekly-harbour-report")).body;
    await assert.rejects(answer(env, question.id, { kind: "update_skill" }), (err) => err.status === 400);
    assert.equal((await env.lib.get("weekly-harbour-report")).body, before);
    await answer(env, question.id, { kind: "memory_wrong" });
    assert.equal(env.hindsight.patches()[0].path, "/memories/m-report");
    assert.equal(listSettledConflicts(env.conflicts, BANK)[0].source, "skill");
    await undoSettled({ store: env.conflicts, call: env.hindsight.call, bank: BANK, id: question.id, by: "owner", now: () => NOW });
    assert.equal(listOpenConflicts(env.conflicts, BANK).length, 1, "undone, it is a question again");
    await answer(env, question.id, { kind: "both" });
    assert.ok(confirmedChecker(env.conflicts, BANK)({ id: "m-report" }));
    assert.equal((await env.lib.history({ name: "weekly-harbour-report" })).length, 1, "the skill was never edited");
  });
});

test("a rule changed after the memory was recorded opens no proposal, only a question whose answers are the memory is out of date or both hold", async () => {
  await withWorld({ skill: null, team: null, writtenAt: NEWER_TEXT }, async (env) => {
    const done = await find(env, [POSTS_MEMORY]);
    assert.equal(done.counts.libraryProposals, 0);
    assert.equal(done.counts.libraryQuestions, 1);
    assert.deepEqual(await env.lib.proposals.list(), []);
    const [question] = listOpenConflicts(env.conflicts, BANK);
    assert.equal(question.kind, "rule");
    assert.equal(question.sourceNewer, true);
    assert.equal(question.rule.proposal, null);
    // Reading the proposals of the open rule records does not trip over the missing one.
    assert.equal(await reconcileRuleRecords({ store: env.conflicts, call: env.hindsight.call, bank: BANK, library: env.library, now: () => NOW }), 0);
    await assert.rejects(answer(env, question.id, { kind: "update_rule" }), (err) => err.status === 400);
    await answer(env, question.id, { kind: "memory_wrong" });
    assert.equal(env.hindsight.patches()[0].path, "/memories/m-posts");
    assert.equal((await env.lib.rules.get()).files.rules, RULES);
    await undoSettled({ store: env.conflicts, call: env.hindsight.call, bank: BANK, id: question.id, by: "owner", now: () => NOW });
    assert.equal(listOpenConflicts(env.conflicts, BANK).length, 1);
    await answer(env, question.id, { kind: "both" });
    assert.equal(listOpenConflicts(env.conflicts, BANK).length, 0);
  });
});

test("when the memory is the newer the rewrite is proposed, as before: both orders", async () => {
  await withWorld({ skill: null, team: null }, async (env) => {
    const done = await find(env, [POSTS_MEMORY]);
    assert.equal(done.counts.libraryProposals, 1);
    const [proposal] = await env.lib.proposals.list({ state: "open" });
    assert.equal(proposal.after, REPLACEMENT["m-posts"].replacement);
    assert.equal(listOpenConflicts(env.conflicts, BANK)[0].sourceNewer, undefined);
  });
  await withWorld({ rules: null, team: null }, async (env) => {
    await find(env, [REPORT_MEMORY]);
    const [question] = listOpenConflicts(env.conflicts, BANK);
    assert.equal(question.skill.newText, REPLACEMENT["m-report"].replacement);
  });
});

test("a candidate the model gave no verdict for is counted, not judged, and asked again next run", async () => {
  await withWorld({}, async (env) => {
    const skipping = modelDouble(REPLACEMENT, { skip: ["m-report"] });
    const first = await find(env, [POSTS_MEMORY, REPORT_MEMORY], { model: skipping });
    assert.equal(first.counts.libraryNoVerdict, 1);
    assert.equal(first.counts.libraryProposals, 1);
    const again = await find(env, [POSTS_MEMORY, REPORT_MEMORY]);
    assert.equal(again.counts.libraryModelCalls, 1, "the skipped one is asked again, the judged one is not");
    assert.equal(again.counts.libraryQuestions, 1);
  });
});

test("the overlap score is a number for every candidate and what the candidates are ordered by", async () => {
  const passages = sourcePassages({ rules: [{ target: "rules/rules.md", text: RULES }], skills: [{ scope: "library", ...SKILL }] });
  const { candidates } = await planLibraryCandidates([REPORT_MEMORY, POSTS_MEMORY], passages);
  assert.ok(candidates.length === 2 && candidates.every((c) => Number.isFinite(c.score) && c.score > 0));
  assert.ok(candidates[0].score >= candidates[1].score);
});

// ---------------------------------------------------------------------------------------------------------------------------------------------------------------------
// The proof a question about a rule or a skill needs (LOR-1428)

test("a memory the verdict calls a contradiction becomes a proposal or a question only with a proof: a memory that restates the rule, or a note that only shares its topic, is judged and never asked again", async () => {
  await withWorld({}, async (env) => {
    const restates = fact("m-same", "The social posts of the harbour client go out on Monday and Friday at 18:30.", { mentioned_at: ago(4) });
    const topic = fact("m-topic", "The harbour client reads the weekly harbour report every Thursday morning before ten.", { mentioned_at: ago(3) });
    // The model's verdicts say contradiction for all three; the proof refuses two (no quote of different values).
    const table = {
      "m-posts": REPLACEMENT["m-posts"],
      "m-same": { reason: "the same cadence", replacement: "- Publish the social posts of the harbour client on Monday and Friday at 18:30 sharp.", proof: null },
      "m-topic": { ...REPLACEMENT["m-report"], proof: { attribute: "report day", quoteA: "reads the weekly harbour report every Thursday", quoteB: "" } },
    };
    const first = modelDouble(table);
    const done = await find(env, [POSTS_MEMORY, restates, topic], { model: first });
    assert.deepEqual(first.proofs.sort(), ["m-posts", "m-same", "m-topic"]);
    assert.deepEqual([done.counts.libraryProofCalls, done.counts.libraryUnproven, done.counts.libraryProposals], [3, 2, 1]);
    assert.deepEqual((await env.lib.proposals.list({ state: "open" })).map((p) => p.evidence.memory.id), ["m-posts"]);
    const [record, ...rest] = listOpenConflicts(env.conflicts, BANK);
    assert.equal(rest.length, 0);
    assert.deepEqual([record.a.id, record.proof.ok], ["m-posts", true]);
    assert.match(record.proof.quoteA, /Tuesday and Thursday at 18:30/);
    assert.match(record.proof.quoteB, /Monday and Friday at 18:30/);
    const second = modelDouble(table);
    await find(env, [POSTS_MEMORY, restates, topic], { model: second });
    assert.deepEqual([second.asked, second.proofs], [[], []], "judged, so no verdict and no proof is asked again until the passage changes");
  });
});

test("a proof call that failed opens nothing and leaves the candidate unjudged, so the next run asks again", async () => {
  await withWorld({}, async (env) => {
    const inner = modelDouble();
    const broken = { callModel: async (request) => { if (request.toolChoice === "confirm_contradiction") throw new Error("model answered 503"); return inner.callModel(request); } };
    const done = await find(env, [POSTS_MEMORY], { model: broken });
    assert.match(done.failures[0], /503/);
    assert.deepEqual([listOpenConflicts(env.conflicts, BANK).length, (await env.lib.proposals.list()).length, env.conflicts.judged(BANK).size], [0, 0, 0]);
    const next = await find(env, [POSTS_MEMORY]);
    assert.equal(next.counts.libraryProposals, 1);
  });
});
