// LOR-940: the repository half of the personal rule (`personal.mjs`): what a person's own change may do to `dispatch.repos`, and what a change from Settings may not do to somebody else's entry.
import test from "node:test";
import assert from "node:assert/strict";
import { foreignProblems, personalVerdict, withoutPersonal } from "./personal.mjs";

const catalog = { match: () => null };
const ANN = "ann@example.com";
const BEN = "ben@example.com";
const config = (...repos) => ({ dispatch: { harnesses: ["omp"], repos } });
const verdict = (before, after, who = ANN) => personalVerdict(before, after, who, catalog);
const widgets = (extra = {}) => ({ url: "https://github.com/acme/widgets", ...extra });

test("adding an entry that is theirs, or joining a personal entry, is allowed and needs repositories.add; leaving needs nothing", () => {
  const added = verdict(config(), config(widgets({ owners: [ANN] })));
  assert.deepEqual(added.problems, []);
  assert.deepEqual([...added.capabilities], ["repositories.add"]);
  // The first repository of an installation that had no list at all.
  assert.deepEqual(verdict({}, { dispatch: { repos: [widgets({ owners: [ANN] })] } }).problems, []);

  const joined = verdict(config(widgets({ owners: [BEN] })), config(widgets({ owners: [BEN, ANN] })));
  assert.deepEqual(joined.problems, [], "a personal entry of someone else may be joined: it is how a second person adds the same repository");
  assert.deepEqual([...joined.capabilities], ["repositories.add"]);

  const left = verdict(config(widgets({ owners: [BEN, ANN] })), config(widgets({ owners: [BEN] })));
  assert.deepEqual(left.problems, []);
  assert.equal(left.capabilities.size, 0);
  const gone = verdict(config(widgets({ owners: [ANN] })), config());
  assert.deepEqual(gone.problems, [], "the entry goes with its last owner");
});

test("joining an entry that has roles, or none (a shared entry), is refused: a person cannot widen their access past the roles it is given to", () => {
  for (const shared of [widgets({ roles: ["member"] }), widgets()]) {
    const refused = verdict(config(shared), config({ ...shared, owners: [ANN] }));
    assert.equal(refused.problems.length > 0, true, JSON.stringify(shared));
    assert.match(refused.problems[0].message, /shared by an administrator/);
  }
  const removed = verdict(config(widgets()), config());
  assert.equal(removed.problems.length, 1, "a shared entry is not removed from here");
});

test("setting roles on a personal entry, or owners and roles on a new one, is refused", () => {
  assert.equal(verdict(config(widgets({ owners: [ANN] })), config(widgets({ owners: [ANN], roles: ["member"] }))).problems.length, 1);
  assert.equal(verdict(config(widgets({ owners: [ANN] })), config(widgets({ roles: ["member"] }))).problems.length, 1, "owners dropped and roles set: the entry would become shared");
  assert.equal(verdict(config(), config(widgets({ owners: [ANN], roles: ["member"] }))).problems.length, 1);
  assert.equal(verdict(config(), config(widgets())).problems.length, 1, "a new entry that is nobody's is the administrator's to make");
  assert.equal(verdict(config(), config(widgets({ owners: [ANN], url: "https://github.com/acme/widgets", extra: 1 }))).problems.length, 1, "an entry carries its address and its owners, nothing else");
});

test("touching another person's entry is refused: its address, its other owners, its removal", () => {
  const theirs = widgets({ owners: [BEN] });
  assert.equal(verdict(config(theirs), config()).problems.length, 1, "removing it");
  assert.equal(verdict(config(theirs), config(widgets({ owners: [] }))).problems.length, 1, "emptying it");
  assert.equal(verdict(config(widgets({ owners: [BEN, "cy@example.com"] })), config(widgets({ owners: [BEN] }))).problems.length, 1, "taking another owner out");
  assert.equal(verdict(config(theirs), config(widgets({ owners: [ANN] }))).problems.length, 1, "replacing the owner");
  assert.equal(verdict(config(theirs), config({ url: "https://github.com/acme/other", owners: [BEN] })).problems.length > 0, true, "pointing it elsewhere");
  assert.equal(verdict(config(), config(widgets({ owners: [BEN] }))).problems.length, 1, "adding an entry for someone else");
});

test("what a person's own change does to anything else is still refused", () => {
  const before = config(widgets({ owners: [ANN] }));
  const after = { dispatch: { ...before.dispatch, branchPrefix: "x" } };
  assert.equal(verdict(before, after).problems.length, 1);
  assert.equal(verdict(config(), { dispatch: { harnesses: ["omp"], repos: [] }, features: { x: true } }).problems.length, 1);
});

test("a change from Settings leaves another person's entry as it was and cannot make one for someone else; an owner's own is theirs", () => {
  const theirs = widgets({ owners: [BEN] });
  assert.equal(foreignProblems(config(theirs), config(), ANN).length, 1);
  assert.equal(foreignProblems(config(theirs), config(widgets({ owners: [BEN, ANN] })), ANN).length, 1, "even joining goes through the person's own page");
  assert.equal(foreignProblems(config(), config(widgets({ owners: [BEN] })), ANN).length, 1);
  assert.equal(foreignProblems(config(theirs), config(theirs, { url: "https://github.com/acme/open" }), ANN).length, 0, "other entries move freely");
  assert.equal(foreignProblems(config(), config(widgets({ owners: [ANN] })), ANN).length, 0);
  assert.equal(foreignProblems(config(widgets({ owners: [ANN] })), config(), ANN).length, 0, "an owner removes their own");
});

test("an administrator reads a personal entry by its name and owners, in its place", () => {
  const read = withoutPersonal(config({ url: "https://github.com/acme/open" }, widgets({ owners: [BEN] }))).config;
  assert.deepEqual(read.dispatch.repos, [{ url: "https://github.com/acme/open" }, { name: "widgets", owners: [BEN], personal: true }]);
});
