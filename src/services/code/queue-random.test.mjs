// The queue while the backlog changes (docs/develop/servers/code.md, "The order of the queue", "How many at once" and "Ready cards"): the real service on a
// tracker double, several machines, and long random sequences of cards delegated or left ready, reprioritised, blocked, answered, cancelled and
// given up, ready ones moved and assigned, machines lost, limits and switches changed and trackers failing, with machines that ask one at a time or
// two at once. After every step the card a machine is given is checked against an order
// worked out here, from what the trackers say, apart from the board's; while a tracker fails, and until the board has let it be long enough, only
// that nothing wrong is given. Every run prints its seed; `VERA_QUEUE_SEED=<n>` runs that one alone.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs, { mkdtempSync, rmSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { chatStrings } from "../../render/chat-strings.mjs";
import { HEARTBEAT_MS, REREAD_MS, RUNNER_OFFLINE_MS, SLOW_REREAD_MS, leaseMs } from "./board.mjs";
import { createCodeService } from "./service.mjs";
import { fakeTracker } from "./tracker.fixture.mjs";
import { TrackerError } from "./tracker.mjs";

// Thousands of writes of the board, and what survives a power cut is not under test here (`crash.test.mjs`): waiting for the disk each
// time would take most of the run. A test file runs in a process of its own, so nothing else is touched.
fs.fsyncSync = () => {};
syncBuiltinESMExports();

const SEEDS = process.env.VERA_QUEUE_SEED ? [Number(process.env.VERA_QUEUE_SEED)] : [1, 7, 2026];
const STEPS = 220;
/** More waiting cards than this and no more are added: a tracker with no read of many is read one by one only so far. */
const WAITING = 14;
const PEOPLE = ["ada@example.com", "bo@example.com"];
const PROJECTS = [
  { id: "app", installation: "lin", repos: [], delivery: {}, takeReady: true },
  { id: "web", installation: "lin", repos: [], delivery: {}, chrome: true, atOnce: 1 },
  { id: "big", installation: "gh", repos: [{ repo: "example/big" }], delivery: {}, memoryMb: 6000, takeReady: true, readyLabel: "ready" },
];
/** Where a ready card of each tracker is, and whose project it makes it. */
const READY = { lin: { project: "app", teamKey: "APP" }, gh: { project: "big", teamKey: "example/big" } };
const MACHINES = [
  { runner: "ada/desk", person: PEOPLE[0], name: "desk", memoryMb: 16000, browser: true },
  { runner: "ada/laptop", person: PEOPLE[0], name: "laptop", memoryMb: 8000, browser: false, ceiling: 1 },
  { runner: "ada/tower", person: PEOPLE[0], name: "tower", memoryMb: 32000, browser: true, ceiling: 2 },
  { runner: "bo/box", person: PEOPLE[1], name: "box", memoryMb: 32000, browser: true },
];

/** Numbers from a seed (mulberry32), so that a run can be had again. */
function seeded(seed) {
  let state = seed >>> 0;
  const next = () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  const below = (n) => Math.floor(next() * n);
  return { next, below, of: (list) => list[below(list.length)] };
}

