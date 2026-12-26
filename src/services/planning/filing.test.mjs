// What a person would notice of a filing: one yes files the whole plan as they saw it, on their tracker; a crash, a slow tracker,
// two yeses at once or access lost half way never make a card twice; and what was made can be taken back.
import assert from "node:assert/strict";
import test from "node:test";
import { TransportError } from "./transport.mjs";
import { ADA, CHAT, HOUR, world } from "./planning.fixture.mjs";

const OVERLAP = { id: "APP-7", title: "List the returns at the till", url: "https://linear.app/acme/issue/APP-7" };
const card = (n, more = {}) => ({ id: `c${n}`, title: `Step ${n} of the returns`, body: `What step ${n} needs, and when it is done.`, kind: "feature", milestone: `m${Math.ceil(n / 10)}`, estimate: 3, ...(n > 1 ? { after: [`c${n - 1}`] } : {}), ...more });
/** Thirty cards in a chain, three milestones, a new project; one card writes into an existing one, one is linked to it. */
const THIRTY = {
  project: { title: "Returns", new: true },
  milestones: [1, 2, 3].map((n) => ({ id: `m${n}`, title: `Phase ${n}` })),
  cards: Array.from({ length: 30 }, (_, index) => card(index + 1, index === 11 ? { overlaps: { ...OVERLAP, choice: "update" } } : index === 20 ? { overlaps: { ...OVERLAP, choice: "link" } } : {})),
};
const CREATED = THIRTY.cards.filter((each) => each.id !== "c12").map((each) => each.id);

async function proposed(it, input = THIRTY) {
  const { id } = await it.plans.start(ADA, { title: "Returns" }, CHAT);
  await it.plans.propose(ADA, input, CHAT);
  return id;
}
const approve = async (it, id) => it.plans.approve(ADA, id, { version: (await it.plans.one(ADA, id)).proposal.version });
const issueById = (it, key) => it.tracker.issues.find((each) => each.id === key);

/** What the tracker must hold once the thirty are filed, however the filing went. */
async function assertThirty(it, id) {
  const plan = await it.plans.one(ADA, id);
  assert.equal(plan.stage, "filed", JSON.stringify(plan.proposal.filing?.failed));
  const made = it.made;
  assert.deepEqual([...made.keys()].sort(), CREATED.map((each) => `${id}/${each}`).sort());
  const open = it.tracker.issues.filter((each) => each.description.includes(id) && each.statusType !== "canceled");
  assert.equal(open.length, CREATED.length, "no card twice");
  assert.equal(it.tracker.projects.length, 2, "one new project");
  assert.deepEqual(it.tracker.milestones.map((each) => each.name), ["Phase 1", "Phase 2", "Phase 3"]);
  const existing = it.tracker.issues.find((each) => each.identifier === "APP-7");
  assert.equal(existing.comments.length, 1, "one comment on the card written into");
  assert.equal(existing.description, "Somebody's words.");
  assert.equal(existing.estimate, 3);
  for (const each of CREATED) {
    const issue = made.get(`${id}/${each}`);
    const n = Number(each.slice(1));
    assert.equal(issue.title, `Step ${n} of the returns`);
    assert.equal(issue.estimate, 3);
    assert.equal(issue.projectMilestone.id, it.tracker.milestones[Math.ceil(n / 10) - 1].id);
    if (n > 1) {
      const blocker = n === 13 ? existing : made.get(`${id}/c${n - 1}`);
      assert.deepEqual(issue.relations.filter((relation) => relation.relationType === "blockedBy").map((relation) => relation.issue.id), [blocker.id], each);
    }
  }
  assert.deepEqual(made.get(`${id}/c21`).relations.filter((relation) => relation.relationType === "related"), [{ relationType: "related", issue: { id: existing.id } }]);
  assert.deepEqual(plan.proposal.filing.diff, [], "read back as the plan");
  assert.equal(it.tracker.pages.size, 1, "what was decided is kept in the project's pages");
}

test("thirty cards with dependencies are filed after one yes, read back, and match", async (t) => {
  const it = world(t);
  const id = await proposed(it);
  const before = (await it.plans.one(ADA, id)).proposal;
  assert.deepEqual([before.target.tracker, before.target.newProject, before.target.cannot], ["linear", true, []]);
  await approve(it, id);
  await it.settle();
  await assertThirty(it, id);
});

/** Each kind of write and the read back, with the process dying right after the tracker did it. */
const STEPS = [
  ["the project", (tool) => tool === "CreateProject"],
  ["a milestone", (tool, args) => tool === "CreateProjectMilestone" && args.name === "Phase 2"],
  ["a card", (tool, args) => tool === "CreateIssue" && args.title.startsWith("Step 17 ")],
  ["the comment on an existing card", (tool) => tool === "PostComment"],
  ["the fields of an existing card", (tool, args) => tool === "UpdateIssue" && args.estimate !== undefined],
  ["a dependency", (tool, args) => tool === "UpdateIssue" && args.issueRelations?.[0]?.isBlockedBy !== undefined],
  ["a link", (tool, args) => tool === "UpdateIssue" && args.issueRelations?.[0]?.isRelatedTo !== undefined],
  ["the read back", (tool, args) => tool === "ListIssues" && args.view.type === "Project" && args.filter && args.orderBy === "createdAt"],
];

