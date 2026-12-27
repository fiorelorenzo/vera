// The queue of delegated cards and the claims on them (docs/develop/servers/code.md, "Claims"). A claim is a stored record with an epoch and a lease:
// a runner heartbeats it, one that goes quiet past the lease is presumed lost and its card queued again, and the epoch refuses everything that
// runner says afterwards. Everything a runner says is stored in the outbox in the same write that accepts it.
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { add } from "./outbox.mjs";
import { blocked, holdBack, ordered, pendingReady, unmarked } from "./queue.mjs";
import { isBeingErased } from "./erase.mjs";

export const HEARTBEAT_MS = 30_000;
/** A run token is good this long at most; a claim that lives on is given a new one an hour before. */
export const TOKEN_MAX_MS = 8 * 3600_000;
export const TOKEN_RENEW_MS = TOKEN_MAX_MS - 3600_000;
/** The model calls one claim may make. */
export const MAX_RUN_CALLS = 3000;
/** No park is longer than the longest limit window there is, whatever a provider's header says. */
export const MAX_PARK_MS = 7 * 24 * 3600_000;
export const leaseMs = (heartbeatMs) => Math.max(60_000, 3 * heartbeatMs);
/** A runner not heard from for this long is offline: it asks for work or heartbeats every `HEARTBEAT_MS`. */
export const RUNNER_OFFLINE_MS = 3 * 60_000;
/** A card no machine can run says so once that has lasted this long, which a runner being started again does not. */
export const WAITS_AFTER_MS = 60_000;
/** The architectures the release's run images are published for. */
export const ARCHITECTURES = Object.freeze(["amd64", "arm64"]);
const DONE_TTL_MS = 30 * 24 * 3600_000;
/** How many waiting cards of a tracker are read again before a choice, in one request or one by one: the longest unread. */
export const REREAD_MAX = 100;
export const REREAD_ONE_BY_ONE_MAX = 30;
/**
 * With nothing to take but blocked cards, how often they are read again; and how long a card that could not be read, or a tracker that did
 * not answer, is left before it is asked again.
 */
export const REREAD_MS = 30_000;
/** The same for a tracker read one card at a time, where each look costs a request or two a card (GitHub allows 5,000 an hour). */
export const SLOW_REREAD_MS = 5 * 60_000;
/** What a tracker says of a card that the queue is ordered by. */
const FACTS = ["priority", "due", "position", "blockedBy"];

/** Ends a card's work: done and held back, or queued again when it was delegated anew while it was being delivered. */
export function endCard(state, key, at) {
  const card = state.cards[key];
  // What is on the base branch stays said after the delivery is gone: such a card is not started over.
  if (card.delivery?.merged) card.merged = true;
  delete card.claim;
  delete card.delivery;
  delete card.ask;
  delete card.pinned;
  delete card.holder;
  delete card.session;
  delete card.followUp;
  delete card.started;
  delete card.waits;
  delete card.first;
  // What belonged to the delivery: an approval, a place in the merge queue, how often the branch was brought up to date.
  delete card.approved;
  delete card.reask;
  delete card.why;
  delete card.hold;
  delete card.updates;
  if (card.again) {
    Object.assign(card, card.again, { state: "queued" });
    delete card.again;
    delete card.checked;
  } else {
    card.state = "done";
    card.doneAt = at;
    holdBack(state, key, card.project, at);
  }
}
/** A card as a person is told of it: what it does, with its id beside; the id alone where the tracker's title is not known. */
export const cardName = ({ title, identifier, id }) => (title ? `"${title.length > 60 ? `${title.slice(0, 60)}…` : title}" (${identifier ?? id})` : (identifier ?? id));
const hashOf = (token) => createHash("sha256").update(token).digest("hex");
/** The id a run's selector (`anthropic/claude-sonnet-5:high`) asks its provider for, which is what the head counts and limits a call by. */
const modelId = (selector) => selector.slice(selector.indexOf("/") + 1).replace(/:(off|auto|minimal|low|medium|high|xhigh|max)$/, "");
/** One branch per card, the same for every run of it; a card that was started over keeps its later one (`rework`). */
// An issue of GitHub is `repo#12`, and a `#` in a branch is trouble in every address.
const branchOf = (known, name) => (known?.attempt ? known.branch : `vera/${name.toLowerCase().replace(/[^a-z0-9._-]+/g, "-")}`);

/**
 * @param {object} args
 * @param {object[]} [args.projects] - `code.projects`, for what a card needs of a machine, the order it names them in and its `atOnce`.
 * @param {{ atOnce?: number, machines?: { name: string, atOnce: number }[] }} [args.limits] - `code.limits`: the most cards at once, in all
 *   and on a machine by its name in Vera. Unset, no limit but each machine's own.
 * @param {string[]} [args.architectures] - the architectures the run image is built for.
 * @param {object} [args.strings] - what is said on a card no machine can run (`chatStrings(...).code.waits`); unset, nothing is said.
 * @param {Pick<ReturnType<typeof import("./ready.mjs").createReady>, "keeps" | "seen" | "take" | "look">} [args.ready] - the cards Vera takes by herself.
 */
