import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { chatStrings } from "../../render/chat-strings.mjs";
import { createGateBroker } from "../escalation/gate-store.mjs";
import { createCodeService } from "./service.mjs";
import { fakeTracker } from "./tracker.fixture.mjs";
import { TrackerError } from "./tracker.mjs";

const SOURCE = {
  identifier: "APP-1",
  url: "https://linear.app/x/issue/APP-1",
  teamId: "team",
  estimates: true,
  projectId: "proj",
  milestoneId: "mile",
  labels: [{ id: "l-repo", name: "app", group: "repo" }, { id: "l-own", name: "feature", group: "type" }],
  teamLabels: [{ id: "l-bug", name: "Bug", group: "type" }, { id: "l-area", name: "area:web", group: null }],
};

async function setup(t, { findings, open = [], source = SOURCE, label } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "code-findings-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const clock = { at: Date.parse("2026-03-04T10:00:00Z") };
  const now = () => clock.at;
  const tracker = fakeTracker();
  const created = [];
  const down = { create: 0 };
  Object.assign(tracker, {
    readSource: async () => source,
    searchIssues: async () => open,
    createIssue: async (input) => {
      if (down.create > 0) {
        down.create -= 1;
        throw new TrackerError("transient", "no answer");
      }
      created.push(input);
      return { id: input.id, identifier: `APP-${created.length + 1}`, url: `https://linear.app/x/issue/APP-${created.length + 1}` };
    },
  });
  const questions = createGateBroker({ dir: () => join(dir, "gates"), now });
  const project = { id: "app", repos: [{ repo: "acme/app", branch: "main" }], findings, delivery: {}, label };
  const told = [];
  const service = createCodeService({ userIdOf: (email) => (email === "ada@example.com" ? "u-owner" : null), owner: "ada@example.com", stateDir: dir, installations: [{ id: "lin" }], trackers: new Map([["lin", tracker]]), projects: [project], questions, strings: chatStrings("en").code, notify: (notice) => told.push(notice), now });
  service.board.enqueue({ person: "ada@example.com", installation: "lin", project: "app", delivery: "d1", card: { id: "c1", identifier: "APP-1", priority: 1, createdAt: "2026-01-01T00:00:00Z" } });
  const claim = await service.board.assign({ runner: "laptop", capacity: 1 });
  const report = (over = {}) => service.findings.report(claim, { kind: "bug", severity: "high", basis: "ran", title: "Export drops the last row", observed: "o", needed: "n", doneWhen: "d", area: "web", ...over });
  return { service, claim, report, created, down, tracker, questions, clock, told };
}
const applied = async (service, tracker) => {
  await service.tick();
  return tracker.data.applied;
};

test("a filed card keeps the label that makes it the project's, of whatever group", async (t) => {
  const { report, created } = await setup(t, { label: "type/feature" });
  await report();
  assert.deepEqual(created[0].labelIds, ["l-repo", "l-own", "l-area"], "and no second label of its group");
});

test("a high bug is filed on its own with the source card's place, and a retried report files nothing twice", async (t) => {
  const { service, tracker, report, created } = await setup(t);
  assert.match((await report()).say, /Filed as APP-2/);
  assert.match((await report()).say, /Filed as APP-2/);
  assert.equal(created.length, 1);
  const [card] = created;
  assert.deepEqual([card.teamId, card.projectId, card.projectMilestoneId, card.priority, card.estimate, card.labelIds], ["team", "proj", "mile", 2, 3, ["l-repo", "l-bug", "l-area"]]);
  const writes = await applied(service, tracker);
  assert.deepEqual(writes.map((w) => [w.kind, w.card]), [["relate", "c1"], ["comment", "c1"]]);
});

const inGroup = (group, ...names) => names.map((name) => ({ id: `l-${name}`, name, group }));
const loose = (...names) => inGroup(null, ...names);

/** A workspace that keeps the kind in a group, beside loose labels of GitHub's words, and a source card that has all three of its labels. */
const grouped = (group) => {
  const own = [...inGroup("repo", "app"), ...inGroup(group, "fix"), ...loose("area:web-ux")];
  return { ...SOURCE, labels: own, teamLabels: [...loose("Bug", "Improvement", "area:memory"), ...own, ...inGroup(group, "feature", "refactor", "chore", "docs")] };
};

test("the kind is a label of the workspace's group for kinds, and the area the run's or else the source card's", async (t) => {
  for (const group of ["type", "Kind"]) {
    const { report, created } = await setup(t, { source: grouped(group), findings: { feature: "auto", improvement: "auto", debt: "auto", perRun: 10 } });
    await report({ title: "Alpha breaks", area: "" });
    await report({ title: "Beta breaks", area: "nowhere" });
    await report({ title: "Gamma breaks", area: "memory" });
    await report({ title: "Delta breaks", area: "fix" });
    await report({ title: "Epsilon wanted", kind: "feature", area: "" });
    await report({ title: "Zeta slow", kind: "improvement", area: "" });
    await report({ title: "Eta tangled", kind: "debt", area: "" });
    assert.deepEqual(created.map((card) => card.labelIds), [
      ["l-app", "l-fix", "l-area:web-ux"],
      ["l-app", "l-fix", "l-area:web-ux"],
      ["l-app", "l-fix", "l-area:memory"],
      ["l-app", "l-fix", "l-area:web-ux"],
      ["l-app", "l-feature", "l-area:web-ux"],
      ["l-app", "l-refactor", "l-area:web-ux"],
      ["l-app", "l-refactor", "l-area:web-ux"],
    ], group);
  }
});