for (const [name, at] of STEPS) {
  test(`a process that dies right after ${name} leaves no double, and another finishes it`, async (t) => {
    const it = world(t);
    const id = await proposed(it);
    await approve(it, id);
    let seen = 0;
    let died;
    const dead = new Promise((resolve) => (died = resolve));
    // The read back is the second list of the run.
    it.tracker.breaks = (tool, args) => (at(tool, args) && ++seen === (name === "the read back" ? 2 : 1) ? { hang: died } : undefined);
    await it.plans.tick();
    await dead;
    it.restart();
    it.tracker.breaks = null;
    await it.settle();
    assert.equal((await it.store.get(id)).stage, "filing", "held by the one that died until its hold lapses");
    it.clock.at += HOUR;
    await it.settle();
    await assertThirty(it, id);
  });
}

test("two yeses at once, from two processes, file each card once", async (t) => {
  const it = world(t);
  const id = await proposed(it);
  const version = (await it.plans.one(ADA, id)).proposal.version;
  const first = it.plans;
  it.restart();
  const second = it.plans;
  await Promise.all([first.approve(ADA, id, { version }), second.approve(ADA, id, { version })]);
  await Promise.all([first.tick(), second.tick()]);
  await Promise.all([first.idle(), second.idle()]);
  await assertThirty(it, id);
});

test("a tracker that answers after the time is up makes no second card", async (t) => {
  const it = world(t);
  const id = await proposed(it);
  await approve(it, id);
  let lost = false;
  it.tracker.breaks = (tool, args) => (tool === "CreateIssue" && args.title.startsWith("Step 5 ") && !lost ? ((lost = true), { after: new TransportError("late", { state: "timeout" }) }) : undefined);
  await it.settle();
  assert.equal((await it.store.get(id)).stage, "filing");
  await it.settle();
  assert.equal((await it.store.get(id)).stage, "filing", "asked again only after a while");
  it.clock.at += HOUR;
  await it.settle();
  await assertThirty(it, id);
});

test("a card that lands after it was made again is closed at the read back", async (t) => {
  const it = world(t);
  const id = await proposed(it);
  await approve(it, id);
  let late = null;
  let lists = 0;
  it.tracker.breaks = (tool, args) => {
    if (tool === "CreateIssue" && args.title.startsWith("Step 5 ") && !late) {
      late = args;
      return { before: new TransportError("late", { state: "timeout" }) };
    }
    // The first copy lands while the retried run reads back.
    if (late && tool === "ListIssues" && args.orderBy === "createdAt" && ++lists === 2) {
      it.linear.issue({ title: late.title, description: late.description, project: late.project });
    }
    return undefined;
  };
  await it.settle();
  it.clock.at += HOUR;
  await it.settle();
  const plan = await it.plans.one(ADA, id);
  assert.equal(plan.stage, "filed");
  assert.deepEqual(plan.proposal.filing.diff.map(({ card: of, what }) => [of, what]), [["c5", "duplicate"]]);
  assert.equal([...it.tracker.issues].filter((each) => each.title === late.title && each.statusType !== "canceled").length, 1);
});

test("a person who loses access half way stops where they are, and goes on from there once it is back", async (t) => {
  const it = world(t);
  const id = await proposed(it);
  await approve(it, id);
  let cards = 0;
  it.tracker.breaks = (tool) => {
    if (tool === "CreateIssue" && ++cards === 10) it.tracker.access = "needs_sign_in";
    return undefined;
  };
  await it.settle();
  let plan = await it.plans.one(ADA, id);
  assert.deepEqual(plan.waitsFor, { kind: "stopped", reason: "filing" });
  assert.deepEqual([plan.proposal.filing.failed.code, plan.proposal.filing.failed.card, plan.proposal.filing.failed.step], ["sign_in", "c11", "card"]);
  assert.equal(it.made.size, 10);
  assert.equal(it.notices.length, 1);
  it.tracker.breaks = null;
  it.tracker.access = "ok";
  await it.plans.retry(ADA, id);
  await it.settle();
  await assertThirty(it, id);

  const gone = world(t);
  const other = await proposed(gone);
  await approve(gone, other);
  let made = 0;
  gone.tracker.breaks = (tool) => {
    if (tool === "CreateIssue" && ++made === 3) gone.projects.set(ADA.userId, []);
    return undefined;
  };
  await gone.settle();
  assert.deepEqual((await gone.store.get(other)).waitsFor, { kind: "stopped", reason: "access" });
  assert.equal(gone.made.size, 3, "nothing more is written in a project that is not theirs");
});