export function createBoard({ store, tracker, projects = [], limits = {}, architectures = ARCHITECTURES, strings, ready, now = Date.now, heartbeatMs = HEARTBEAT_MS, place = () => ({ waits: strings }), log = () => {} }) {
  const lease = leaseMs(heartbeatMs);
  const claims = (state) => Object.values(state.cards).filter((card) => card.claim);
  const heldBy = (state, runner) => claims(state).filter((card) => card.claim.runner === runner);

  // Which machine a card goes to is decided when a runner asks for work, from what each last said of itself (`reports`). There is no
  // scheduler: a runner is not given a card that another, asking too, should have, and that one takes it on its own request.
  const needsOf = (card) => {
    const project = projects.find((each) => each.id === card.project);
    return { browser: Boolean(project?.chrome), nested: Boolean(project?.nestedContainers), memoryMb: project?.memoryMb ?? 0, order: project?.runners ?? [] };
  };

  /** What keeps the machine that said `about` from running the card, as `[what, ...values]`, or null. A machine that did not say is able. */
  const lacks = (about = {}, card) => {
    const need = needsOf(card);
    if (about.canRun === false) return ["cannot", about.reason];
    if (about.arch && !architectures.includes(about.arch)) return ["arch", about.arch];
    if (need.browser && about.browser === false) return ["browser"];
    if (need.nested && about.nested === false) return ["nested"];
    if (about.memoryMb && about.memoryMb < need.memoryMb) return ["memory", about.memoryMb, need.memoryMb];
    return null;
  };

  /**
   * The most cards a machine holds at once: the lowest of its own number (`capacity`) and the one Settings gives it, and where Settings gives
   * it none, the total.
   */
  const mostOf = (about, capacity) => {
    const name = about?.name?.toLowerCase();
    return Math.min(capacity, limits.machines?.find((each) => each.name.toLowerCase() === name)?.atOnce ?? limits.atOnce ?? Infinity);
  };

  /** The limit of Settings that keeps the card from starting now whatever the machine, as `{ code, limit }`, or null. */
  const full = (state, card) => {
    const held = claims(state);
    if (held.length >= (limits.atOnce ?? Infinity)) return { code: "total-limit", limit: limits.atOnce };
    const most = projects.find((each) => each.id === card.project)?.atOnce;
    if (most && held.filter((each) => each.project === card.project).length >= most) return { code: "project-limit", limit: most };
    return null;
  };

  /** A free slot of the machine, and memory for the card beside what its cards already need. */
  const hasSlot = (state, runner, capacity, card) => {
    const holding = heldBy(state, runner);
    const about = state.reports[runner];
    return holding.length < mostOf(about, capacity) && (!about?.memoryMb || holding.reduce((sum, other) => sum + needsOf(other).memoryMb, needsOf(card).memoryMb) <= about.memoryMb);
  };
  const hasRoom = (state, runner, capacity, card) => hasSlot(state, runner, capacity, card) && !full(state, card);

  /** Not heard from for so long that what only it has is not waited for. */
  const lost = (state, runner) => now() - (state.runners[runner] ?? state.left[runner] ?? 0) >= RUNNER_OFFLINE_MS;
  /** The one runner a card with an answered question goes to, the one with its session, while it is not lost. */
  const pinnedTo = (state, card) => (card.pinned && !lost(state, card.pinned) ? card.pinned : null);

  /** Negative when `a` is given the card before `b`: the project's order of machines, then the least loaded, then the one with the card's clone. */
  const before = (state, card, a, b) => {
    const order = needsOf(card).order.map((name) => name.toLowerCase());
    const place = (runner) => {
      const at = order.indexOf(state.reports[runner].name?.toLowerCase());
      return at < 0 ? order.length : at;
    };
    const load = (runner) => heldBy(state, runner).length / mostOf(state.reports[runner], state.reports[runner].capacity);
    const without = (runner) => (card.holder === runner ? 0 : 1);
    return place(a) - place(b) || load(a) - load(b) || without(a) - without(b);
  };

  const nameOf = (runner, about) => about.name ?? runner.slice(runner.lastIndexOf("/") + 1);
  const said = (words, runner, about, [what, ...values]) => words.lacks[what](nameOf(runner, about), ...values);

  /**
   * What about the machines keeps the card from starting now, as `{ code, lacking }` or `{ code, pinned }`, `lacking` being
   * `[runner, about, lack]` for each; null when one of them can take it.
   */
  const noMachine = (state, card) => {
    const pinned = pinnedTo(state, card);
    if (pinned) {
      const about = state.reports[pinned];
      if (!about) return null;
      const lack = lacks(about, card);
      if (lack) return { code: "pinned-unable", pinned, lacking: [[pinned, about, lack]] };
      return hasSlot(state, pinned, about.capacity, card) ? null : { code: "machine-full", pinned };
    }
    const person = card.person?.toLowerCase();
    const online = Object.entries(state.reports).filter(([runner, about]) => about.person?.toLowerCase() === person && now() - (state.runners[runner] ?? 0) < RUNNER_OFFLINE_MS);
    if (!online.length) return { code: "no-machine" };
    const lacking = online.map(([runner, about]) => [runner, about, lacks(about, card)]);
    if (lacking.every(([, , lack]) => lack)) return { code: "unable", lacking };
    return lacking.some(([runner, about, lack]) => !lack && hasSlot(state, runner, about.capacity, card)) ? null : { code: "machines-full" };
  };

  /**
   * Why a queued card waits, when it is not only for its turn, in words for the card: `{ why, blocked }` for one another card stands before,
   * `{ why, pinned }` with `pinned` when the machine it waits for, the one with its session, is there and cannot run it, else `{ why }`; null
   * for one that only waits for a free slot.
   */
  const whyNot = (state, card, words = strings) => {
    if (blocked(card)) return { why: words.blocked(card.blockedBy.map(({ identifier }) => identifier)), blocked: true };
    const held = noMachine(state, card);
    if (held?.code === "pinned-unable") return { why: words.pinned(said(words, ...held.lacking[0])), pinned: held.pinned };
    if (held?.code === "no-machine") return { why: words.none };
    if (held?.code === "unable") return { why: words.unable(held.lacking.map((each) => said(words, ...each))) };
    return null;
  };

  /** Why a waiting card does not start now, as codes with what they are about; none for one the next machine that asks may take. */
  const reasonsOf = (state, key, card) => {
    const reasons = [];
    if (card.state === "awaiting-owner") reasons.push({ code: "question" });
    // A ready card its tracker would not mark is passed over like one it did not answer for.
    if (unreadable.get(key) > now() || unmarkable.get(key) > now() || silent.get(card.installation) > now()) reasons.push({ code: "unread" });
    if (card.notBefore > now()) reasons.push({ code: "usage-limit", until: new Date(card.notBefore).toISOString() });
    if (blocked(card)) reasons.push({ code: "blocked", by: card.blockedBy.map(({ identifier }) => identifier) });
    const limit = full(state, card);
    if (limit) reasons.push(limit);
    const held = noMachine(state, card);
    if (held) {
      reasons.push({
        code: held.code,
        ...(held.pinned ? { machine: nameOf(held.pinned, state.reports[held.pinned]) } : {}),
        ...(held.lacking ? { lacks: held.lacking.map(([runner, about, [what]]) => ({ machine: nameOf(runner, about), what })) } : {}),
      });
    }
    return reasons;
  };

  /** What the queue's page says of any card of the board, waiting or in hand. */
  const basics = (key, card) => ({
    key,
    card: card.identifier ?? card.id,
    ...(card.title ? { title: card.title } : {}),
    project: card.project,
    person: card.person,
    ...(card.pr?.url ? { pr: card.pr.url } : {}),
    ...(card.first ? { first: true } : {}),
    ...(card.taken ? { taken: card.taken } : {}),
  });

  /**
   * Where a card that is past the queue stands, and the open question it waits on: a run on a machine, a delivery step, or the "one more
   * round?" of a finished one. Null for any other.
   */
  const handOf = (state, card) => {
    if (card.state === "claimed") {
      const { runner } = card.claim;
      const gate = card.ask && card.ask.answer === undefined ? card.ask.gate : undefined;
      return { stage: "running", machine: state.reports[runner]?.name ?? card.machine ?? nameOf(runner, {}), gate };
    }
    if (card.state === "delivering") {
      const { verify, step, question, url } = card.delivery;
      return { stage: verify ? "verify" : step, pr: url, gate: question };
    }
    return card.state === "done" && card.pr?.waiting ? { stage: "round", gate: card.pr.waiting.gate } : null;
  };

  // What the trackers said last is on the cards, so a tracker that does not answer leaves the order as it was. What follows only holds back
  // requests, and a restart may forget it.
  /** Until when a tracker is asked for nothing: its request budget is spent, or it is not answering at all. */
  const silent = new Map();
  /** Until when the waiting cards of a tracker that did not answer are not all read again: the one a choice takes is still asked for. */
  const quiet = new Map();
  /** Until when a card that could not be read is left where it is. */
  const unreadable = new Map();
  /** Until when a ready card its tracker would not mark is left where it is: reading it again does not mend that. */
  const unmarkable = new Map();
  /** When each card was last asked about, and each tracker's waiting cards last read together. */
  const readAt = new Map();
  const lookedAt = new Map();
  /** The read of the waiting cards under way, and whether it is one with nothing to take: choices made at the same time share it. */
  let reading = null;
  const intervalOf = (installation) => (tracker(installation)?.readCards ? REREAD_MS : SLOW_REREAD_MS);

  /**
   * Takes a card out as if it had never been there: a ready one that is no longer one to take, and nothing of which is anywhere else. With
   * `delegated`, it left because somebody delegated it, and what was put first stays first when that arrives.
   */
  const drop = (key, delegated) =>
    store.update((state) => {
      const { first } = state.cards[key];
      if (first && delegated) (state.firsts ??= {})[key] = first;
      delete state.cards[key];
    });

  /** Keeps what a tracker says of a card now; what it does not say stays as it was. */
  function learn(key, fresh) {
    // Whatever brought it, the card has just been read.
    unreadable.delete(key);
    ready?.seen(key, fresh);
    const card = store.state.cards[key];
    if (!card || card.state === "done") return;
    // Nothing was delegated and nothing written: the words are the tracker's until a run takes them.
    const pending = pendingReady(card);
    if (pending && !ready.keeps(card, fresh)) return void drop(key, fresh.delegated);
    const changed = FACTS.filter((fact) => fact in fresh && JSON.stringify(fresh[fact] ?? null) !== JSON.stringify(card[fact] ?? null)).map((fact) => [fact, fresh[fact]]);
    if (pending && fresh.words) {
      if (JSON.stringify(fresh.words) !== JSON.stringify(card.words)) changed.push(["words", fresh.words], ["title", fresh.words.title]);
    }
    // The words of a delegation that carried them stay the card's title.
    else if (fresh.title && !card.words?.title && fresh.title !== card.title) changed.push(["title", fresh.title]);
    if (!changed.length) return;
    store.update((state) => {
      for (const [fact, value] of changed) {
        if (value === undefined || value === null) delete state.cards[key][fact];
        else state.cards[key][fact] = value;
      }
    });
  }

  /** A card read before a choice: a queued one that was taken back or closed while it waited is dropped, not worked. */
  function apply(key, fresh) {
    const card = store.state.cards[key];
    if (card?.state === "queued" && !unmarked(card) && (!fresh.delegated || fresh.closed)) api.cancel(key);
    else learn(key, fresh);
  }

  /** Leaves a tracker alone when what it refused is not about one card. */
  function refused(installation, error) {
    const until = now() + intervalOf(installation);
    if (error.kind === "rate-limited") silent.set(installation, error.resetAt ?? until);
    // Neither this card nor all of them were answered: the tracker is down, and the others are not asked one after another.
    else if (error.kind === "auth" || (error.kind !== "permanent" && quiet.get(installation) > now())) silent.set(installation, until);
  }

  /** Reads one waiting card: false when its tracker did not answer, and the card is then left for a while. */
  async function readOne(key) {
    const card = store.state.cards[key];
    if (!card || silent.get(card.installation) > now()) return false;
    readAt.set(key, now());
    try {
      apply(key, await tracker(card.installation).readCard(card.id));
      return true;
    } catch (error) {
      unreadable.set(key, now() + intervalOf(card.installation));
      refused(card.installation, error);
      log({ level: "warn", msg: "card not read, left in the queue", card: key, error: error.message });
      return false;
    }
  }

  /**
   * Reads the waiting cards of one tracker again, in one request where it can; the keys of those read one by one, which need no second read.
   * With nothing to take (`idle`), only once in the tracker's interval.
   */
  async function rereadOf(installation, entries, idle) {
    if (silent.get(installation) > now() || quiet.get(installation) > now() || (idle && now() - lookedAt.get(installation) < intervalOf(installation))) return [];
    lookedAt.set(installation, now());
    const from = tracker(installation);
    // The longest unread first, the order breaking ties: past the most read at once, every card has its turn.
    const due = entries.filter(({ key }) => !(unreadable.get(key) > now())).sort((a, b) => (readAt.get(a.key) ?? 0) - (readAt.get(b.key) ?? 0));
    // An installation taken out of the configuration may still have cards here: they are read, and fail, one by one.
    if (from?.readCards) {
      const some = due.slice(0, REREAD_MAX);
      try {
        const found = await from.readCards(some.map(({ card }) => card.id));
        for (const { key, card } of some) {
          readAt.set(key, now());
          if (found.has(card.id)) apply(key, found.get(card.id));
        }
        return [];
      } catch (error) {
        log({ level: "warn", msg: "waiting cards not read in one request", installation, error: error.message });
        // One card the tracker refuses fails the whole read (a deleted issue in Jira): read one by one, it is found and dropped.
        if (error.kind !== "permanent") {
          quiet.set(installation, now() + REREAD_MS);
          if (error.kind === "rate-limited") refused(installation, error);
          return [];
        }
      }
    }
    const some = due.slice(0, REREAD_ONE_BY_ONE_MAX);
    const read = (await Promise.all(some.map(async ({ key }) => ((await readOne(key)) ? key : null)))).filter(Boolean);
    if (some.length && !read.length) quiet.set(installation, now() + intervalOf(installation));
    return read;
  }

  /** Reads the waiting cards again: a choice is made on what the trackers say now. */
  function reread(idle) {
    // One under way that read less than this choice needs is not shared.
    if (!reading || (reading.idle && !idle)) {
      const trackers = new Map();
      for (const entry of ordered(store.state.cards)) {
        const { installation } = entry.card;
        if (!trackers.has(installation)) trackers.set(installation, []);
        trackers.get(installation).push(entry);
      }
      const under = { idle };
      reading = under;
      under.read = Promise.all([...trackers].map(([installation, entries]) => rereadOf(installation, entries, idle)))
        .then((read) => read.flat())
        .finally(() => {
          if (reading === under) reading = null;
        });
    }
    return reading.read;
  }
  /** The card when `runner` still holds it under `epoch`, else null. A lease that ran out is not held, whether or not anybody noticed yet. */
  const claimed = (state, { key, runner, epoch }) => {
    const card = state.cards[key];
    return card?.claim && card.claim.runner === runner && card.epoch === epoch && card.claim.until > now() ? card : null;
  };

  /**
   * A run waiting on the owner holds no claim and no slot: the card waits, or queues at once when the answer is already there, for the runner
   * that has its session.
   */
  const stopForAnswer = (card) => {
    card.pinned = card.claim.runner;
    card.state = card.ask.answer === undefined ? "awaiting-owner" : "queued";
    delete card.claim;
  };

  /** Takes a claimed card from its runner. */
  const give = (card) => {
    if (card.ask) stopForAnswer(card);
    else card.state = "queued";
    delete card.claim;
  };

  /** Queues again the cards of runners whose lease ran out, and forgets the cards done a month ago. */
  function expire() {
    const at = now();
    const stale = ([, card]) => (card.claim && card.claim.until <= at) || (card.state === "done" && at - card.doneAt > DONE_TTL_MS && !card.pr?.waiting);
    if (!Object.entries(store.state.cards).some(stale)) return;
    store.update((state) => {
      for (const [key, card] of Object.entries(state.cards).filter(stale)) {
        if (card.state === "done") delete state.cards[key];
        else {
          log({ level: "warn", msg: "lease ran out, card queued again", card: key, runner: card.claim.runner });
          give(card);
        }
      }
    });
  }

  const seen = (runner) =>
    store.update((state) => {
      state.runners[runner] = now();
      delete state.left[runner];
    });

  /** Marks a claimed ready card on its tracker. False when it is not to be taken, or the tracker refused: the card then goes back as it was, for a while. */
  async function mark(key, claim) {
    const { installation } = store.state.cards[key];
    try {
      return await ready.take(key);
    } catch (error) {
      unmarkable.set(key, now() + SLOW_REREAD_MS);
      refused(installation, error);
      log({ level: "warn", msg: "ready card not taken", card: key, error: error.message });
      if (claimed(store.state, claim)) {
        store.update((state) => {
          const card = state.cards[key];
          card.state = "queued";
          card.epoch -= 1;
          for (const field of ["claim", "holder", "session", "machine", "started"]) delete card[field];
        });
      }
      return false;
    }
  }

  const api = {
    expire,

    /** What an event of the tracker says of a card on the board (`linear-intake.mjs`, `jira-intake.mjs`). */
    learn,

    drop,

    /** Whether a machine of the person that is online could be given a card of the project now. */
    roomFor({ project, person }) {
      const { state } = store;
      const card = { project };
      return Object.entries(state.reports).some(([runner, about]) => about.person?.toLowerCase() === person && now() - (state.runners[runner] ?? 0) < RUNNER_OFFLINE_MS && !lacks(about, card) && hasRoom(state, runner, about.capacity, card));
    },

    /** Puts a card before every other, or takes that back. False for one that is not there or is finished. */
    first(key, on) {
      const card = store.state.cards[key];
      if (!card || card.state === "done") return false;
      store.update((state) => {
        if (on) state.cards[key].first = now();
        else delete state.cards[key].first;
      });
      return true;
    },

    /** The waiting cards in the order they are taken, each with why it waits (codes, never sentences; none: it is next for a free machine). */
    queue() {
      const { state } = store;
      return ordered(state.cards).map(({ key, card, rank, from }) => ({
        ...basics(key, card),
        priority: card.priority ?? 0,
        ...(from ? { raisedTo: rank, raisedBy: from } : {}),
        ...(card.due ? { due: card.due } : {}),
        ...(card.state === "awaiting-owner" && card.ask?.gate ? { gate: card.ask.gate } : {}),
        reasons: reasonsOf(state, key, card),
      }));
    },

    /** The cards past the queue (`handOf`), oldest delegation first: a claimed one with a `gate` asked and still holds its machine. */
    working() {
      const { state } = store;
      return Object.entries(state.cards)
        .sort(([, a], [, b]) => (a.delegatedAt ?? 0) - (b.delegatedAt ?? 0))
        .flatMap(([key, card]) => {
          const hand = handOf(state, card);
          if (!hand) return [];
          const { stage, machine, pr, gate } = hand;
          return [{ ...basics(key, card), stage, ...(machine ? { machine } : {}), ...(pr ? { pr } : {}), ...(gate ? { gate } : {}) }];
        });
    },

    /** How many cards runs hold now, and the most Settings lets them (`code.limits.atOnce`). */
    atOnce() {
      return { held: claims(store.state).length, ...(limits.atOnce ? { limit: limits.atOnce } : {}) };
    },

    /** What a runner last said of itself. */
    report(runner, about) {
      store.update((state) => {
        state.reports[runner] = about;
        state.runners[runner] = now();
        delete state.left[runner];
      });
    },

    /**
     * Says on each queued card that no machine can run why, once it has been so for `WAITS_AFTER_MS`, and again when the why changes. A card
     * whose own machine has not been able to run it for as long as a lost one is waited for is let go to another; that machine still has its
     * session and goes on in it if it is the one to take it.
     */
    explain() {
      if (!strings) return;
      const at = now();
      const changes = [];
      for (const [key, card] of Object.entries(store.state.cards)) {
        // Nothing is written on a card Vera has not taken.
        const held = card.state === "queued" && !(card.notBefore > at) && !unmarked(card) ? whyNot(store.state, card) : null;
        // What it waited for a blocker is not time it waited for a machine, nor the other way round.
        const kept = Boolean(card.waits?.blocked) === Boolean(held?.blocked) ? card.waits : undefined;
        const since = kept?.since ?? at;
        if (!held) {
          if (card.waits) changes.push({ key });
        } else if (held.blocked) {
          // A blocker is what the tracker says, not a machine that may be back in a moment: said at once.
          if (kept?.why !== held.why) changes.push({ key, waits: { since, why: held.why, blocked: true }, say: held.why });
        } else if (held.pinned && at - since >= RUNNER_OFFLINE_MS) changes.push({ key, waits: kept, unpin: true });
        else if (!kept) changes.push({ key, waits: { since } });
        else if (at - since >= WAITS_AFTER_MS && kept.why !== held.why) changes.push({ key, waits: { since, why: held.why }, say: held.why });
      }
      if (!changes.length) return;
      store.update((state) => {
        for (const { key, waits, say, unpin } of changes) {
          const card = state.cards[key];
          if (unpin) delete card.pinned;
          if (waits) card.waits = waits;
          else delete card.waits;
          // Kept in the person's words, which the status shows; written on the card in its own.
          const written = say && whyNot(state, card, place(card).waits)?.why;
          if (written) add(state, { key: `${key}/${card.run}/waits/${hashOf(say)}`, installation: card.installation, card: card.id, sessionId: card.sessionId, ...(card.sessionId ? { kind: "activity", content: { type: "thought", body: written } } : { kind: "comment", body: written }) }, at);
        }
      });
    },

    /** The runner lets go of a card it still holds: queued again, or left waiting for its answer. False: it was not the runner's. */
    giveBack(claim) {
      if (!claimed(store.state, claim)) return false;
      store.update((state) => give(state.cards[claim.key]));
      return true;
    },

    /** The runner stopped on purpose: everything it holds goes back and it is not missed until it polls again. */
    stopRunner(runner) {
      store.update((state) => {
        for (const card of Object.values(state.cards)) if (card.claim?.runner === runner) give(card);
        if (state.runners[runner]) state.left[runner] = state.runners[runner];
        delete state.runners[runner];
        delete state.reports[runner];
      });
    },

    /** A new token for the run, in place of the ones it had; null when the claim is not the runner's. */
    reissue(claim) {
      if (!claimed(store.state, claim)) return null;
      const token = `vr_${randomBytes(32).toString("hex")}`;
      store.update((state) => (state.cards[claim.key].claim.tokens = [{ hash: hashOf(token), since: now() }]));
      return token;
    },

    /** A runner removed on purpose is no longer missed, and a session only it held is given up: another runner starts the card afresh. */
    forget(runner) {
      store.update((state) => {
        delete state.runners[runner];
        delete state.left[runner];
        for (const card of Object.values(state.cards)) {
          if (card.holder !== runner) continue;
          delete card.pinned;
          delete card.holder;
          delete card.session;
        }
      });
    },

    /**
     * A card was delegated. `delivery` names the event that said so: the same one again, however late, starts nothing. A card already in
     * hand stays as it is.
     *
     * @param {{ installation: string, project?: string, delivery: string, sessionId?: string, person?: string, card: { id: string, identifier?: string, priority: number, createdAt: string, team?: string, due?: string | null, position?: number, blockedBy?: { id: string, identifier: string }[] } }} event
     */
    enqueue({ installation, project, delivery, sessionId, person, language, detected, card: { id, identifier, title, words, priority, createdAt, team, due, position, blockedBy } }) {
      const key = `${installation}:${id}`;
      return store.update((state) => {
        const known = state.cards[key];
        if (!person && !known?.person) throw new Error("a card needs the person it belongs to");
        if (known?.deliveries.includes(delivery) || isBeingErased(state, person)) return { key, queued: false };
        // A person's delegation frees the card, and makes of one Vera had not started a delegated one.
        delete state.held?.[key];
        const first = state.firsts?.[key];
        delete state.firsts?.[key];
        if (known && known.state !== "done" && !pendingReady(known)) {
          known.deliveries.push(delivery);
          if (words) known.words = words;
          // A card being delivered has no run to hand the new session to: the delegation waits for the delivery to end.
          if (known.state === "delivering") known.again = { run: delivery, sessionId: sessionId ?? known.sessionId, person: person ?? known.person };
          else known.sessionId = sessionId ?? known.sessionId;
          return { key, queued: false };
        }
        const branch = branchOf(known, identifier ?? id);
        state.cards[key] = { installation, project, person, id, identifier, title: words?.title ?? title, words, branch, team, priority, due: due ?? undefined, position, blockedBy, createdAt, sessionId, attempt: known?.attempt, replaced: known?.replaced, first: known?.state === "done" ? undefined : (known?.first ?? first), delegatedAt: now(), language: known?.language ?? language, detected: known?.language ? known.detected : detected, state: "queued", epoch: known?.epoch ?? 0, run: delivery, deliveries: [...(known?.deliveries ?? []), delivery] };
        return { key, queued: true };
      });
    },

    /**
     * A ready card Vera takes by herself (`ready.mjs`), as if `person` had delegated it. Nothing of it is on the tracker until a runner is
     * given it. A card in hand stays as it is.
     */
    offer({ installation, project, person, card: { id, identifier, title, words, priority, createdAt, team, due, position, blockedBy } }) {
      const key = `${installation}:${id}`;
      store.update((state) => {
        const known = state.cards[key];
        if (!person) throw new Error("a card needs the person it belongs to");
        if ((known && known.state !== "done") || isBeingErased(state, person)) return;
        state.cards[key] = { installation, project, person, id, identifier, title: words?.title ?? title, words, branch: branchOf(known, identifier ?? id), team, priority, due: due ?? undefined, position, blockedBy, createdAt, attempt: known?.attempt, replaced: known?.replaced, language: known?.language, detected: known?.detected, delegatedAt: now(), state: "queued", epoch: known?.epoch ?? 0, run: `ready-${now()}`, deliveries: known?.deliveries ?? [], taken: "ready" };
      });
    },

    /**
     * The card starts over (`code.projects[].states.rework`): a new branch and a new session, the run in hand ended, its questions withdrawn, and
     * its pull request left for `rounds.mjs` to close. `"merged"` where the work is already on its base branch.
     *
     * @returns {"restarted" | "merged" | null}
     */
    rework(key) {
      const known = store.state.cards[key];
      if (!known) return null;
      if (known.merged || known.delivery?.merged) return "merged";
      return store.update((state) => {
        const card = state.cards[key];
        const attempt = (card.attempt ?? 1) + 1;
        const gates = [card.ask?.answer === undefined ? card.ask?.gate : null, card.delivery?.question, card.pr?.waiting?.gate].filter(Boolean);
        if (gates.length) (state.withdrawn ??= []).push(...gates);
        // A run under way may have opened one the service has not been told of: the branch finds it.
        const open = card.pr ?? card.delivery;
        // A run cut off may open one until its claim would have lapsed: the branch is searched only then.
        const after = card.claim && !open?.number ? now() + lease : 0;
        (card.replaced ??= []).push({ repo: open?.repo, number: open?.number, url: open?.url, branch: card.branch, after });
        for (const field of ["claim", "delivery", "ask", "pinned", "holder", "session", "followUp", "pr", "again", "doneAt", "notBefore", "started", "waits", "rework", "merged", "change", "approved", "reask", "hold", "updates", "why", "unnamed", "unsaid", "answeredIn"]) delete card[field];
        card.branch = `${card.branch.replace(/-r\d+$/, "")}-r${attempt}`;
        card.run = `${card.run.split("/")[0]}/a${attempt}`;
        Object.assign(card, { attempt, state: "queued" });
        return "restarted";
      });
    },

    /** Whether the card is in its rework state as last seen, so one move there starts it over once. */
    seenInRework(key, inRework) {
      if (Boolean(store.state.cards[key]?.inRework) === inRework || !store.state.cards[key]) return;
      store.update((state) => {
        if (inRework) state.cards[key].inRework = true;
        else delete state.cards[key].inRework;
      });
    },

    /** Who may delegate the card changed its title or body: the next run reads them so. */
    reword(key, words) {
      store.update((state) => Object.assign(state.cards[key], { words, title: words.title }));
    },

    /**
     * The tracker took a card back: stopped, undelegated or closed. A claimed run's next heartbeat is refused and its runner stops it. A card
     * being delivered stays with the delivery, which checks the card itself before it merges.
     *
     * @returns {"cancelled" | "delivering" | null} what became of it; null when there was nothing to stop.
     */
    cancel(key) {
      const known = store.state.cards[key];
      // Stopped or taken back: nothing of its pull request starts it again (`rounds.mjs`). The reference stays, for `rework` to read whether it
      // was merged.
      if (known?.pr || known?.rework) {
        store.update((state) => {
          const card = state.cards[key];
          if (card.pr?.waiting) (state.withdrawn ??= []).push(card.pr.waiting.gate);
          if (card.pr) {
            delete card.pr.waiting;
            card.pr.stopped = true;
          }
          delete card.approved;
          delete card.hold;
          delete card.rework;
        });
      }
      if (!known || known.state === "done") return null;
      return store.update((state) => {
        const card = state.cards[key];
        delete card.again;
        if (card.state === "delivering") return "delivering";
        // Its open question has nobody left to answer it (`run-tools.mjs`, `collectAnswers`).
        if (card.ask && card.ask.answer === undefined) (state.withdrawn ??= []).push(card.ask.gate);
        endCard(state, key, now());
        return "cancelled";
      });
    },

    /**
     * The person pressed Stop: as `cancel`, and a delivery that has not merged yet merges nothing (`delivery.mjs` ends it and says so).
     *
     * @returns as `cancel`
     */
    stop(key) {
      const outcome = this.cancel(key);
      if (outcome !== "delivering") return outcome;
      return store.update((state) => {
        const { delivery } = state.cards[key];
        if (delivery.step !== "merge" || delivery.merged) return "delivering";
        delivery.stop = true;
        delete delivery.notBefore;
        return "cancelled";
      });
    },

    /** The tracker no longer lets the app into these teams: their cards are stopped. */
    cancelTeams(installation, teamIds) {
      for (const [key, card] of Object.entries(store.state.cards)) if (card.installation === installation && teamIds.includes(card.team)) this.cancel(key);
    },

    /**
     * The next card for a runner with room that can run it, or null: the first of the order (`queue.mjs`) that nothing blocks and that no
     * limit keeps from starting. The waiting cards are read from their trackers first, and the one taken once more, so a card that was closed
     * or taken back while it waited is dropped and not worked. A card another machine of the same person should have, one that `asking` says
     * is waiting for work now, is left to it.
     *
     * @param {{ runner: string, capacity: number, mine?: (card: object) => boolean, asking?: (runner: string) => boolean }} who
     */
    async assign({ runner, capacity, mine = () => true, asking = () => false }) {
      seen(runner);
      expire();
      if (heldBy(store.state, runner).length >= mostOf(store.state.reports[runner], capacity) || claims(store.state).length >= (limits.atOnce ?? Infinity)) return null;
      // No look for ready cards was made while every place was taken: one that is due is made before choosing.
      await ready?.look();
      const leftForAnother = (card) => {
        // No other may take a card that waits for this machine, so there is nobody to leave it to.
        if (pinnedTo(store.state, card)) return false;
        const { reports } = store.state;
        const me = reports[runner];
        return Boolean(me) && Object.entries(reports).some(([other, about]) => other !== runner && about.person?.toLowerCase() === me.person?.toLowerCase() && asking(other) && !lacks(about, card) && hasRoom(store.state, other, about.capacity, card) && before(store.state, card, other, runner) < 0);
      };
      /** Whether this machine could take the card, whatever its place in the order and whatever blocks it. */
      const able = (key, card) => card.state === "queued" && !(unreadable.get(key) > now()) && !(unmarkable.get(key) > now()) && !(card.notBefore > now()) && (pinnedTo(store.state, card) ?? runner) === runner && mine(card) && !lacks(store.state.reports[runner], card) && hasRoom(store.state, runner, capacity, card) && !leftForAnother(card);
      const wanted = Object.entries(store.state.cards).filter(([key, card]) => able(key, card));
      if (!wanted.length) return null;
      // With only blocked cards to take, each tracker is looked at only once in a while.
      const read = new Set(await reread(wanted.every(([, card]) => blocked(card))));
      const unread = new Set();
      for (;;) {
        const next = ordered(store.state.cards).find(({ key, card }) => !unread.has(key) && !blocked(card) && able(key, card));
        if (!next) return null;
        const { key } = next;
        const { installation, id } = next.card;
        // What was read in one request for all is asked again of the card taken, which may then not be the first any more.
        if (!read.has(key)) {
          if (await readOne(key)) read.add(key);
          else unread.add(key);
          continue;
        }
        // The run's token for its model calls, good while the claim is: only its hash is kept.
        const token = `vr_${randomBytes(32).toString("hex")}`;
        const claim = store.update((state) => {
          const card = state.cards[key];
          if (card?.state !== "queued" || blocked(card) || !hasRoom(state, runner, capacity, card)) return null;
          // The runner that had the card has its session on disk and goes on in it; another one starts a new session.
          const resume = card.holder === runner;
          if (!resume) card.session = randomUUID();
          card.holder = runner;
          // Kept beside the runner's id: a person knows a machine by its name, which a runner that stopped no longer says.
          card.machine = state.reports[runner]?.name;
          card.title = card.words?.title ?? card.title;
          delete card.pinned;
          delete card.waits;
          card.state = "claimed";
          card.epoch += 1;
          // A run that does not go on in a session, after one there was: it is told the branch may hold that one's work (`job.mjs`).
          card.claim = { runner, until: now() + lease, tokens: [{ hash: hashOf(token), since: now() }], calls: {}, takeover: !resume && Boolean(card.started) };
          card.started = true;
          const answer = card.ask?.answer === undefined ? undefined : { question: card.ask.question, answer: card.ask.answer };
          return { key, runner, installation, id, identifier: card.identifier, project: card.project, branch: card.branch, epoch: card.epoch, run: card.run, sessionId: card.sessionId, session: card.session, resume, answer, followUp: card.followUp, attempt: card.attempt, token, leaseMs: lease };
        });
        if (!claim) {
          unread.add(key);
          continue;
        }
        // Held while its tracker is written, so no other choice takes it or its place meanwhile.
        if (!unmarked(store.state.cards[key])) return claim;
        if (!(await mark(key, claim))) {
          unread.add(key);
          continue;
        }
        return claimed(store.state, claim) ? { ...claim, sessionId: store.state.cards[key].sessionId } : null;
      }
    },

    /**
     * False: the claim is no longer the runner's, which must stop working the card. `token`, when the run's is getting old, is a new one to
     * give the run in its place; the old one lasts out its own age.
     *
     * @returns {false | { token?: string }}
     */
    heartbeat(claim) {
      const card = claimed(store.state, claim);
      if (!card) return false;
      const renew = now() - card.claim.tokens.at(-1).since >= TOKEN_RENEW_MS;
      const token = renew ? `vr_${randomBytes(32).toString("hex")}` : undefined;
      store.update((state) => {
        const { claim: held } = state.cards[claim.key];
        held.until = now() + lease;
        if (token) held.tokens = [held.tokens.at(-1), { hash: hashOf(token), since: now() }];
        state.runners[claim.runner] = now();
      });
      return token ? { token } : {};
    },

    /** The model the run was configured to work with, as its runner compiled it. */
    configured(claim, model) {
      if (!claimed(store.state, claim)) return false;
      store.update((state) => (state.cards[claim.key].claim.model = modelId(model)));
      return true;
    },

    /**
     * Something the run says to the tracker. `event` names it within the run: a runner that sends it again after a lost answer, or a second
     * runner resuming the same session, posts nothing twice.
     *
     * @returns {boolean} false when the claim is no longer the runner's.
     */
    say(claim, event, write) {
      if (!claimed(store.state, claim)) return false;
      store.update((state) => {
        const card = state.cards[claim.key];
        add(state, { ...write, key: `${claim.key}/${card.run}/${event}`, installation: card.installation, card: card.id, sessionId: card.sessionId }, now());
      });
      return true;
    },

    /** The run a token is of, while its claim lasts and the token is young enough; else null. */
    runOf(token) {
      const hash = hashOf(token);
      const found = Object.entries(store.state.cards).find(([, card]) => card.claim?.until > now() && card.claim.tokens.some((t) => t.hash === hash && now() - t.since < TOKEN_MAX_MS));
      if (!found) return null;
      const [key, card] = found;
      // The runner is `<person>/<machine>` for a paired machine.
      return { key, machine: card.claim.runner.slice(card.claim.runner.lastIndexOf("/") + 1), person: card.person ?? null, project: card.project ?? null };
    },

    /** Counts one model call of the token's run. False when the claim has made all it may. */
    countCall(token, model) {
      const run = this.runOf(token);
      if (!run) return false;
      return store.update((state) => {
        const { calls } = state.cards[run.key].claim;
        if (Object.values(calls).reduce((sum, n) => sum + n, 0) >= MAX_RUN_CALLS) return false;
        calls[model] = (calls[model] ?? 0) + 1;
        return true;
      });
    },

    /**
     * A run that met a usage limit on the model it works with: its claim ends, and its card waits until the reset before a runner is given
     * it again. A limit on a side model (a title, a summary, an advisor) parks nothing: the model the runner said it configured is the one
     * that counts, and until it has said, the one the run has called most.
     *
     * @returns {boolean | null} whether the card was parked; null when the token is of no run.
     */
    park(token, model, until) {
      const run = this.runOf(token);
      if (!run) return null;
      return store.update((state) => {
        const card = state.cards[run.key];
        const { calls, model: main } = card.claim;
        if (main ? model !== main : (calls[model] ?? 0) < Math.max(0, ...Object.values(calls))) return false;
        card.notBefore = Math.min(until, now() + MAX_PARK_MS);
        // A question out is kept, and with it the runner whose session knows it.
        if (card.ask) stopForAnswer(card);
        else card.state = "queued";
        delete card.claim;
        return true;
      });
    },

    /** The run asked the owner: the question is the claim's until the run is told the answer. */
    asked(claim, gate, question, choices) {
      if (!claimed(store.state, claim)) return false;
      store.update((state) => (state.cards[claim.key].ask = { gate, question, ...choices }));
      return true;
    },

    /** The owner answered: a card waiting for it is queued for the runner that holds its session. */
    answered(key, answer) {
      store.update((state) => {
        const card = state.cards[key];
        if (!card?.ask) return;
        card.ask.answer = answer;
        // The session that asked: a reply that comes after has nothing left to answer.
        card.answeredIn = card.ask.sessionId;
        if (card.state === "awaiting-owner") card.state = "queued";
      });
    },

    /** The run's turn ended with its question out: the runner stops it. False: the claim is not the runner's, or nothing was asked. */
    awaitOwner(claim) {
      if (!claimed(store.state, claim)?.ask) return false;
      store.update((state) => stopForAnswer(state.cards[claim.key]));
      return true;
    },

    /** The run has the answer in its session. A question it asked since stays. */
    heard(claim) {
      if (claimed(store.state, claim)?.ask?.answer === undefined) return false;
      store.update((state) => delete state.cards[claim.key].ask);
      return true;
    },

    /** The card `claim` still holds, or null. */
    holds: (claim) => claimed(store.state, claim),

    /** The run's work passed its handoff: the claim ends and the card is the service's to deliver (`delivery.mjs`). */
    handOff(claim, delivery, change) {
      if (!claimed(store.state, claim)) return false;
      store.update((state) => {
        const card = state.cards[claim.key];
        card.state = "delivering";
        card.delivery = delivery;
        // What the run changed, as a question about it says it: kept past the delivery, for the rounds after it.
        card.change = change;
        // What outlives the delivery: the pull request a later round is for, and the runner and session it goes on in.
        const { repo, number, url } = delivery;
        card.pr = { ...card.pr, repo, number, url, holder: card.holder, session: card.session, lookAt: 0, stopped: false };
        // A "one more round?" about the work before this handoff is moot.
        if (card.pr.waiting) {
          (state.withdrawn ??= []).push(card.pr.waiting.gate);
          delete card.pr.waiting;
          delete card.pr.asked;
        }
        // Spent or not, what a round left for this handoff is over with it (`delivery.mjs` has read it).
        delete card.approved;
        delete card.reask;
        delete card.hold;
        delete card.followUp;
        // Worked: a later round takes its turn by the rest of the order.
        delete card.first;
        delete card.claim;
      });
      return true;
    },

    release(claim) {
      if (!claimed(store.state, claim)) return false;
      store.update((state) => {
        const card = state.cards[claim.key];
        // A run that ends with its question out leaves nobody to answer to.
        if (card.ask && card.ask.answer === undefined) (state.withdrawn ??= []).push(card.ask.gate);
        endCard(state, claim.key, now());
      });
      return true;
    },
  };
  return api;
}
