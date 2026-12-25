// The queue of delegated cards and the claims on them (docs/servers/code.md, "Claims"). A claim is a stored record with an epoch and a lease:
// a runner heartbeats it, one that goes quiet past the lease is presumed lost and its card queued again, and the epoch refuses everything that
// runner says afterwards. Everything a runner says is stored in the outbox in the same write that accepts it.
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { add } from "./outbox.mjs";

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

/** Linear's priority: 1 is urgent, 4 is low, 0 is none, which goes last. */
const rank = (priority) => priority || 5;
/** Ends a card's work: done, or queued again when it was delegated anew while it was being delivered. */
export function endCard(card, at) {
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
  if (card.again) {
    Object.assign(card, card.again, { state: "queued" });
    delete card.again;
    delete card.checked;
  } else {
    card.state = "done";
    card.doneAt = at;
  }
}
/** A card as a person is told of it: what it does, with its id beside; the id alone where the tracker's title is not known. */
export const cardName = ({ title, identifier, id }) => (title ? `"${title.length > 60 ? `${title.slice(0, 60)}…` : title}" (${identifier ?? id})` : (identifier ?? id));
const hashOf = (token) => createHash("sha256").update(token).digest("hex");
/** The id a run's selector (`anthropic/claude-sonnet-5:high`) asks its provider for, which is what the head counts and limits a call by. */
const modelId = (selector) => selector.slice(selector.indexOf("/") + 1).replace(/:(off|auto|minimal|low|medium|high|xhigh|max)$/, "");
const order = (a, b) => rank(a.priority) - rank(b.priority) || a.createdAt.localeCompare(b.createdAt);

/**
 * @param {object} args
 * @param {object[]} [args.projects] - `code.projects`, for what a card needs of a machine and the order it names them in.
 * @param {string[]} [args.architectures] - the architectures the run image is built for.
 * @param {string} [args.owner] - a card with no person is theirs.
 * @param {object} [args.strings] - what is said on a card no machine can run (`chatStrings(...).code.waits`); unset, nothing is said.
 */