test("taking a filing back cancels what nobody touched and lists the rest", async (t) => {
  const it = world(t);
  const id = await proposed(it, { ...THIRTY, cards: THIRTY.cards.slice(0, 5) });
  await approve(it, id);
  await it.settle();
  const touched = it.made.get(`${id}/c2`);
  it.clock.at += HOUR;
  Object.assign(issueById(it, touched.id), { statusType: "started", updatedAt: new Date(it.clock.at).toISOString() });
  await it.plans.undo(ADA, id);
  await it.settle();
  const { proposal, stage } = await it.plans.one(ADA, id);
  assert.equal(stage, "filed");
  assert.equal(proposal.filing.undo.closed.length, 4);
  assert.deepEqual(proposal.filing.undo.kept, [{ key: touched.identifier, why: "changed" }, { key: "Phase 1", why: "milestone" }, { key: "Returns", why: "project" }]);
  assert.deepEqual([...it.made.keys()], [`${id}/c2`], "only the card somebody started stays open");
  await assert.rejects(it.plans.undo(ADA, id), { status: 409 });

  const clean = world(t);
  const whole = await proposed(clean, { ...THIRTY, cards: THIRTY.cards.slice(0, 5) });
  await approve(clean, whole);
  await clean.settle();
  await clean.plans.undo(ADA, whole);
  await clean.settle();
  assert.deepEqual([clean.made.size, clean.tracker.milestones.length, clean.tracker.projects.length], [0, 0, 1]);

  const late = world(t);
  const old = await proposed(late);
  await approve(late, old);
  await late.settle();
  late.clock.at += 25 * HOUR;
  await assert.rejects(late.plans.undo(ADA, old), { status: 409 });
});

test("a filing stopped half way can be taken back, and a card somebody rewrote stays", async (t) => {
  const it = world(t);
  const id = await proposed(it, { ...THIRTY, cards: THIRTY.cards.slice(0, 5) });
  await approve(it, id);
  let cards = 0;
  it.tracker.breaks = (tool) => (tool === "CreateIssue" && ++cards === 4 ? { before: Object.assign(new Error("Not now."), { tool: true }) } : undefined);
  await it.settle();
  const rewritten = it.made.get(`${id}/c1`);
  issueById(it, rewritten.id).description = `Somebody's own words. ${rewritten.description.split("---")[1]}`;
  await it.plans.undo(ADA, id);
  await it.settle();
  const plan = await it.plans.one(ADA, id);
  assert.equal(plan.stage, "dropped");
  assert.equal(plan.proposal.filing.undo.closed.length, 2);
  assert.deepEqual(plan.proposal.filing.undo.kept[0], { key: rewritten.identifier, why: "changed" });
  assert.deepEqual([...it.made.keys()], [`${id}/c1`]);
});

test("with no tracker linked the plan becomes a page of the project, which can be taken back", async (t) => {
  const it = world(t);
  it.tracker.links = false;
  const id = await proposed(it, { ...THIRTY, cards: THIRTY.cards.slice(0, 3) });
  assert.equal((await it.plans.one(ADA, id)).proposal.target.tracker, "pages");
  await approve(it, id);
  await it.settle();
  const plan = await it.plans.one(ADA, id);
  assert.equal(plan.stage, "filed");
  const [[path, page]] = it.tracker.pages;
  assert.equal(plan.proposal.filing.page, path);
  assert.match(page.text, /## Cards[\s\S]*Step 1 of the returns[\s\S]*Step 3 of the returns/);
  await it.plans.undo(ADA, id);
  await it.settle();
  assert.equal(it.tracker.pages.size, 0);
});

test("a tracker's limit on open issues is said before the yes, and checked again when it is given", async (t) => {
  const it = world(t);
  it.tracker.subscription = "free";
  for (let n = 0; n < 240; n += 1) it.linear.issue({ title: `Old ${n}`, project: null });
  const id = await proposed(it);
  const { target, version } = (await it.plans.one(ADA, id)).proposal;
  assert.deepEqual([target.blocked.code, target.blocked.max, target.blocked.used, target.blocked.need], ["full", 250, 243, 29]);
  await assert.rejects(it.plans.approve(ADA, id, { version }), { code: "blocked" });
  for (const each of it.tracker.issues.slice(3, 203)) each.archived = true;
  await assert.rejects(it.plans.approve(ADA, id, { version }), { code: "changed" }, "what they are shown changed, so they are shown it");
  await approve(it, id);
  await it.settle();
  assert.equal((await it.store.get(id)).stage, "filed");
});

test("what a tracker cannot hold is said on the tree before the yes", async (t) => {
  const it = world(t);
  it.tracker.estimateScale = "notUsed";
  const id = await proposed(it, { ...THIRTY, cards: THIRTY.cards.slice(0, 2) });
  assert.deepEqual((await it.plans.one(ADA, id)).proposal.target.cannot, ["estimates"]);
  await approve(it, id);
  await it.settle();
  const made = it.made.get(`${id}/c1`);
  assert.equal(made.estimate, null);
  assert.match(made.description, /Estimate: 3 points/);
});
