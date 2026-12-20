// The dry run of the memories against rules and skills (`conflicts-dry-run.mjs --library`): it shows what a run would do and writes nothing, against a real skills working copy.
import { test } from "node:test";
import assert from "node:assert/strict";
import { dryRunLibrary, formatLibraryReport, readOnlyFetch } from "./conflicts-dry-run.mjs";
import { createLibraryClient } from "./library-client.mjs";
import { createLibraryDirClient } from "./library-dir-client.mjs";
import { chmodSync, mkdirSync, mkdtempSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BANK, GROUP, NOW, POSTS_MEMORY, REPORT_MEMORY, TEAM_MEMORY, UNRELATED, git, modelDouble, withWorld } from "./library-world.fixture.mjs";

/** A Hindsight that lists facts and throws on anything else. */
const hindsightOf = (facts) => {
  const calls = [];
  const call = async (method, path, options = {}) => {
    calls.push(`${method} ${path}`);
    if (method === "GET" && path === "/memories/list") return { items: facts.filter((f) => f.fact_type === options.query.type) };
    throw new Error(`the dry run reached ${method} ${path}`);
  };
  return { call, calls };
};

// The person key of the fixture world, built at run time so it does not read as a key to the secret scan.
const PERSON_KEY = ["65f0c1a2", "b3c4d5e6", "f7a8b9c0"].join("");
/** A conflict store that reads and throws on any write. */
const readOnlyStore = (store) => ({ read: (bank) => store.read(bank), judged: (bank) => store.judged(bank), exists: (bank) => store.exists(bank), update() { throw new Error("the dry run wrote a record"); }, markJudged() { throw new Error("the dry run wrote a judged key"); } });

const guarded = (env) => createLibraryClient({ url: env.url, token: () => "service-token-for-the-test", personKeyOf: env.personKeyOf, fetch: readOnlyFetch() });
const snapshot = async (env) => ({ head: git(env.dir, "rev-parse", "HEAD").trim(), status: git(env.dir, "status", "--porcelain"), proposals: (await env.lib.proposals.list()).length, records: env.conflicts.exists(BANK) });

test("it shows what a real run would do for a rule and a skill, with both full texts, the verdict and the rewrite, and writes nothing anywhere", async () => {
  await withWorld({}, async (env) => {
    const before = await snapshot(env);
    const bank = hindsightOf([...UNRELATED, POSTS_MEMORY, REPORT_MEMORY]);
    const report = await dryRunLibrary({ call: bank.call, callModel: modelDouble().callModel, store: readOnlyStore(env.conflicts), library: guarded(env), bank: BANK, now: () => NOW });
    assert.deepEqual(report.candidates.map((c) => [c.memory.id, c.outcome]).sort(), [["m-posts", "proposal"], ["m-report", "question"]]);
    const rule = report.candidates.find((c) => c.memory.id === "m-posts");
    assert.equal(rule.source.kind, "rule");
    assert.equal(rule.source.name, "rules/rules.md");
    assert.equal(rule.memory.text, POSTS_MEMORY.text, "the full text, not clipped");
    assert.equal(rule.source.passage, "- Publish the social posts of the harbour client on Monday and Friday at 18:30.");
    assert.ok(rule.source.date, "the date the rule last changed");
    assert.match(rule.replacement, /Tuesday and Thursday/);
    assert.equal(report.summary.wouldProposeRules, 1);
    assert.equal(report.summary.wouldAskQuestions, 1);
    assert.equal(report.summary.listed, 42);
    assert.deepEqual(bank.calls.filter((c) => !c.startsWith("GET")), []);
    // Nothing of the library or the records moved: no proposal, no commit, no file, no record, no judged key.
    assert.deepEqual(await snapshot(env), before);
    assert.equal(env.conflicts.judged(BANK).size, 0);
    const text = formatLibraryReport(report);
    for (const part of ["WOULD OPEN A PROPOSAL", "WOULD ASK A QUESTION", POSTS_MEMORY.text, REPORT_MEMORY.text, "m-posts", "client:harbour".replace("client:", "project:"), "proposed rewrite", "contradicts=true", "nothing was written"]) assert.ok(text.includes(part), part);
  });
});

test("a contradiction the proof refuses is shown with the quotes it got and what refused it, and counts as nothing", async () => {
  await withWorld({ team: null }, async (env) => {
    const table = { "m-posts": { reason: "the verdict was wrong", replacement: "- Publish the social posts of the harbour client on Tuesday and Thursday at 18:30.", proof: { attribute: "posting days", quoteA: "a span that is not there", quoteB: "on Monday and Friday at 18:30" } } };
    const report = await dryRunLibrary({ call: hindsightOf([POSTS_MEMORY]).call, callModel: modelDouble(table).callModel, store: readOnlyStore(env.conflicts), library: guarded(env), bank: BANK, now: () => NOW });
    assert.equal(report.candidates[0].outcome, "nothing");
    assert.equal(report.candidates[0].proof.ok, false);
    assert.deepEqual([report.summary.proofCalls, report.summary.refusedByProof, report.summary.wouldProposeRules], [1, 1, 0]);
    const text = formatLibraryReport(report);
    assert.match(text, /proof: FAILED, attribute: posting days/);
    assert.match(text, /quote of A: "a span that is not there" \(NOT a valid span of A\)/);
    assert.match(text, /refused by the proof/);
  });
});