export function createBoard({ store, tracker, projects = [], architectures = ARCHITECTURES, owner, strings, now = Date.now, heartbeatMs = HEARTBEAT_MS, log = () => {} }) {
  const lease = leaseMs(heartbeatMs);
  const heldBy = (state, runner) => Object.values(state.cards).filter((card) => card.claim?.runner === runner);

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

  /** A free slot of the machine's capacity, and memory for the card beside what its cards already need. */
  const hasRoom = (state, runner, capacity, card) => {
    const holding = heldBy(state, runner);
    const memory = state.reports[runner]?.memoryMb;
    return holding.length < capacity && (!memory || holding.reduce((sum, other) => sum + needsOf(other).memoryMb, needsOf(card).memoryMb) <= memory);
  };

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
    const load = (runner) => heldBy(state, runner).length / state.reports[runner].capacity;
    const without = (runner) => (card.holder === runner ? 0 : 1);
    return place(a) - place(b) || load(a) - load(b) || without(a) - without(b);
  };

  const nameOf = (runner, about) => about.name ?? runner.slice(runner.lastIndexOf("/") + 1);
  const said = (runner, about, [what, ...values]) => strings.lacks[what](nameOf(runner, about), ...values);

  /**
   * Why a queued card waits, when it is not only for its turn, in words for the card: `{ why, pinned }`, with `pinned` when the machine it
   * waits for, the one with its session, is there and cannot run it; null otherwise.
   */
  const whyNot = (state, card) => {
    const pinned = pinnedTo(state, card);
    if (pinned) {
      const about = state.reports[pinned];
      const lack = about && lacks(about, card);
      return lack ? { why: strings.pinned(said(pinned, about, lack)), pinned } : null;
    }
    const person = (card.person ?? owner)?.toLowerCase();
    const online = Object.entries(state.reports).filter(([runner, about]) => about.person?.toLowerCase() === person && now() - (state.runners[runner] ?? 0) < RUNNER_OFFLINE_MS);
    if (!online.length) return { why: strings.none };
    const lacking = online.map(([runner, about]) => [runner, about, lacks(about, card)]);
    return lacking.every(([, , lack]) => lack) ? { why: strings.unable(lacking.map((each) => said(...each))) } : null;
  };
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

  return {
    expire,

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
        const held = card.state === "queued" && !(card.notBefore > at) ? whyNot(store.state, card) : null;
        const since = card.waits?.since ?? at;
        if (!held) {
          if (card.waits) changes.push({ key });
        } else if (held.pinned && at - since >= RUNNER_OFFLINE_MS) changes.push({ key, waits: card.waits, unpin: true });
        else if (!card.waits) changes.push({ key, waits: { since } });
        else if (at - since >= WAITS_AFTER_MS && card.waits.why !== held.why) changes.push({ key, waits: { since, why: held.why }, say: held.why });
      }
      if (!changes.length) return;
      store.update((state) => {
        for (const { key, waits, say, unpin } of changes) {
          const card = state.cards[key];
          if (unpin) delete card.pinned;
          if (waits) card.waits = waits;
          else delete card.waits;
          if (say) add(state, { key: `${key}/${card.run}/waits/${hashOf(say)}`, installation: card.installation, card: card.id, sessionId: card.sessionId, ...(card.sessionId ? { kind: "activity", content: { type: "thought", body: say } } : { kind: "comment", body: say }) }, at);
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
     * @param {{ installation: string, project?: string, delivery: string, sessionId?: string, person?: string, card: { id: string, identifier?: string, priority: number, createdAt: string, team?: string } }} event
     */
    enqueue({ installation, project, delivery, sessionId, person, card: { id, identifier, title, words, priority, createdAt, team } }) {
      const key = `${installation}:${id}`;
      return store.update((state) => {
        const known = state.cards[key];
        if (known?.deliveries.includes(delivery)) return { key, queued: false };
        if (known && known.state !== "done") {
          known.deliveries.push(delivery);
          if (words) known.words = words;
          // A card being delivered has no run to hand the new session to: the delegation waits for the delivery to end.
          if (known.state === "delivering") known.again = { run: delivery, sessionId: sessionId ?? known.sessionId, person: person ?? known.person };
          else known.sessionId = sessionId ?? known.sessionId;
          return { key, queued: false };
        }
        // One branch per card, the same for every run of it; a card that was started over keeps its later one (`rework`).
        // An issue of GitHub is `repo#12`, and a `#` in a branch is trouble in every address.
        const branch = known?.attempt ? known.branch : `vera/${(identifier ?? id).toLowerCase().replace(/[^a-z0-9._-]+/g, "-")}`;
        state.cards[key] = { installation, project, person, id, identifier, title: words?.title ?? title, words, branch, team, priority, createdAt, sessionId, attempt: known?.attempt, replaced: known?.replaced, delegatedAt: now(), state: "queued", epoch: known?.epoch ?? 0, run: delivery, deliveries: [...(known?.deliveries ?? []), delivery] };
        return { key, queued: true };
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
        for (const field of ["claim", "delivery", "ask", "pinned", "holder", "session", "followUp", "pr", "again", "doneAt", "notBefore", "started", "waits", "rework", "merged", "change"]) delete card[field];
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
        endCard(card, now());
        return "cancelled";
      });
    },

    /** The tracker no longer lets the app into these teams: their cards are stopped. */
    cancelTeams(installation, teamIds) {
      for (const [key, card] of Object.entries(store.state.cards)) if (card.installation === installation && teamIds.includes(card.team)) this.cancel(key);
    },

    /**
     * The next card for a runner with room that can run it, or null: by priority, then age, each read again from the tracker first, so a
     * card that was closed or taken back while it waited is dropped and not worked. A card another machine of the same person should have,
     * one that `asking` says is waiting for work now, is left to it.
     *
     * @param {{ runner: string, capacity: number, mine?: (card: object) => boolean, asking?: (runner: string) => boolean }} who
     */
    async assign({ runner, capacity, mine = () => true, asking = () => false }) {
      seen(runner);
      expire();
      if (heldBy(store.state, runner).length >= capacity) return null;
      const leftForAnother = (card) => {
        // No other may take a card that waits for this machine, so there is nobody to leave it to.
        if (pinnedTo(store.state, card)) return false;
        const { reports } = store.state;
        const me = reports[runner];
        return Boolean(me) && Object.entries(reports).some(([other, about]) => other !== runner && about.person?.toLowerCase() === me.person?.toLowerCase() && asking(other) && !lacks(about, card) && hasRoom(store.state, other, about.capacity, card) && before(store.state, card, other, runner) < 0);
      };
      const takes = (card) => card.state === "queued" && !(card.notBefore > now()) && (pinnedTo(store.state, card) ?? runner) === runner && mine(card) && !lacks(store.state.reports[runner], card) && hasRoom(store.state, runner, capacity, card) && !leftForAnother(card);
      const waiting = Object.entries(store.state.cards).filter(([, card]) => takes(card)).sort(([, a], [, b]) => order(a, b));
      for (const [key, { installation, id }] of waiting) {
        let fresh;
        try {
          fresh = await tracker(installation).readCard(id);
        } catch (error) {
          log({ level: "warn", msg: "card not read, left in the queue", card: key, error: error.message });
          continue;
        }
        // The run's token for its model calls, good while the claim is: only its hash is kept.
        const token = `vr_${randomBytes(32).toString("hex")}`;
        const claim = store.update((state) => {
          const card = state.cards[key];
          if (card?.state !== "queued" || !hasRoom(state, runner, capacity, card)) return null;
          if (!fresh.delegated || fresh.closed) {
            endCard(card, now());
            return null;
          }
          // The runner that had the card has its session on disk and goes on in it; another one starts a new session.
          const resume = card.holder === runner;
          if (!resume) card.session = randomUUID();
          card.holder = runner;
          // Kept beside the runner's id: a person knows a machine by its name, which a runner that stopped no longer says.
          card.machine = state.reports[runner]?.name;
          card.title = card.words?.title ?? fresh.title ?? card.title;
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
        if (claim) return claim;
      }
      return null;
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
    asked(claim, gate, question) {
      if (!claimed(store.state, claim)) return false;
      store.update((state) => (state.cards[claim.key].ask = { gate, question }));
      return true;
    },

    /** The owner answered: a card waiting for it is queued for the runner that holds its session. */
    answered(key, answer) {
      store.update((state) => {
        const card = state.cards[key];
        if (!card?.ask) return;
        card.ask.answer = answer;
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
        delete card.followUp;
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
        endCard(card, now());
      });
      return true;
    },
  };
}