test("a team with only loose labels gets the one named after the kind, or GitHub's word for it", async (t) => {
  const source = { ...SOURCE, labels: [], teamLabels: loose("bug", "enhancement", "fix", "refactor") };
  const { report, created } = await setup(t, { source, findings: { feature: "auto", improvement: "auto", debt: "auto", perRun: 10 } });
  await report({ title: "Alpha breaks" });
  await report({ title: "Beta wanted", kind: "feature" });
  await report({ title: "Gamma slow", kind: "improvement" });
  await report({ title: "Delta tangled", kind: "debt" });
  assert.deepEqual(created.map((card) => card.labelIds), [["l-bug"], ["l-enhancement"], ["l-enhancement"], []]);
});

test("a feature becomes a question with the drafted card, filed only on yes", async (t) => {
  const { service, report, created, questions } = await setup(t);
  await report({ kind: "feature", title: "Export to CSV" });
  await report({ kind: "feature", title: "Import from CSV" });
  assert.equal(created.length, 0);
  const { gates } = await questions.list({ status: "pending" });
  assert.equal(gates.length, 2);
  const of = (title) => gates.find((gate) => gate.question.includes(title));
  await questions.resolve({ gateId: of("Export").id, resolution: "File the card" });
  await questions.resolve({ gateId: of("Import").id, resolution: "no, leave it" });
  await service.tick();
  await service.tick();
  assert.deepEqual(created.map((c) => c.title), ["Export to CSV"]);
});

test("a near duplicate gets a comment and a relation instead of a card", async (t) => {
  const { service, tracker, report, created } = await setup(t, { open: [{ id: "c9", identifier: "APP-9", title: "Export drops last row", url: "u9" }] });
  assert.match((await report()).say, /APP-9 is already open/);
  assert.equal(created.length, 0);
  const writes = await applied(service, tracker);
  assert.deepEqual(writes.filter((w) => w.card === "c9").map((w) => w.kind), ["comment"]);
  assert.equal(writes.find((w) => w.kind === "relate").other, "c9");
});

test("repo text, another repository and a spent limit are asked, never filed on their own", async (t) => {
  const { report, created, questions } = await setup(t, { findings: { perRun: 1 } });
  await report({ title: "Alpha breaks", basis: "text" });
  await report({ title: "Beta breaks", repo: "other/repo" });
  await report({ title: "Gamma breaks" });
  await report({ title: "Delta breaks" });
  assert.deepEqual(created.map((c) => c.title), ["Gamma breaks"]);
  assert.equal((await questions.list({ status: "pending" })).gates.length, 3);
});

test("a kind the project never files is only recorded, and a tracker that did not answer is tried again", async (t) => {
  const { service, report, created, down, questions, clock } = await setup(t, { findings: { improvement: "never" } });
  assert.match((await report({ kind: "improvement" })).say, /files no card/);
  assert.equal((await questions.list({})).gates.length, 0);
  down.create = 1;
  assert.match((await report({ title: "Login loops" })).say, /will be filed/);
  assert.equal(created.length, 0);
  await service.tick();
  assert.equal(created.length, 0, "not on the very next tick");
  clock.at += 30_000;
  await service.tick();
  assert.equal(created.length, 1);
});

test("a run reports only so many findings, asked or not", async (t) => {
  const { report, questions } = await setup(t);
  for (let index = 0; index < 10; index++) await report({ kind: "feature", title: `Feature number${index}` });
  assert.equal((await report({ kind: "feature", title: "One more" })).ok, false);
  assert.equal((await questions.list({ status: "pending" })).gates.length, 10);
});

test("the drafted card is filed with the person's changes; only a card filed without asking is a ticket, and none is pushed", async (t) => {
  const { service, report, created, questions, told } = await setup(t);
  await report({ kind: "feature", title: "Export to CSV" });
  const [gate] = (await questions.list({ status: "pending" })).gates;
  const { properties } = gate.form.requestedSchema;
  assert.deepEqual([properties.answer.enum, properties.title.default], [["File the card", "Discard"], "Export to CSV"]);
  assert.match(properties.description.default, /\*\*Done when\.\*\* d/);
  const content = { answer: "File the card", title: "Export a table to CSV", description: "My own words." };
  await questions.resolve({ gateId: gate.id, resolution: JSON.stringify(content), answer: { action: "accept", content } });
  await service.tick();
  assert.equal(created[0].title, "Export a table to CSV");
  assert.match(created[0].description, /^My own words\.\n\nFound while working \[APP-1\]/);
  assert.deepEqual(told, []);
  await report({ title: "Long", observed: "o".repeat(3000), needed: "n".repeat(3000), doneWhen: "Done by then." });
  const long = (await questions.list({ status: "pending" })).gates;
  assert.equal(long.length, 0);
  await report({ kind: "feature", title: "Long feature", observed: "o".repeat(3000), needed: "n".repeat(3000), doneWhen: "Done by then." });
  const [drafted] = (await questions.list({ status: "pending" })).gates;
  const { description, title } = drafted.form.requestedSchema.properties;
  assert.ok(description.default.endsWith("Done by then.") && description.default.length <= description.maxLength, "the draft is whole");
  assert.deepEqual([title.minLength, description.minLength], [1, 1]);
  await report({ title: "Crash on export" });
  assert.deepEqual([service.filed.of("ada@example.com").filed.map((card) => card.title), told], [["Crash on export", "Long"], []]);
});