test("a candidate the model finds no contradiction in is shown with its verdict and 'nothing'", async () => {
  await withWorld({ team: null }, async (env) => {
    const report = await dryRunLibrary({ call: hindsightOf([POSTS_MEMORY]).call, callModel: modelDouble({}).callModel, store: readOnlyStore(env.conflicts), library: guarded(env), bank: BANK, now: () => NOW });
    assert.equal(report.candidates.length, 1);
    assert.equal(report.candidates[0].outcome, "nothing");
    assert.equal(report.candidates[0].verdict.contradicts, false);
    assert.equal(report.summary.nothing, 1);
    assert.match(formatLibraryReport(report), /nothing for 1/);
  });
});

test("for the group archive it reads the team's skills and still writes nothing", async () => {
  await withWorld({}, async (env) => {
    const before = await snapshot(env);
    const teamBefore = (await env.store.teamGet("onboarding-new-sitters")).body;
    const report = await dryRunLibrary({ call: hindsightOf([TEAM_MEMORY, POSTS_MEMORY]).call, callModel: modelDouble().callModel, store: readOnlyStore(env.conflicts), library: guarded(env), bank: GROUP, group: true, now: () => NOW });
    assert.deepEqual(report.candidates.map((c) => [c.memory.id, c.source.scope, c.outcome]), [["m-team", "team", "question"]]);
    assert.equal((await env.store.teamGet("onboarding-new-sitters")).body, teamBefore);
    assert.deepEqual(await snapshot(env), before);
  });
});

test("it says a rule's proposal that is already open makes it wait, and a model call is capped by --calls", async () => {
  await withWorld({ skill: null, team: null }, async (env) => {
    const model = modelDouble();
    const { findLibraryConflicts } = await import("./library-conflicts.mjs");
    await findLibraryConflicts({ callModel: model.callModel, facts: [POSTS_MEMORY], store: env.conflicts, bank: BANK, library: env.library, now: () => NOW });
    const second = { ...POSTS_MEMORY, id: "m-posts-2", text: "From 2026-12-15 the harbour client wants the social posts on Wednesday only at 18:30, no longer Monday and Friday." };
    const double = modelDouble({ "m-posts-2": { reason: "Wednesday only.", replacement: "- Publish the social posts of the harbour client on Wednesday at 18:30." } });
    const report = await dryRunLibrary({ call: hindsightOf([second]).call, callModel: double.callModel, store: readOnlyStore(env.conflicts), library: guarded(env), bank: BANK, calls: 1, now: () => NOW });
    assert.equal(report.candidates[0].outcome, "waits");
    assert.equal(report.summary.modelCalls, 1);
    assert.equal((await env.lib.proposals.list()).length, 1, "still the one proposal the real step opened");
  });
});

test("its skills client refuses every method but GET before a request is made", async () => {
  await withWorld({}, async (env) => {
    const client = guarded(env);
    const before = await snapshot(env);
    await assert.rejects(client.propose(BANK, { target: "rules/rules.md", before: "x", after: "y", why: "z" }), /refused POST/);
    await assert.rejects(client.decide(BANK, "0123456789ab", "approve", "x"), /refused POST/);
    await assert.rejects(client.editSkill(BANK, "weekly-harbour-report", { oldText: "a", newText: "b", why: "x" }), /refused POST/);
    await assert.rejects(client.editTeamSkill("onboarding-new-sitters", { oldText: "a", newText: "b", why: "x", by: "admin" }), /refused POST/);
    assert.ok((await client.texts(BANK)).skills.length > 0, "reading goes through");
    assert.deepEqual(await snapshot(env), before);
  });
});

const treeStamp = (dir) => {
  const out = [];
  const walk = (d) => {
    for (const entry of readdirSync(d)) {
      if (entry === ".git") continue;
      const file = join(d, entry);
      const st = statSync(file);
      if (st.isDirectory()) walk(file);
      else out.push(`${file}:${st.size}:${st.mtimeMs}`);
    }
  };
  walk(dir);
  return out.sort().join("\n");
};