/** The test's own account of the world: what the trackers say of each card, and who works what. */
function world(t, seed) {
  const dir = mkdtempSync(join(tmpdir(), "code-random-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const random = seeded(seed);
  const clock = { at: Date.parse("2026-03-01T00:00:00Z") };
  /**
   * By key `<installation>:<id>`: `{ installation, id, project, person, createdAt, priority, due, position, deps, state, first, pinned, claim,
   * answered }`, and of one left ready rather than delegated `{ key, ready, todo, assigned, marked }`.
   */
  const cards = new Map();
  /** Blockers that are no card of Vera's, by key: true while unfinished. */
  const outside = new Map();
  const machines = MACHINES.map((machine) => ({ ...machine, up: true, seenAt: clock.at, downSince: null }));
  const limits = { atOnce: 2, machines: [] };
  let projects = PROJECTS;
  let made = 0;
  let firsts = 0;
  const unfinished = (key) => (outside.has(key) ? outside.get(key) : !cards.get(key).closed);
  const blockersOf = (card) => card.deps.filter(unfinished);
  const said = (card) => ({
    // A ready one is delegated only once Vera has marked it.
    delegated: !card.cancelled && (!card.ready || card.marked),
    ...(card.ready ? { ready: card.todo, labels: card.todo ? [{ name: "ready" }] : [], assignees: card.assigned ? ["colleague@example.com"] : [] } : {}),
    closed: card.closed,
    ...(card.installation === "lin" ? { priority: card.priority, due: card.due, position: card.position } : {}),
    blockedBy: blockersOf(card).map((key) => ({ id: key.slice(key.indexOf(":") + 1), identifier: key })),
  });
  /** What is wrong with the trackers now: one that does not answer, or one card that cannot be read; for some steps. */
  let trouble = null;
  let troubledAt = -Infinity;
  const readable = (key) => !trouble || (trouble.installation !== key.slice(0, key.indexOf(":")) && trouble.key !== key);
  const answering = (installation) => {
    if (trouble?.installation === installation) throw new TrackerError("transient", "no answer");
  };
  const trackers = new Map(
    ["lin", "gh"].map((installation) => {
      const tracker = fakeTracker();
      tracker.readCard = async (id) => {
        const key = `${installation}:${id}`;
        answering(installation);
        if (!readable(key)) throw new TrackerError("permanent", "not to be seen");
        return { createdAt: cards.get(key).createdAt, canceled: false, ...said(cards.get(key)) };
      };
      // One reads many cards at once, leaving out what it does not show; the other one by one.
      if (installation === "lin") {
        tracker.readCards = async (ids) => {
          answering(installation);
          return new Map(ids.filter((id) => readable(`lin:${id}`)).map((id) => [id, said(cards.get(`lin:${id}`))]));
        };
      }
      // Somebody who may delegate added the ready label.
      tracker.vet = async () => ({ readyBy: "ada", editedBy: [] });
      tracker.readyCards = async () => {
        answering(installation);
        const found = [...cards.values()].filter((card) => card.ready && card.installation === installation && card.todo && !card.closed);
        return {
          cards: found.map((card) => {
            // What blocks an issue of GitHub is not told by its list.
            const { blockedBy, ...facts } = said(card);
            return { ...facts, ...(installation === "lin" ? { blockedBy } : { readyBy: "ada", editedBy: [] }), id: card.id, identifier: card.key, createdAt: card.createdAt, teamKey: READY[installation].teamKey };
          }),
          complete: true,
        };
      };
      tracker.take = async (id) => {
        answering(installation);
        cards.get(`${installation}:${id}`).marked = true;
        return { sessionId: `s-${id}` };
      };
      return [installation, tracker];
    }),
  );
  let service;
  // Every question stays open until the test answers it on the board.
  const questions = { list: async () => ({ gates: Object.values(service.store.state.cards).flatMap((card) => (card.ask ? [{ id: card.ask.gate, status: "pending" }] : [])) }), resolve: async () => {} };
  /** A change of Settings restarts the service on the same state. */
  const start = () => {
    service = createCodeService({ userIdOf: (email) => (email === PEOPLE[0] ? "u-owner" : null), stateDir: dir, owner: PEOPLE[0], installations: [{ id: "lin" }, { id: "gh", tracker: "github", delegators: [{ login: "ada", person: PEOPLE[0] }] }], trackers, projects, limits: structuredClone(limits), questions, strings: chatStrings("en").code, now: () => clock.at });
  };
  start();

  const open = () => [...cards].filter(([, card]) => !card.closed && !card.cancelled);
  const waiting = (card) => card.state === "queued" || card.state === "awaiting-owner";
  const claimed = () => [...cards.values()].filter((card) => card.claim);
  const lost = (runner) => {
    const machine = machines.find((each) => each.runner === runner);
    return clock.at - machine.seenAt >= RUNNER_OFFLINE_MS;
  };
  const projectOf = (card) => projects.find((project) => project.id === card.project);
  /** A ready card nobody delegated is in the queue only once the service has looked, and as long as it is one to take. */
  const offered = (card) => !card.ready || service.store.state.cards[card.key] !== undefined;
  const mostOf = (machine) => Math.min(machine.ceiling ?? 16, limits.machines.find((each) => each.name === machine.name)?.atOnce ?? limits.atOnce);

  /** Whether `machine` may be given the card now, its place in the order aside. */
  const takeable = (machine, card) => {
    const project = projectOf(card);
    const holding = claimed().filter((each) => each.claim.runner === machine.runner);
    return (
      card.state === "queued" &&
      !card.cancelled &&
      !card.closed &&
      card.person === machine.person &&
      (!card.ready || (offered(card) && (card.marked || (card.todo && !card.assigned)))) &&
      (!card.pinned || card.pinned === machine.runner || lost(card.pinned)) &&
      blockersOf(card).length === 0 &&
      claimed().length < limits.atOnce &&
      (!project.atOnce || claimed().filter((each) => each.project === card.project).length < project.atOnce) &&
      holding.length < mostOf(machine) &&
      (!project.chrome || machine.browser) &&
      holding.reduce((sum, each) => sum + (projectOf(each).memoryMb ?? 0), project.memoryMb ?? 0) <= machine.memoryMb
    );
  };

  /** The priority a waiting card is ordered by: its own, or that of the most urgent waiting card it blocks, however far down. */
  const rank = (key) => {
    const seen = new Set([key]);
    let best = 5;
    for (const at of seen) {
      const card = cards.get(at);
      best = Math.min(best, (card.installation === "lin" ? card.priority : card.delegatedPriority) || 5);
      for (const [other, each] of cards) if (waiting(each) && !each.closed && !each.cancelled && offered(each) && blockersOf(each).includes(at)) seen.add(other);
    }
    return best;
  };

  /** Whether card `a` must be taken before card `b`, both takeable. */
  const before = (a, b) => {
    const [x, y] = [cards.get(a), cards.get(b)];
    if ((x.first ?? 0) !== (y.first ?? 0)) return (x.first ?? 0) > (y.first ?? 0);
    if (rank(a) !== rank(b)) return rank(a) < rank(b);
    const [dx, dy] = [x.due ?? "9999", y.due ?? "9999"];
    if (dx !== dy) return dx < dy;
    // A place on the board is among cards of one priority, so it says nothing between a card and one raised to its priority.
    if (x.position !== undefined && y.position !== undefined && x.installation === y.installation && x.priority === y.priority && x.position !== y.position) return x.position < y.position;
    // Board positions of one tracker say nothing of another's, so age decides only between cards that neither board places.
    return x.position === undefined && y.position === undefined && x.createdAt < y.createdAt;
  };

  const add = () => {
    const project = random.of(projects);
    const installation = project.installation;
    const id = `c${(made += 1)}`;
    const key = `${installation}:${id}`;
    const deps = random.next() < 0.25 ? [blockerFor(installation)] : [];
    const card = {
      installation,
      id,
      project: project.id,
      person: random.of([PEOPLE[0], PEOPLE[0], PEOPLE[1]]),
      createdAt: new Date(clock.at + made).toISOString(),
      // What the delegation says of the priority is soon old: the tracker's may differ at once.
      priority: random.below(5),
      delegatedPriority: installation === "lin" ? random.below(5) : 0,
      due: random.next() < 0.3 ? `2026-0${1 + random.below(9)}-01` : null,
      position: installation === "lin" ? random.below(1000) + made / 1000 : undefined,
      deps,
      state: "queued",
      closed: false,
      cancelled: false,
    };
    cards.set(key, card);
    service.board.enqueue({ installation, project: card.project, person: card.person, delivery: `d-${id}`, sessionId: `s-${id}`, card: { id, identifier: key, priority: card.delegatedPriority, createdAt: card.createdAt, due: card.due, position: card.position, blockedBy: said(card).blockedBy } });
  };

  /** A card left ready in the tracker, delegated to nobody: it reaches the queue only by the service's own look. */
  const ready = () => {
    const installation = random.of(["lin", "gh"]);
    const id = `c${(made += 1)}`;
    const key = `${installation}:${id}`;
    cards.set(key, {
      key,
      installation,
      id,
      project: READY[installation].project,
      person: PEOPLE[0],
      createdAt: new Date(clock.at + made).toISOString(),
      priority: installation === "lin" ? random.below(5) : 0,
      delegatedPriority: 0,
      due: installation === "lin" && random.next() < 0.3 ? `2026-0${1 + random.below(9)}-01` : null,
      position: installation === "lin" ? random.below(1000) + made / 1000 : undefined,
      deps: random.next() < 0.25 ? [blockerFor(installation)] : [],
      state: "queued",
      closed: false,
      cancelled: false,
      ready: true,
      todo: true,
      assigned: false,
      marked: false,
    });
  };

  /** A blocker of the tracker's: a card of Vera's there, or an issue Vera was never given. */
  const blockerFor = (installation) => {
    const others = open().flatMap(([key, card]) => (card.installation === installation ? [key] : []));
    if (others.length && random.next() < 0.7) return random.of(others);
    const key = `${installation}:x${(made += 1)}`;
    outside.set(key, true);
    return key;
  };

  /** A run is over, its card merged and closed in the tracker. */
  const finish = (key) => {
    const card = cards.get(key);
    assert.ok(service.board.release({ key, epoch: card.claim.epoch, runner: card.claim.runner }), "the runner still holds its card");
    Object.assign(card, { state: "done", closed: true, claim: null });
  };

  const cancel = (key) => {
    const card = cards.get(key);
    // Taking back what Vera never saw is nothing to take back.
    if (!offered(card)) return;
    card.cancelled = true;
    service.board.cancel(key);
    Object.assign(card, { state: "done", claim: null });
  };

  const answer = (key) => {
    const card = cards.get(key);
    service.board.answered(key, "That one.");
    Object.assign(card, { state: "queued", answered: true });
  };

  const changes = [
    add,
    add,
    ready,
    ready,
    function moveReady() {
      const pick = open().filter(([, card]) => card.ready && !card.marked);
      if (!pick.length) return;
      const [, card] = random.of(pick);
      if (random.next() < 0.5) card.todo = !card.todo;
      else card.assigned = !card.assigned;
    },
    // The run ends without a merge and the card is taken back, still ready: it must never be given again.
    function giveUp() {
      const pick = [...cards].filter(([, card]) => card.claim && card.ready);
      if (!pick.length) return;
      const [key, card] = random.of(pick);
      assert.ok(service.board.release({ key, epoch: card.claim.epoch, runner: card.claim.runner }));
      Object.assign(card, { state: "done", cancelled: true, claim: null });
    },
    function reprioritise() {
      const pick = open().filter(([, card]) => card.installation === "lin");
      if (!pick.length) return;
      const [, card] = random.of(pick);
      if (random.next() < 0.6) card.priority = random.below(5);
      else if (random.next() < 0.5) card.due = random.next() < 0.5 ? null : `2026-0${1 + random.below(9)}-01`;
      else card.position = random.below(1000) + card.position - Math.floor(card.position);
    },
    function block() {
      const pick = open();
      if (!pick.length) return;
      const [key, card] = random.of(pick);
      const by = blockerFor(card.installation);
      if (by !== key && !card.deps.includes(by)) card.deps.push(by);
    },
    function unblock() {
      const pick = open().filter(([, card]) => blockersOf(card).length);
      if (!pick.length) return;
      const [, card] = random.of(pick);
      const by = random.of(blockersOf(card));
      if (outside.has(by)) outside.set(by, false);
      else card.deps = card.deps.filter((each) => each !== by);
    },
    function putFirst() {
      const pick = open();
      if (!pick.length) return;
      const [key, card] = random.of(pick);
      const on = random.next() < 0.7;
      service.board.first(key, on);
      card.first = on ? (firsts += 1) : undefined;
    },
    function ask() {
      const pick = [...cards].filter(([, card]) => card.claim && !card.answered);
      if (!pick.length) return;
      const [key, card] = random.of(pick);
      const claim = { key, epoch: card.claim.epoch, runner: card.claim.runner };
      assert.ok(service.board.asked(claim, `gate-${key}-${claim.epoch}`, "Which one?"));
      assert.ok(service.board.awaitOwner(claim));
      Object.assign(card, { state: "awaiting-owner", pinned: claim.runner, claim: null });
    },
    function answerOne() {
      const pick = [...cards].filter(([, card]) => card.state === "awaiting-owner");
      if (pick.length) answer(random.of(pick)[0]);
    },
    function done() {
      const pick = [...cards].filter(([, card]) => card.claim);
      if (pick.length) finish(random.of(pick)[0]);
    },
    function takeBack() {
      const pick = open();
      if (pick.length) cancel(random.of(pick)[0]);
    },
    function machineLostOrBack() {
      const machine = random.of(machines);
      machine.up = !machine.up;
    },
    function trackerFails() {
      if (trouble || random.next() > 0.3) return;
      const pick = open();
      const one = pick.length && random.next() < 0.5 ? { key: random.of(pick)[0] } : { installation: random.of(["lin", "gh"]) };
      trouble = { ...one, steps: 1 + random.below(3) };
    },
    function changeLimits() {
      limits.atOnce = 1 + random.below(4);
      limits.machines = machines.filter(() => random.next() < 0.3).map((machine) => ({ name: machine.name, atOnce: 1 + random.below(3) }));
      projects = PROJECTS.map((project) => (project.id === "big" && random.next() < 0.4 ? { ...project, atOnce: 1 + random.below(2) } : project.id === "app" && random.next() < 0.2 ? { ...project, takeReady: false } : project));
      start();
    },
  ];

  /** Time passes: who is up reports and heartbeats, and what only a lost one held goes back. */
  const pass = async (ms) => {
    clock.at += ms;
    if (trouble && trouble.steps-- === 0) trouble = null;
    if (trouble) troubledAt = clock.at;
    for (const machine of machines) {
      if (!machine.up) continue;
      for (const card of claimed()) {
        if (card.claim.runner !== machine.runner) continue;
        const alive = service.board.heartbeat({ key: `${card.installation}:${card.id}`, epoch: card.claim.epoch, runner: machine.runner });
        if (!alive) Object.assign(card, { state: "queued", claim: null });
      }
      machine.seenAt = clock.at;
      service.board.report(machine.runner, { person: machine.person, name: machine.name, capacity: machine.ceiling ?? 16, canRun: true, memoryMb: machine.memoryMb, browser: machine.browser });
    }
    for (const card of claimed()) if (clock.at - card.claim.beat >= leaseMs(HEARTBEAT_MS) && !machines.find((each) => each.runner === card.claim.runner).up) Object.assign(card, { state: "queued", claim: null });
    for (const card of claimed()) if (machines.find((each) => each.runner === card.claim.runner).up) card.claim.beat = clock.at;
    await service.tick();
    // A ready card that left the queue before it started comes back as new: what a person said of it there is gone with it.
    for (const card of cards.values()) if (card.ready && !card.marked && !service.store.state.cards[card.key]?.first) delete card.first;
  };

  /** A tracker read one card at a time is looked at less often with nothing else to take, so its blocker may be finished and not yet read. */
  const stale = (key) => cards.get(key).installation === "gh" && service.store.state.cards[key].blockedBy?.length > 0;

  /** What was checked, so that a run that never got to check the order, or never saw a tracker fail, does not pass for one that did. */
  const seen = { ordered: 0, troubled: 0, together: 0, ready: 0 };

  /**
   * Machines ask for work at the same moment; what each is given, or not, is checked against this account of the world. Answers how many
   * cards were taken.
   */
  const ask = async (...asking) => {
    // The board remembers a failure for as long as the slowest tracker's interval.
    const calm = clock.at - troubledAt >= SLOW_REREAD_MS;
    const claims = await Promise.all(asking.map((machine) => service.board.assign({ runner: machine.runner, capacity: machine.ceiling ?? 16, mine: (card) => card.person === machine.person })));
    const unbook = claims.map((claim, at) => {
      if (!claim) return null;
      const machine = asking[at];
      const card = cards.get(claim.key);
      // With the others' cards already counted: no limit is passed, no card is given twice, a blocked one never starts.
      assert.ok(takeable(machine, card), `${machine.runner} was given ${claim.key}, which it may not take (${JSON.stringify(card)})`);
      assert.ok(readable(claim.key), `${claim.key} was given though it cannot be read`);
      const was = { state: card.state, pinned: card.pinned, claim: card.claim };
      const booked = { state: "claimed", pinned: undefined, claim: { runner: machine.runner, epoch: claim.epoch, beat: clock.at } };
      Object.assign(card, booked);
      return (judge) => {
        Object.assign(card, was);
        judge();
        Object.assign(card, booked);
      };
    });
    for (const [at, claim] of claims.entries()) {
      const machine = asking[at];
      const better = () => [...cards].filter(([key, card]) => takeable(machine, card) && !stale(key)).map(([key]) => key);
      if (!claim) {
        if (calm) assert.deepEqual(better(), [], `${machine.runner} was given nothing though it could take these`);
        continue;
      }
      // Its own card put back for the look, the others' kept: what could it have taken instead?
      if (calm) unbook[at](() => assert.deepEqual(better().filter((other) => before(other, claim.key)), [], `${claim.key} was taken before cards that come first`));
      const card = cards.get(claim.key);
      if (card.answered) {
        assert.ok(service.board.heard({ key: claim.key, epoch: claim.epoch, runner: machine.runner }), "the answer goes with the card");
        card.answered = false;
      }
      seen[calm ? "ordered" : "troubled"] += 1;
      if (card.ready) seen.ready += 1;
      if (asking.length > 1) seen.together += 1;
    }
    return claims.filter(Boolean).length;
  };

  /** Every tracker answers again. */
  const mend = () => (trouble = null);

  /** Nothing delegated is lost: each card not finished or taken back is still on the board, waiting or in hand. */
  const nothingLost = () => {
    for (const [key, card] of open()) {
      const held = service.store.state.cards[key];
      // Nothing was delegated of a ready one not started: it may well not be there.
      if (card.ready && !card.marked && !held) continue;
      assert.equal(held?.state, card.state, `${key} is ${held?.state} on the board`);
      assert.equal(held.claim?.runner, card.claim?.runner, `${key} is held by another machine on the board`);
    }
  };

  /** Every switch on again, every ready card back to do and nobody's. */
  const readyAgain = () => {
    projects = PROJECTS;
    for (const card of cards.values()) if (card.ready && !card.marked && !card.cancelled) Object.assign(card, { todo: true, assigned: false });
  };

  return { random, cards, machines, limits, changes, open, waiting, add, answer, pass, ask, finish, nothingLost, blockersOf, start, mend, readyAgain, seen };
}

for (const seed of SEEDS) {
  test(`the right card is taken while the backlog changes (seed ${seed})`, async (t) => {
    t.diagnostic(`seed ${seed}: VERA_QUEUE_SEED=${seed} runs it alone`);
    const w = world(t, seed);
    let taken = 0;
    try {
      for (let step = 0; step < STEPS; step += 1) {
        const change = w.random.of(w.changes);
        const full = w.open().filter(([, card]) => w.waiting(card)).length >= WAITING;
        if (!(full && change === w.add)) await change();
        // Long enough each time that a choice never rests on an old read of blocked cards.
        await w.pass(REREAD_MS);
        const up = w.machines.filter((machine) => machine.up);
        if (up.length) {
          const one = w.random.of(up);
          const others = up.filter((machine) => machine !== one);
          taken += await w.ask(one, ...(others.length && w.random.next() < 0.3 ? [w.random.of(others)] : []));
        }
        w.nothingLost();
      }

      // Every machine and tracker back, every question answered, a few at a time: all that nothing blocks is taken in the end.
      for (const machine of w.machines) machine.up = true;
      Object.assign(w.limits, { atOnce: 3, machines: [] });
      w.mend();
      w.readyAgain();
      w.start();
      const drain = async () => {
        for (let rounds = 0, moved = true; moved; rounds += 1) {
          assert.ok(rounds < 200, "the queue empties");
          moved = false;
          await w.pass(Math.max(SLOW_REREAD_MS, RUNNER_OFFLINE_MS));
          for (const [key, card] of w.cards) if (card.state === "awaiting-owner") w.answer(key);
          for (const machine of w.machines) while (await w.ask(machine)) moved = true;
          for (const [key, card] of w.cards) if (card.claim) w.finish(key);
          w.nothingLost();
        }
      };
      await drain();
      const left = w.open();
      assert.deepEqual(left.filter(([, card]) => !w.blockersOf(card).length).map(([key]) => key), [], "a card nothing blocks was never taken");
      // What blocks them is finished, circles included.
      for (const [, card] of left) card.deps = [];
      await drain();
      assert.deepEqual(w.open().map(([key]) => key), [], "a card was never taken");
      assert.ok(taken > STEPS / 10, `the sequence takes cards (${taken})`);
      assert.ok(w.seen.ordered > STEPS / 10 && w.seen.troubled > 0 && w.seen.together > 0 && w.seen.ready > 0, `the sequence checks the order, fails a tracker and asks twice at once (${JSON.stringify(w.seen)})`);
      t.diagnostic(JSON.stringify(w.seen));
    } catch (error) {
      error.message = `seed ${seed}: ${error.message}`;
      throw error;
    }
  });
}
