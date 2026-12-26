// What one caller, one repository or one failure may cost everybody else.
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { chmodSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { APOLLO, BOREAS, startRig } from "./reader.fixture.mjs";

const rigs = [];
async function rig(options) {
  const made = await startRig(options);
  rigs.push(made);
  return made;
}
after(() => Promise.all(rigs.map((each) => each.close())));

const ada = { project: APOLLO, repository: "l1", identity: "ada" };
const bo = { project: BOREAS, repository: "l2", identity: "bo" };
const copies = (r) => readdirSync(join(r.root, "repos")).length;
const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const heavy = () => randomBytes(200_000);

async function until(condition, what) {
  for (let i = 0; i < 400; i += 1) {
    if (condition()) return;
    await pause(25);
  }
  assert.fail(`timed out waiting for ${what}`);
}

/** How many tokens were asked for, and for which link; `before` can hold one back. */
function countTokens(r, before = async () => {}) {
  const asked = [];
  const tokenFor = r.access.tokenFor;
  r.access.tokenFor = async (who) => {
    asked.push(who.repository);
    await before(who);
    return tokenFor(who);
  };
  return asked;
}

test("reads are bounded in all and for each project, so one in a loop does not take the others' turn", async () => {
  const r = await rig({ reads: { running: 3, perKey: 2, waiting: 8, waitingPerKey: 2 } });
  const repo = r.server.repo("acme/app");
  r.link(APOLLO, "l1", 11, "acme/app");
  r.link(BOREAS, "l2", 11, "acme/app");
  await repo.commit({ "a.txt": "needle\n" });
  await r.reader.refresh(ada);
  await r.reader.refresh(bo);

  let running = 0;
  let most = 0;
  let release;
  const held = new Promise((resolve) => {
    release = resolve;
  });
  const read = r.git.read;
  r.git.read = async (gitDir, args, options) => {
    if (args[0] !== "grep") return read(gitDir, args, options);
    running += 1;
    most = Math.max(most, running);
    await held;
    try {
      return await read(gitDir, args, options);
    } finally {
      running -= 1;
    }
  };
  const mine = Array.from({ length: 6 }, () => r.reader.search({ ...ada, query: "needle" }).then((answer) => answer.matches.length, (error) => error.code));
  await until(() => running === 2, "two searches of one project");
  await pause(200);
  assert.equal(running, 2, "no third one of that project");
  const other = r.reader.search({ ...bo, query: "needle" });
  await until(() => running === 3, "the other project's search");
  release();
  assert.deepEqual((await Promise.all(mine)).sort(), [1, 1, 1, 1, "busy", "busy"]);
  assert.equal((await other).matches.length, 1);
  assert.equal(most, 3);
});

test("an expression that unfolds into too much is refused before git sees it", async () => {
  const r = await rig();
  const repo = r.server.repo("acme/app");
  r.link(APOLLO, "l1", 11, "acme/app");
  await repo.commit({ "a.txt": "id 0a1b2c3d-4e5f-6071-8293-a4b5c6d7e8f9 end\n" });
  await r.reader.refresh(ada);
  for (const query of ["(a{255}){255}", "((ab){100}){100}", "x{5000}", "([a-z]{50}|b){60}"]) {
    await assert.rejects(r.reader.search({ ...ada, query, regex: true }), { code: "invalid", message: /repeats too much/ }, query);
  }
  for (const query of ["[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}", "id .{0,200} end", "[[:alnum:]]{2,}\\{?"]) {
    assert.equal((await r.reader.search({ ...ada, query, regex: true })).matches.length, 1, query);
  }
});

test("a repository found too large is refused for a while without being downloaded again", async () => {
  const r = await rig({ limits: { repositoryBytes: 100_000, tooLargeMs: 3000 } });
  const repo = r.server.repo("acme/huge");
  r.link(APOLLO, "l1", 11, "acme/huge");
  await repo.commit({ "a.bin": heavy() });
  await assert.rejects(r.reader.refresh(ada), { code: "too_large" });
  const asked = r.server.requests.length;
  await assert.rejects(r.reader.refresh(ada), { code: "too_large" });
  await assert.rejects(r.reader.read({ ...ada, path: "a.bin" }), { code: "too_large" });
  assert.equal(r.server.requests.length, asked);
  await pause(3100);
  await assert.rejects(r.reader.refresh(ada), { code: "too_large" });
  assert.ok(r.server.requests.length > asked, "tried again after a while");
});

test("refreshes asked together are one fetch, and one asked after it started is another", async () => {
  const r = await rig();
  const repo = r.server.repo("acme/app");
  r.link(APOLLO, "l1", 11, "acme/app");
  const first = await repo.commit({ "a.txt": "one\n" });
  let gate = null;
  const asked = countTokens(r, () => gate);
  const together = await Promise.all([r.reader.refresh(ada), r.reader.refresh(ada), r.reader.refresh(ada)]);
  assert.deepEqual(together.map((each) => each.commit), [first, first, first]);
  assert.equal(asked.length, 1);

  let release;
  gate = new Promise((resolve) => {
    release = resolve;
  });
  const running = r.reader.refresh(ada);
  await until(() => asked.length === 2, "the second fetch to start");
  const second = await repo.commit({ "a.txt": "two\n" });
  const later = r.reader.refresh(ada);
  await pause(100);
  release();
  assert.equal((await later).commit, second);
  await running;
  assert.equal(asked.length, 3);
});

test("a token is minted when the fetch has its turn, and no more than so many wait", async () => {
  const r = await rig({ limits: { fetches: 1, waiting: 1 } });
  for (const [index, name] of ["one", "two", "three"].entries()) {
    const repo = r.server.repo(`acme/${name}`);
    r.link(APOLLO, `l${index}`, 40 + index, `acme/${name}`);
    await repo.commit({ "a.bin": heavy() });
  }
  const asked = countTokens(r);
  r.server.hold(true);
  const first = r.reader.refresh({ ...ada, repository: "l0" }).catch((error) => error.code);
  await until(() => r.server.held > 0, "the first fetch");
  const second = r.reader.refresh({ ...ada, repository: "l1" });
  await pause(200);
  assert.deepEqual(asked, ["l0"], "the one that waits has no token yet");
  await assert.rejects(r.reader.refresh({ ...ada, repository: "l2" }), { code: "busy" });
  r.server.hold(false);
  r.server.release();
  assert.equal(await first, "unavailable");
  assert.match((await second).commit, /^[0-9a-f]{40}$/);
  assert.deepEqual(asked, ["l0", "l1"]);
  // The place it was refused is free again.
  assert.match((await r.reader.refresh({ ...ada, repository: "l2" })).commit, /^[0-9a-f]{40}$/);
});

test("a history that came too slowly is asked for again, not written off", async () => {
  const r = await rig({ limits: { fetchMs: 2000, slowMs: 1 } });
  const repo = r.server.repo("acme/app");
  r.link(APOLLO, "l1", 11, "acme/app");
  const old = await repo.commit({ "a.txt": randomBytes(150_000).toString("base64") }, "old");
  const head = await repo.commit({ "a.txt": "now\n" }, "new");

  r.server.hold(true);
  assert.equal((await r.reader.refresh(ada)).commit, head);
  const partial = await r.reader.log(ada);
  assert.deepEqual(partial.commits.map((c) => c.commit), [head]);
  assert.match(partial.leftOut.join(), /not copied yet/);
  await assert.rejects(r.reader.blame({ ...ada, path: "a.txt" }), { code: "unavailable" });

  r.server.hold(false);
  r.server.release();
  await r.reader.refresh(ada);
  assert.deepEqual((await r.reader.log(ada)).commits.map((c) => c.commit), [head, old]);
});

test("a git that was killed is an error, never an empty answer", async () => {
  const dir = mkdtempSync(join(tmpdir(), "killed-git-"));
  const script = join(dir, "git");
  writeFileSync(script, '#!/bin/sh\nif [ -f "$0.on" ]; then case " $* " in *" grep "*|*" log "*|*" cat-file blob "*|*" ls-tree "*|*" blame "*) kill -9 $$ ;; esac; fi\nexec git "$@"\n');
  chmodSync(script, 0o755);
  try {
    const r = await rig({ programs: { git: script } });
    const repo = r.server.repo("acme/app");
    r.link(APOLLO, "l1", 11, "acme/app");
    await repo.commit({ "d/a.txt": "needle\n" });
    await r.reader.refresh(ada);
    writeFileSync(`${script}.on`, "");
    for (const [what, call] of Object.entries({
      search: () => r.reader.search({ ...ada, query: "needle" }),
      log: () => r.reader.log(ada),
      read: () => r.reader.read({ ...ada, path: "d/a.txt" }),
      tree: () => r.reader.tree(ada),
      blame: () => r.reader.blame({ ...ada, path: "d/a.txt" }),
      refresh: () => r.reader.refresh(ada),
    })) {
      await assert.rejects(call(), { code: "unavailable" }, what);
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("space is freed after a failed refresh and when the service starts, not only after a good one", async () => {
  const r = await rig({ limits: { idleMs: 200 } });
  const repo = r.server.repo("acme/app");
  r.link(APOLLO, "l1", 11, "acme/app");
  r.link(APOLLO, "l3", 12, "acme/app", { branch: "gone" });
  await repo.commit({ "a.txt": "x\n" });
  await r.reader.refresh(ada);
  await pause(250);
  await assert.rejects(r.reader.refresh({ ...ada, repository: "l3" }), { code: "not_found" });
  assert.equal(copies(r), 0);

  await r.reader.refresh(ada);
  await pause(20);
  await r.restart({ idleMs: 10 }).copies.started;
  assert.equal(copies(r), 0);
});

test("a read made while the copy is fetched again finds it whole", async () => {
  const r = await rig();
  const repo = r.server.repo("acme/app");
  r.link(APOLLO, "l1", 11, "acme/app");
  await repo.commit({ "a.txt": "needle\n" });
  await r.reader.refresh(ada);
  let fetching = true;
  const reads = async () => {
    while (fetching) assert.ok(await r.reader.read({ ...ada, path: "a.txt" }));
  };
  const reading = Promise.all([reads(), reads(), reads(), reads()]);
  for (let i = 0; i < 30; i += 1) await r.reader.refresh(ada);
  fetching = false;
  await reading;
});