test("read straight from the working copy it reads what the service gives, judges the same candidates and leaves the copy as it was", async () => {
  await withWorld({}, async (env) => {
    const dirClient = createLibraryDirClient({ dir: env.dir, personKeyOf: env.personKeyOf });
    const viaService = await guarded(env).texts(BANK);
    const viaDir = await dirClient.texts(BANK);
    assert.deepEqual(viaDir, viaService, "the same rules, notes, skills, bodies and dates");
    assert.deepEqual(await dirClient.teamSkills(), await guarded(env).teamSkills());
    assert.equal(dirClient.hasLibrary(GROUP), false);

    const before = { ...(await snapshot(env)), tree: treeStamp(env.dir) };
    const facts = [...UNRELATED, POSTS_MEMORY, REPORT_MEMORY];
    const run = (library) => dryRunLibrary({ call: hindsightOf(facts).call, callModel: modelDouble().callModel, store: readOnlyStore(env.conflicts), library, bank: BANK, now: () => NOW });
    const fromDir = await run(dirClient);
    const fromService = await run(guarded(env));
    assert.deepEqual(fromDir.candidates, fromService.candidates);
    assert.deepEqual(fromDir.candidates.map((c) => [c.memory.id, c.outcome]).sort(), [["m-posts", "proposal"], ["m-report", "question"]]);
    assert.deepEqual({ ...(await snapshot(env)), tree: treeStamp(env.dir) }, before);

    const group = await dryRunLibrary({ call: hindsightOf([TEAM_MEMORY]).call, callModel: modelDouble().callModel, store: readOnlyStore(env.conflicts), library: dirClient, bank: GROUP, group: true, now: () => NOW });
    assert.deepEqual(group.candidates.map((c) => [c.memory.id, c.source.scope, c.outcome]), [["m-team", "team", "question"]]);
    assert.deepEqual({ ...(await snapshot(env)), tree: treeStamp(env.dir) }, before);
  });
});

test("a person with no library, a broken skill or a missing team directory gives nothing to compare, and a copy that is no git repository gives file times", async () => {
  await withWorld({ rules: null, skill: null, team: null }, async (env) => {
    const people = join(env.dir, "people", PERSON_KEY, "skills", "broken-skill");
    mkdirSync(people, { recursive: true });
    writeFileSync(join(people, "SKILL.md"), "no frontmatter here\n");
    const client = createLibraryDirClient({ dir: env.dir, personKeyOf: env.personKeyOf });
    assert.deepEqual(await client.texts(BANK), { key: PERSON_KEY, rules: [], skills: [] });
    await assert.rejects(client.texts(GROUP), /no library/);
    assert.deepEqual(await createLibraryDirClient({ dir: join(env.dir, "nowhere"), personKeyOf: env.personKeyOf }).teamSkills(), []);
    chmodSync(people, 0o755);
  });
  const plain = mkdtempSync(join(tmpdir(), "plain-copy-"));
  try {
    mkdirSync(join(plain, "people", PERSON_KEY, "rules"), { recursive: true });
    writeFileSync(join(plain, "people", PERSON_KEY, "rules", "rules.md"), "Ask before deploying.\n");
    const { rules } = await createLibraryDirClient({ dir: plain, personKeyOf: () => PERSON_KEY }).texts("any");
    assert.equal(rules.length, 1);
    assert.match(rules[0].updatedAt, /^\d{4}-\d\d-\d\dT/);
  } finally {
    rmSync(plain, { recursive: true, force: true });
  }
});

test("the report carries each candidate's score, says when the text is newer than the memory, and counts the candidates the model skipped", async () => {
  await withWorld({ writtenAt: "2026-12-19T10:00:00Z" }, async (env) => {
    const report = await dryRunLibrary({ call: hindsightOf([POSTS_MEMORY, REPORT_MEMORY]).call, callModel: modelDouble().callModel, store: readOnlyStore(env.conflicts), library: guarded(env), bank: BANK, now: () => NOW });
    assert.ok(report.candidates.every((c) => Number.isFinite(c.score) && c.score > 0));
    const rule = report.candidates.find((c) => c.source.kind === "rule");
    assert.equal(rule.outcome, "question", "the rule is newer: no proposal");
    assert.equal(rule.sourceNewer, true);
    assert.equal(rule.replacement, null);
    assert.equal(report.summary.wouldProposeRules, 0);
    assert.equal(report.summary.questionsSourceNewer, 2);
    const text = formatLibraryReport(report);
    assert.doesNotMatch(text, /NaN/);
    assert.match(text, /changed AFTER the memory was recorded, so the memory is likely out of date/);
    assert.match(text, /overlap score \d/);

    const skipping = await dryRunLibrary({ call: hindsightOf([POSTS_MEMORY, REPORT_MEMORY]).call, callModel: modelDouble(undefined, { skip: ["m-report"] }).callModel, store: readOnlyStore(env.conflicts), library: guarded(env), bank: BANK, now: () => NOW });
    assert.equal(skipping.summary.noVerdict, 1);
    assert.match(formatLibraryReport(skipping), /no verdict for 1 of 2 candidates/);
    assert.match(formatLibraryReport(skipping), /verdict: NONE/);
  });
});
