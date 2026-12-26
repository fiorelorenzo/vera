// What happens to a card whose handoff passed (docs/develop/servers/code.md, "Delivery"): merge, preview and production, each `auto`, `ask` or `never`
// as the project says, done by the service with the project's token. Every step is written down before the next, and every action can be
// repeated: a restart half way finishes the delivery and merges, tags or dispatches nothing twice. A step the project verifies is followed to
// its end (`verify.mjs`), and a release that fails gets its revert opened, merged only on a yes.
//
// A branch whose base has moved is brought up to date and checked again before it is merged ("Merging on top of what is there"), one delivery
// at a time for a repository. What is merged is `delivery.sha`, which passed the handoff, or the commit GitHub answered the service's own
// update with (`delivery.updated`): any other head is held to the handoff's conditions again, and asked about again where a person had said yes.
import { MAX_ANSWER_TEXT, plainText } from "../../shared/question.mjs";
import { EXPIRED_RESOLUTION } from "../escalation/gate-store.mjs";
import { SUMMARY_MAX, TITLE_MAX, cardRead, changeFacts, firstSentence, makeAbout, refOf, titleOf } from "./about.mjs";
import { notificationsIn } from "../notify/notifications.mjs";
import { endCard } from "./board.mjs";
import { add } from "./outbox.mjs";
import { objections } from "./rounds.mjs";
import { TrackerError } from "./tracker.mjs";
import { POLL_MS, askAddress, triggerEnd } from "./verify.mjs";

const STEPS = ["merge", "preview", "production"];
const RETRY_MS = 60_000;
/** How often a card waiting on a question is read again, to see whether it was cancelled. */
const LOOK_MS = 60_000;
/** A revert somebody said yes to waits this long for the base branch's checks. */
const REVERT_WAIT_MS = 30 * 60_000;
/** How often a branch brought up to date is looked at, and how soon after the update its checks are taken to have all started. */
export const RECHECK_MS = 60_000;
/** How long GitHub may still show the head from before an update on the pull request. */
const LAG_MS = 5 * 60_000;
/** How long a check that reported at the handoff has to show up again, where the base requires none by name. */
export const CHECKS_GRACE_MS = 10 * 60_000;
/** A turn with nothing new from its checks for this long, or held for `TURN_MS` in all, is given to the next. */
export const IDLE_MS = 30 * 60_000;
export const TURN_MS = 2 * 3600_000;
/** After this many failures in a row, the turn is given to the next too. */
const ERRORS = 5;
/** A base that moves under every update, or a branch that keeps changing: after this many the pull request is left to the person. */
export const MAX_UPDATES = 5;
/** Nothing waits longer than this to be merged: each update of the branch starts it anew, and waiting for a person's answer is none of it. */
export const STUCK_MS = 24 * 3600_000;

/**
 * A refusal GitHub will repeat, as opposed to an outage, a spent limit, a token somebody can renew (401) or a base branch that moved between
 * the check and the merge (two merges close together, which this service can cause itself).
 */
const isFinal = (error) => error.kind === "permanent" || (error.status >= 400 && error.status < 500 && error.status !== 401 && error.status !== 429 && !/rate limit|base branch was modified/i.test(error.message));

/**
 * @param {object} deps
 * @param {ReturnType<typeof import("./store.mjs").createStore>} deps.store
 * @param {ReturnType<typeof import("./board.mjs").createBoard>} deps.board
 * @param {object[]} deps.projects - `code.projects`.
 * @param {(project: object) => ReturnType<typeof import("./github.mjs").createGitHub>} deps.github
 * @param {ReturnType<typeof import("./handoff.mjs").createHandoffGate>} deps.gate
 * @param {Pick<ReturnType<typeof import("../escalation/gate-store.mjs").createGateBroker>, "create" | "list">} deps.questions
 * @param {ReturnType<typeof import("./askee.mjs").createAskee>} deps.askee
 * @param {ReturnType<typeof import("../../render/chat-strings.mjs").chatStrings>["code"]} deps.strings - the person's: what they are asked.
 * @param {(card: object) => ReturnType<typeof import("../../render/chat-strings.mjs").chatStrings>["code"]} deps.place - the card's: what is written there.
 * @param {(installation: string) => { readCard: (id: string) => Promise<{ canceled: boolean }> }} deps.tracker
 * @param {(notice: { from: string, text: string }, person?: string) => void} [deps.notify] - to the person's devices.
 * @param {(key: string, gate: string, text: string) => Promise<boolean>} deps.correct - sends a card back to its run with what the person wants changed (`rounds.mjs`).
 * @param {(key: string, news: object) => Promise<boolean>} deps.back - a round for what keeps the merge from being made; false where none starts now.
 * @param {object} [deps.fetching] - test hooks of the web reader, for the address a release is checked at.
 */
export function createDelivery({ place, store, board, projects, github, gate, questions, askee, strings, words = notificationsIn("en"), tracker, correct, back, notify = () => {}, fetching, now = Date.now, log = () => {} }) {
  const projectOf = (id) => projects.find((project) => project.id === id);
  /** What is written where the card is: its comments, and the words its run is told. */
  const on = (key) => place(store.state.cards[key]);

  /** Changes a card's delivery and, with `say`, owes the tracker a comment about it, in one write. */
  const record = (key, change, say) =>
    store.update((state) => {
      const card = state.cards[key];
      if (say) add(state, { key: `${key}/${card.run}/delivery/${say.about}`, installation: card.installation, card: card.id, kind: "comment", body: say.body }, now());
      change(card.delivery, card, state);
    });
  const next = (key, step, say, preview) =>
    record(
      key,
      (delivery, card, state) => {
        if (preview) delivery.preview = preview;
        const following = STEPS[STEPS.indexOf(step) + 1];
        if (following) {
          delivery.step = following;
          delete delivery.question;
          delete delivery.since;
          delete delivery.verify;
        } else {
          endCard(state, key, now());
        }
      },
      say,
    );
  const stop = (key, say) => record(key, (_delivery, _card, state) => endCard(state, key, now()), say);
  const cancelled = async (card) => {
    const of = tracker(card.installation);
    if (!of) throw new TrackerError("permanent", `the tracker installation ${card.installation} is no longer configured`);
    return (await of.readCard(card.id)).canceled;
  };
  /** Ends a delivery whose card was cancelled, and takes its question off the phone. */
  async function abandon(key, delivery) {
    if (delivery.question) await questions.resolve({ gateId: delivery.question, resolution: strings.no, closed: "withdrawn" }).catch(() => {});
    stop(key, { about: delivery.revert ? "revert-answer" : delivery.step, body: delivery.merged ? on(key).cancelledMerged : on(key).cancelled(delivery.url) });
  }

  /**
   * "yes", "no", `{ gate, text }` for a correction asked, or null while nobody answered. One question per step, found again by its text and
   * change after a crash between asking and writing it down. The first option a gate was made with is its yes, whatever words it was made with.
   */
  async function answer(key, delivery, sentence, needs, about) {
    const { userId, note } = askee.of(store.state.cards[key], needs);
    const question = [`${about.title}\n${sentence}`, note].filter(Boolean).join("\n\n");
    // One that expired said nothing: it is asked again, never read as a no.
    const gates = (await questions.list({})).gates.filter((g) => g.resolution !== EXPIRED_RESOLUTION);
    // Two cards may read the same: only the question about this very change is this delivery's.
    const change = about.links.find((link) => link.type === "change")?.url;
    const same = (g) => g.question === question && Date.parse(g.createdAt) >= delivery.startedAt && g.form?.about?.links.some((link) => link.type === "change" && link.url === change);
    const asked = gates.find(delivery.question ? (g) => g.id === delivery.question : same);
    if (!asked) {
      const options = about.answers.map((each) => each.value);
      const text = about.answers.find((each) => each.text)?.text;
      // The person's words go with the answer that asks for them.
      const requestedSchema = text && {
        type: "object",
        properties: { answer: { type: "string", enum: options }, [text.name]: { type: "string", title: text.label, maxLength: text.maxLength, default: "" } },
        required: ["answer"],
      };
      const { gateId } = await questions.create({ question, options, form: { code: true, about, ...(requestedSchema ? { requestedSchema } : {}) }, ...(userId ? { userId } : {}) });
      record(key, (stored) => (stored.question = gateId));
      return null;
    }
    if (delivery.question !== asked.id) record(key, (stored) => (stored.question = asked.id));
    if (asked.status === "pending") {
      // It has no end of its own: a card cancelled in the tracker takes it away.
      if (now() - (delivery.lookedAt ?? 0) >= LOOK_MS) {
        record(key, (stored) => (stored.lookedAt = now()));
        if (await cancelled(store.state.cards[key])) await abandon(key, store.state.cards[key].delivery);
        else await byHand(key);
      }
      return null;
    }
    const content = asked.answer?.content;
    const said = content?.answer ?? asked.resolution;
    if (said === asked.options[0]) return "yes";
    const text = typeof content?.text === "string" ? content.text.trim() : "";
    // The gate's own words, which another language of the installation may have made since.
    return text && said === asked.form?.about?.answers.find((each) => each.text)?.value ? { gate: asked.id, text } : "no";
  }

  /**
   * A pull request merged or closed by a person leaves nothing to ask. Its question is withdrawn in the write that says what follows: a merge
   * goes on to the merge step, which holds it to the commit that passed the handoff; a closed one ends the delivery.
   */
  async function byHand(key) {
    const { delivery, project } = store.state.cards[key];
    const { revert: opened, step } = delivery;
    const number = opened ? opened.number : step === "merge" ? delivery.number : null;
    if (number === null) return;
    const pull = await github(projectOf(project)).pull(delivery.repo, number);
    if (!pull.merged && !pull.closed) return;
    const withdraw = (state) => (state.withdrawn ??= []).push(delivery.question);
    if (!opened && pull.merged) {
      return store.update((state) => {
        withdraw(state);
        delete state.cards[key].delivery.question;
        state.cards[key].delivery.byHand = true;
      });
    }
    let body = on(key).closedByHand(delivery.url);
    if (opened) body = pull.merged ? on(key).verify.revertedByHand(opened.url) : on(key).verify.revertClosed(opened.url);
    store.update(withdraw);
    stop(key, { about: opened ? "revert-answer" : "merge", body });
  }

  /** Why the merge is asked of a person who was asked before: what a round or a changed branch left on the card. */
  const askedAgain = (card) => card.why ?? (card.delivery.reask ? { code: "changed", yes: true } : null);
  const sayAgain = (why) => {
    const what = strings.again[why.code](why);
    return why.yes ? strings.again.yes(what) : `${what.charAt(0).toUpperCase()}${what.slice(1)}.`;
  };

  /** What a step's question is about, from what the handoff recorded and what the project says happens next. */
  function aboutStep(card, project, kind) {
    const { delivery, change } = card;
    const { preview, production } = project.delivery;
    const words = strings.answers;
    const released = production.mode === "auto" && production.trigger !== "none";
    const deploys = kind === "release" && production.trigger.startsWith("workflow:");
    const state = delivery.preview ?? (preview.trigger === "pr" ? "pull-request" : preview.trigger !== "none" && delivery.step === "merge" ? "after-merge" : null);
    const facts = [...changeFacts(change), { type: "base", branch: delivery.base }];
    const why = (kind === "merge" || kind === "workflows") && askedAgain(card);
    if (why) facts.unshift({ type: "again", ...why });
    if (state) facts.push({ type: "preview", state });
    if (delivery.changesWorkflows) facts.push({ type: "workflows" });
    if (delivery.reviewPending) facts.push({ type: "review-standing" });
    if (deploys) facts.push({ type: "deploys-base", workflow: production.trigger.slice("workflow:".length), branch: delivery.base });
    if (kind === "revert") facts.push({ type: "release-failed", detail: plainText(delivery.revert.said.replace(/https?:\/\/([^/\s]+)\S*/g, "$1"), 500) ?? "-" });
    const merge = [
      { value: words.merge, consequence: released ? "merged-and-released" : "merged" },
      { value: words.noMerge, consequence: "left-open" },
      { value: words.correct, consequence: "new-round", text: { name: "text", label: words.correctField, required: true, maxLength: MAX_ANSWER_TEXT } },
    ];
    const answers = {
      merge,
      workflows: merge,
      preview: [{ value: words.preview, consequence: "preview-made" }, { value: words.noPreview, consequence: "no-preview" }],
      release: [{ value: words.release, consequence: "released" }, { value: words.noRelease, consequence: "not-released" }],
      revert: [{ value: words.merge, consequence: "reverted" }, { value: words.noMerge, consequence: "revert-left-open" }],
    }[kind];
    return makeAbout({
      kind,
      title: titleOf(card),
      summary: change?.summary,
      card: refOf(card),
      facts,
      links: [
        ["change", kind === "revert" ? delivery.revert.url : delivery.url],
        ["card", change?.url],
        ["preview", delivery.preview === "ready" ? preview.verify?.check : undefined],
      ],
      answers,
    });
  }

  const later = (key, after) => record(key, (stored) => (stored.notBefore = now() + after));
  const moved = (key) => Object.assign(new Error(on(key).moved), { status: 409 });
  /** A push that names the card; why is on the card. */
  function push(key, kind) {
    const { title, person } = store.state.cards[key];
    notify(words.codeNotice({ kind, subject: title }), person);
  }
  /** Ends the delivery with its pull request open, and says why on the card and to the person. */
  function leave(key, body) {
    stop(key, { about: "merge", body });
    push(key, "stopped");
  }
  /** Writes down the commit that was merged. */
  function recordMerged(key, merged) {
    record(key, (stored) => (stored.merged = merged));
    // Where a merge moves no card by itself (an issue of GitHub), the service closes it.
    store.update((state) => {
      const card = state.cards[key];
      if (tracker(card.installation)?.closesOnMerge) add(state, { key: `${key}/${card.run}/close`, installation: card.installation, card: card.id, kind: "state" }, now());
    });
  }
  /**
   * The person pressed Stop (`board.stop`): nothing is merged from here on. Answers whether they had. GitHub is asked before "not merged" is
   * said: a merge already on its way, or one of a life cut short, is too late to stop.
   */
  async function halted(key) {
    const card = store.state.cards[key];
    const { delivery } = card;
    if (!delivery.stop) return false;
    let { merged } = delivery;
    if (!merged) {
      const pull = await github(projectOf(card.project)).pull(delivery.repo, delivery.number);
      if (pull.merged) recordMerged(key, (merged = pull.mergeSha));
    }
    stop(key, { about: "stopped", body: merged ? on(key).stoppedMerged(delivery.url) : on(key).stoppedMerge(delivery.url) });
    return true;
  }
  /**
   * A delivery that did not merge in `STUCK_MS` ends, whatever kept it: a wait, or an error that never cleared. Answers false where GitHub
   * says it was merged after all, which the merge step then goes on with.
   */
  async function expired(key, project) {
    const { delivery } = store.state.cards[key];
    const pull = await github(project).pull(delivery.repo, delivery.number).catch(() => null);
    if (pull?.merged) return false;
    if (delivery.question) await questions.resolve({ gateId: delivery.question, resolution: strings.no, closed: "withdrawn" }).catch(() => {});
    leave(key, delivery.stop ? on(key).stoppedMerge(delivery.url) : on(key).stuck(delivery.url));
    return true;
  }
  /** Starts the clock of `STUCK_MS` where it is not running. */
  const clock = (key) => {
    if (store.state.cards[key].delivery.clock === undefined) record(key, (stored) => (stored.clock = now()));
  };
  /** What passed cannot be merged as it is: back to the run, or where no round starts now, left open. */
  async function sendBack(key, news, body) {
    record(key, (delivery) => (delivery.sentBack = body));
    const reviewAsked = store.state.cards[key].delivery.reviewPending;
    if (!(await back(key, { ...news, reviewAsked })) && store.state.cards[key]?.state === "delivering" && !(await halted(key))) leave(key, body);
  }

  /**
   * Whether this delivery holds its repository's turn, or takes it now: one at a time brings its branch up to date and merges, in the order
   * they first asked. A card back with its run only to check its branch keeps the turn for a while (`card.hold`).
   */
  function takeTurn(key) {
    const { delivery } = store.state.cards[key];
    if (delivery.turn) return true;
    const queuedAt = delivery.queuedAt ?? now();
    const repo = delivery.repo.toLowerCase();
    const ahead = Object.entries(store.state.cards).some(([other, card]) => {
      if (other === key) return false;
      if (card.hold) return card.hold.repo === repo && card.hold.until > now() && (card.state === "queued" || card.state === "claimed");
      const theirs = card.state === "delivering" && card.delivery.step === "merge" ? card.delivery : null;
      // One that waits for an answer waits for nobody's merge.
      return theirs?.repo.toLowerCase() === repo && !theirs.question && (theirs.turn || theirs.queuedAt < queuedAt);
    });
    record(key, (stored) => {
      stored.queuedAt = queuedAt;
      if (ahead) stored.notBefore = now() + RECHECK_MS;
      else Object.assign(stored, { turn: true, turnAt: now(), movedAt: now() });
    });
    return !ahead;
  }

  /** Gives the turn to the next, and waits behind it. The person is told once. */
  function requeue(key, names) {
    const { delivery } = store.state.cards[key];
    const { told } = delivery;
    const body = on(key).requeued(delivery.url, names.join(", "));
    record(
      key,
      (stored) => {
        delete stored.turn;
        Object.assign(stored, { queuedAt: now(), errors: 0, notBefore: now() + RECHECK_MS, told: true });
      },
      told ? undefined : { about: "requeued", body },
    );
    if (!told) push(key, "notMerged");
  }

  /** Waits for the checks under the turn, which is given up when nothing moves for long: a check that is running moves. Answers false. */
  function waiting(key, names, signature, running) {
    if (running || (signature !== undefined && signature !== store.state.cards[key].delivery.signature)) record(key, (delivery) => Object.assign(delivery, { signature, movedAt: now() }));
    const { delivery } = store.state.cards[key];
    if (now() - delivery.movedAt >= IDLE_MS || now() - delivery.turnAt >= TURN_MS) requeue(key, names);
    else later(key, RECHECK_MS);
    return false;
  }

  /** What GitHub says of `head` now, its checks and what stands against it: null while it still shows something else. */
  async function seen(api, card, delivery, head) {
    const { head: at, pull } = await api.facts(delivery.repo, card.branch, delivery.base);
    // GitHub shows a push on the pull request a moment after it has it.
    if (at !== head || pull?.head !== head) return null;
    const watch = await api.watch(delivery.repo, delivery.number);
    // A review or a thread that was not there when the person said yes, or at the handoff where nobody was asked.
    const objected = objections(watch).some((id) => !(delivery.standing ?? []).includes(id));
    return { pull, watch, objected };
  }

  /**
   * Which checks are still to come, or null where none is, and which failed. Waited for by name: what the base requires, where it names any;
   * else what reported at the handoff and runs on a push, for `CHECKS_GRACE_MS`. Where the handoff had checks, none at all is never enough.
   */
  function read(project, delivery, pull, since) {
    const reported = new Set(pull.checks.map((check) => check.name));
    let awaited = pull.required;
    if (!awaited.length) awaited = now() - since < CHECKS_GRACE_MS ? (delivery.checks ?? []) : [];
    const running = [...pull.checks.filter((check) => check.state === "pending").map((check) => check.name), ...awaited.filter((name) => !reported.has(name))];
    const silent = !pull.checks.length && (delivery.hadChecks || project.ci);
    return { running: running.length || silent ? running : null, failed: pull.checks.some((check) => check.state === "failure") };
  }

  /** A round with the checks that failed and their logs. */
  function sendFailed(key, watch, head, delivery) {
    const words = on(key).rounds;
    const failed = watch.checks.filter((check) => check.failed);
    const names = failed.map((check) => check.name).join(", ");
    const merged = Boolean(delivery.updated);
    const parts = [...(merged ? [{ text: words.updatedBranch(delivery.base) }] : []), ...failed.map((check) => ({ check, text: merged ? words.failedUpdated(check.name, delivery.base) : words.failedCheck(check.name) }))];
    return sendBack(key, { seen: failed.map((check) => `check:${head}:${check.name}`), parts, why: [merged ? ["whyUpdated", names, delivery.base] : ["whyChecks", names]], again: { code: "checks" } }, on(key).notMergedChecks(delivery.url, delivery.base));
  }

  /** The head is one no yes covers: it is held to what a handoff is held to before anything (`settle`). */
  function changed(key, head) {
    const { delivery } = store.state.cards[key];
    const times = (delivery.changes ?? 0) + 1;
    if (times > MAX_UPDATES) return leave(key, on(key).keepsChanging(delivery.url));
    record(
      key,
      (stored, held) => {
        if (stored.yes) {
          stored.reask = true;
          held.why = { code: "changed", yes: true };
        }
        Object.assign(stored, { changed: { head, at: now() }, changes: times, clock: now() });
        // The reviews the handoff was made with stand; the threads are judged again.
        if (stored.standing) stored.standing = stored.standing.filter((id) => id.startsWith("review:"));
        for (const field of ["yes", "updated", "previous", "turn", "queuedAt", "sentBack", "told", "question"]) delete stored[field];
      },
      { about: `changed-${times}`, body: on(key).changed(delivery.url) },
    );
  }

  /**
   * A branch that changed after the handoff, or after the yes: the run checks it where only the run's machine can (the project's own checks
   * and proofs); else GitHub's conditions are waited for, and it goes on as a handoff of that commit, asked again where a person had said yes.
   */
  async function settle(key, card, project) {
    const { delivery } = card;
    const { repo, number, base, url } = delivery;
    const api = github(project);
    if (await cancelled(card)) return abandon(key, delivery);
    const pull = await api.pull(repo, number);
    if (pull.merged || pull.base !== base) throw moved(key);
    if (pull.closed) return stop(key, { about: "merge", body: on(key).closedByHand(url) });
    const { head } = delivery.changed;
    if (pull.head !== head) return changed(key, pull.head);
    if (project.checks.length || project.proofs.ui) {
      const words = on(key).rounds;
      // Counted with the updates: somebody who keeps pushing does not get a run each time for ever.
      const times = card.updates ?? 0;
      if (times >= MAX_UPDATES) return leave(key, on(key).keepsChanging(url));
      record(key, (_delivery, held) => (held.updates = times + 1));
      return sendBack(key, { seen: [`changed:${head}`], parts: [{ text: words.changedBranch }], why: [["whyChanged"]], again: { code: "changed" }, free: true, reask: delivery.reask }, on(key).notMergedChanged(url));
    }
    const at = await seen(api, card, delivery, head);
    if (!at) return later(key, RECHECK_MS);
    if (at.objected) return leave(key, on(key).objected(url));
    const { running, failed } = read(project, delivery, at.pull, delivery.changed.at);
    if (running) {
      if (!delivery.told && now() - delivery.changed.at >= IDLE_MS) {
        record(key, (stored) => (stored.told = true), { about: "requeued", body: on(key).requeued(url, running.join(", ")) });
        push(key, "notMerged");
      }
      return later(key, RECHECK_MS);
    }
    if (failed) return sendFailed(key, at.watch, head, delivery);
    const checks = await awaitable(api, repo, head, at.pull);
    record(key, (stored) => {
      delete stored.changed;
      delete stored.told;
      Object.assign(stored, { sha: head, checks, hadChecks: at.pull.checks.length > 0, changesWorkflows: at.pull.changesWorkflows, reviewPending: at.pull.changesRequested, startedAt: now() });
      // What follows is the question, and a person's answer is waited for as long as it takes.
      if (stored.reask) delete stored.clock;
    });
  }

  /** The names waited for after an update where the base requires none: those that reported and run on a push. */
  const awaitable = (api, repo, sha, pull) => (!pull.required.length && pull.checks.some((check) => check.suite) ? api.rerunning(repo, sha, pull.checks) : pull.checks.map((check) => check.name));

  /** Brings the branch up to the base, which moved: merged by GitHub, or where the project rebases, by the run. */
  async function catchUp({ key, card, delivery, api, project }, head, drift) {
    const { repo, base, number, url } = delivery;
    const words = on(key).rounds;
    const times = card.updates ?? 0;
    if (times >= MAX_UPDATES) return leave(key, on(key).keepsMoving(url, base));
    if (await halted(key)) return;
    if (project.delivery.method === "rebase") {
      // A merge commit is nothing a rebase can merge: the run rebases, and what it hands off is asked about anew.
      record(key, (_delivery, held) => (held.updates = times + 1));
      return sendBack(key, { seen: [`rebase:${head}:${drift.tip}`], parts: [{ text: words.rebase(base, card.branch) }], why: [["whyRebase", base]], again: { code: "changed" }, free: true, reask: delivery.yes }, on(key).notMergedBase(url, base));
    }
    let made;
    try {
      made = await api.mergeInto(repo, card.branch, drift.tip, `Merge ${base} into ${card.branch}`);
    } catch (error) {
      // A token without the Workflows permission may not write what the base changed there.
      if (isFinal(error) && (/workflow/i.test(error.message) || (await api.bringsWorkflows(repo, drift.fork, drift.tip)))) return leave(key, on(key).needsWorkflows(url, base));
      throw error;
    }
    // The branch took it meanwhile, which the next look reads.
    if (!made) return later(key, RECHECK_MS);
    if (made.conflict) {
      const files = await api.changedByBoth(repo, number, drift.fork, drift.tip);
      return sendBack(key, { seen: [`conflict:${head}:${drift.tip}`], parts: [{ text: words.conflict(base, files) }], why: [["whyConflict", base]], again: { code: "conflict", base } }, on(key).notMergedConflict(url, base));
    }
    // Pushed to meanwhile: the merge sits on something nobody approved.
    if (made.parents[0] !== head || made.parents[1] !== drift.tip) return changed(key, made.sha);
    record(
      key,
      (stored, held) => {
        held.updates = times + 1;
        delete stored.signature;
        Object.assign(stored, { updated: made.sha, previous: head, updatedAt: now(), movedAt: now(), clock: now() });
      },
      { about: `update-${times + 1}-${made.sha.slice(0, 7)}`, body: on(key).updated(base) },
    );
    later(key, RECHECK_MS);
  }

  /** Whether `head`, level with the base, may be merged now; where not, what follows is done. */
  async function ready({ key, card, delivery, api, project }, head) {
    if (delivery.updated && now() - delivery.updatedAt < RECHECK_MS) return waiting(key, []);
    const at = await seen(api, card, delivery, head);
    if (!at) return waiting(key, []);
    if (at.objected) return leave(key, on(key).objected(delivery.url)), false;
    const { running, failed } = read(project, delivery, at.pull, delivery.updatedAt ?? delivery.startedAt);
    if (running) return waiting(key, running, JSON.stringify(at.pull.checks.map((check) => `${check.name}:${check.state}`).sort()), at.pull.checks.some((check) => check.running));
    if (failed) return await sendFailed(key, at.watch, head, delivery), false;
    // With no check on GitHub, the project's own are the run's machine's to run: the run is asked to, and the yes holds for this commit alone.
    if (!project.ci && project.checks.length && delivery.updated) {
      const words = on(key).rounds;
      await sendBack(key, { seen: [`update:${head}`], parts: [{ text: words.updatedBranch(delivery.base) }, { text: words.runChecks }], why: [["whyRunChecks", delivery.base]], again: { code: "changed" }, free: true, approved: delivery.yes ? head : undefined, reask: delivery.yes }, on(key).notMergedChecks(delivery.url, delivery.base));
      return false;
    }
    return true;
  }

  /**
   * Merges what passed the handoff, on top of what the base holds now. Answers the merged commit, or null while it is not merged.
   */
  async function merge(step) {
    const { key, card, delivery, api, project } = step;
    const { repo, number, base, url } = delivery;
    const covered = delivery.updated ?? delivery.sha;
    const pull = await api.pull(repo, number);
    if (pull.base !== base) throw moved(key);
    if (pull.head !== covered) {
      if (pull.head === delivery.previous && now() - delivery.updatedAt < LAG_MS) return later(key, RECHECK_MS), null;
      // Only what passed is released, whoever merged it.
      if (pull.merged) throw moved(key);
      return changed(key, pull.head), null;
    }
    // Merged by an earlier life of this step, or by a person: the commit that was merged is the one to deliver.
    if (pull.merged) return pull.mergeSha;
    if (pull.closed) return stop(key, { about: "merge", body: on(key).closedByHand(url) }), null;
    // Sent back while the rounds were used up, and this life was cut short before the delivery ended: it waits for that answer.
    if (delivery.sentBack && card.pr?.waiting) return leave(key, delivery.sentBack), null;
    if (!takeTurn(key)) return null;
    const drift = await api.drift(repo, base, covered);
    const current = { ...step, card: store.state.cards[key], delivery: store.state.cards[key].delivery };
    if (drift.behind) return (await catchUp(current, covered, drift)), null;
    if (!(await ready(current, covered))) return null;
    if (await halted(key)) return null;
    try {
      return await api.merge(repo, number, covered, project.delivery.method);
    } catch (error) {
      // The base moved between the look and the merge: brought up to date again, not taken for a refusal.
      if (error.status !== 405 || !(await api.drift(repo, base, covered)).behind) throw error;
      return later(key, RECHECK_MS), null;
    }
  }

  const ACTIONS = {
    async merge(step) {
      const { key, delivery } = step;
      const merged = await merge(step);
      if (merged === null) return null;
      recordMerged(key, merged);
      // Stop came while GitHub was merging: nothing more is released.
      return (await halted(key)) ? null : on(key).merged(delivery.url);
    },
    async branch({ key, delivery, api }, name) {
      await api.setBranch(delivery.repo, name, delivery.merged);
      return on(key).branchMoved(name);
    },
    async tag({ key, delivery, api }, pattern) {
      // Named once and kept: a retry on another day tags the same name.
      const name = delivery.tag ?? pattern.replace("{sha}", delivery.merged.slice(0, 7)).replace("{date}", new Date(now()).toISOString().slice(0, 10));
      record(key, (stored) => (stored.tag = name));
      await api.tag(delivery.repo, name, delivery.merged);
      return on(key).tagged(name);
    },
    async workflow({ key, delivery, api }, file) {
      // A dispatch has no name to repeat it under: the time it was first tried says which runs are already its own.
      const since = delivery.since;
      if (!since) record(key, (stored) => (stored.since = new Date(now()).toISOString().replace(/\.\d+Z$/, "Z")));
      if (!(since && (await api.dispatched(delivery.repo, file, delivery.base, since)))) await api.dispatch(delivery.repo, file, delivery.base);
      return on(key).dispatched(file);
    },
  };

  /**
   * Writes the yes to the merge down, with what stood against the pull request then. A "one more round?" still out is moot: the person merges
   * the work as it is.
   */
  async function approved(key, api) {
    const { delivery } = store.state.cards[key];
    const threads = objections(await api.watch(delivery.repo, delivery.number)).filter((id) => id.startsWith("thread:"));
    store.update((state) => {
      const card = state.cards[key];
      // A review newer than the handoff is not what was said yes to, whether or not one stood already.
      Object.assign(card.delivery, { yes: true, standing: [...(card.delivery.standing ?? []), ...threads] });
      // The question is over: the card is no longer waiting for anybody, while its branch may still be brought up to date.
      delete card.delivery.question;
      // Said yes: why it was asked is over.
      delete card.why;
      if (card.pr?.waiting) {
        (state.withdrawn ??= []).push(card.pr.waiting.gate);
        delete card.pr.waiting;
        delete card.pr.asked;
      }
    });
  }

  /** Keeps what was last seen of a release on the card, where `code_status` reads it after the delivery too. */
  const saw = (key, said) => record(key, (_delivery, card) => (card.checked = said));
  /** Waits for the release of this step to be up, then goes on. */
  const startVerify = (key, say) =>
    record(
      key,
      (delivery) => {
        delete delivery.question;
        delivery.verify = { startedAt: now() };
      },
      say,
    );

  /** `say` is a check's outcome, still to be put in words (`verify.mjs`): the card's comment in its place, what a person reads in theirs. */
  function releaseFailed(key, rules, say) {
    const said = say(strings.verify);
    const written = say(on(key).verify);
    saw(key, said);
    const { step } = store.state.cards[key].delivery;
    if (rules.onFail === "notify") {
      const body = on(key).verify.failed[step](written);
      const { person } = store.state.cards[key];
      stop(key, { about: `verify-${step}`, body });
      return notify(words.codeNotice({ kind: "releaseFailed", subject: store.state.cards[key].title }), person);
    }
    record(key, (stored) => (stored.revert = { said }), { about: `verify-${step}`, body: on(key).verify.failed[step](written) });
  }

  async function verify(key, card, project) {
    const { delivery } = card;
    const { step } = delivery;
    const { trigger, verify: rules } = project.delivery[step];
    // The project stopped verifying while this one waited.
    if (!rules) return next(key, step);
    const [kind, target] = trigger.split(/:(.*)/s);
    let { until, released } = delivery.verify;
    if (until === undefined) {
      const end = await triggerEnd({ api: github(project), delivery, kind, target, at: now() });
      if (end.pending) return later(key, POLL_MS);
      if (end.failed) return releaseFailed(key, rules, end.failed);
      until = now() + rules.withinMin * 60_000;
      released = end.released;
      record(key, (stored) => Object.assign(stored.verify, { until, released }));
    }
    const version = rules.version ? (kind === "tag" ? delivery.tag : released.slice(0, 7)) : null;
    const { ok, say } = await askAddress(rules, version, fetching);
    const said = say(strings.verify);
    if (ok) {
      saw(key, said);
      return next(key, step, { about: `verify-${step}`, body: on(key).verify.passed[step](say(on(key).verify)) }, step === "preview" ? "ready" : undefined);
    }
    if (now() >= until) return releaseFailed(key, rules, say);
    saw(key, said);
    later(key, POLL_MS);
  }

  /** Opens the revert of the merge and asks about it. Only a yes merges it. */
  async function revert(key, card, project) {
    const { delivery } = card;
    const api = github(project);
    let opened = delivery.revert;
    if (opened.number === undefined) {
      opened = { ...opened, ...(await api.revert(delivery.repo, delivery.number)) };
      record(key, (stored) => (stored.revert = opened), { about: "revert", body: on(key).verify.opened(opened.url) });
    }
    if (opened.yesAt === undefined) {
      // Merging it releases: that yes is for who may publish.
      const held = store.state.cards[key];
      const said = await answer(key, held.delivery, strings.question.revert(refOf(card)), { publishing: true }, aboutStep(held, project, "revert"));
      if (said === null) return;
      if (said !== "yes") return stop(key, { about: "revert-answer", body: on(key).verify.kept(opened.url) });
      record(key, (stored) => (stored.revert.yesAt = now()));
    }
    if (!(await api.pull(delivery.repo, opened.number)).merged) await api.merge(delivery.repo, opened.number, opened.sha, project.delivery.method);
    stop(key, { about: "revert-answer", body: on(key).verify.reverted(opened.url) });
  }

  /** A refusal of GitHub while a release is verified or reverted: what is told depends on how far it got. */
  async function giveUp(key, error) {
    const { delivery, person } = store.state.cards[key];
    const { question, step, revert: opened } = delivery;
    if (question) await questions.resolve({ gateId: question, resolution: strings.no, closed: "withdrawn" }).catch(() => {});
    let body = on(key).failed[step](error.message);
    if (opened?.number !== undefined) body = on(key).verify.revertFailed(opened.url, error.message);
    else if (opened) body = on(key).verify.noRevert(error.message);
    else if (delivery.verify) body = on(key).verify.unchecked(error.message);
    stop(key, { about: opened ? "revert-answer" : step, body });
    if (opened || delivery.verify) notify(words.codeNotice({ kind: "stopped", subject: store.state.cards[key].title }), person);
  }

  async function advance(key) {
    const card = store.state.cards[key];
    const delivery = card.delivery;
    const { step } = delivery;
    const project = projectOf(card.project);
    if (!project) {
      if (delivery.question) await questions.resolve({ gateId: delivery.question, resolution: strings.no, closed: "withdrawn" }).catch(() => {});
      return stop(key, { about: step, body: on(key).projectGone });
    }
    if (delivery.revert || delivery.verify) {
      try {
        return await (delivery.revert ? revert : verify)(key, card, project);
      } catch (error) {
        log({ level: "warn", msg: "release check failed", card: key, step, error: error.message });
        const yesAt = store.state.cards[key].delivery?.revert?.yesAt;
        // GitHub refuses the merge of a revert until the checks the base requires have run.
        const waiting = error.status === 405 && yesAt !== undefined && now() - yesAt < REVERT_WAIT_MS;
        if (isFinal(error) && !waiting) return giveUp(key, error);
        return later(key, RETRY_MS);
      }
    }
    if (step === "merge" && delivery.clock !== undefined && now() - delivery.clock >= STUCK_MS && (await expired(key, project))) return;
    // A change to workflows or actions could have made its own checks pass: it is never merged without a yes.
    const risky = step === "merge" && Boolean(delivery.changesWorkflows || delivery.reviewPending);
    const configured = step === "merge" ? project.delivery.merge : project.delivery[step].mode;
    // A yes that no longer covers the branch is asked for again.
    const mode = (risky || (step === "merge" && delivery.reask)) && configured === "auto" ? "ask" : configured;
    const [kind, target] = step === "merge" ? ["merge"] : project.delivery[step].trigger.split(/:(.*)/s);
    const verified = step !== "merge" && project.delivery[step].verify;
    // Nothing to do at this step: no trigger, or the preview is the pull request's own. A repository that releases on merge by itself is still checked.
    if (kind === "none" || kind === "pr") return verified && kind === "none" ? startVerify(key) : next(key, step);
    if (mode === "never") return step === "merge" ? stop(key, { about: "merge", body: on(key).leftToMerge(delivery.url) }) : next(key, step, undefined, step === "preview" ? "skipped" : undefined);
    try {
      if (step === "merge" && delivery.stop) {
        if (delivery.question) await questions.resolve({ gateId: delivery.question, resolution: strings.no, closed: "withdrawn" }).catch(() => {});
        clock(key);
        return void (await halted(key));
      }
      if (step === "merge" && delivery.changed) return void (await settle(key, card, project));
      // A yes to the merge is kept: it holds while the branch is brought up to date.
      if (mode === "ask" && !(step === "merge" && (delivery.byHand || delivery.yes))) {
        const name = refOf(card);
        let sentence = strings.question[step](name);
        if (delivery.changesWorkflows && step === "merge") sentence = strings.question.workflows(name);
        else if (risky) sentence = strings.question.reviewed(name);
        else if (step === "production" && kind === "workflow") sentence = strings.question.deploysBase(name, target, delivery.base);
        const why = step === "merge" && askedAgain(card);
        if (why) sentence = `${sayAgain(why)}\n${sentence}`;
        const asked = step === "production" ? "release" : delivery.changesWorkflows && step === "merge" ? "workflows" : step;
        // With production automatic, a yes to any step before it releases: those are for who may publish, as a release is.
        const released = project.delivery.production.mode === "auto" && project.delivery.production.trigger !== "none";
        const said = await answer(key, delivery, sentence, { publishing: released || step === "production" || risky }, aboutStep(card, project, asked));
        if (said === null) {
          if (store.state.cards[key]?.delivery?.clock !== undefined) record(key, (stored) => delete stored.clock);
          return;
        }
        if (said === "no") {
          const say = { about: step, body: on(key).declined[step] };
          return step === "merge" ? stop(key, say) : next(key, step, say, step === "preview" ? "skipped" : undefined);
        }
        // Only the merge offers a correction: the round ends this delivery, and the next handoff asks again.
        if (said !== "yes") {
          if (!(await correct(key, said.gate, said.text))) leave(key, on(key).notCorrected(delivery.url));
          return;
        }
        if (step === "merge") {
          clock(key);
          await approved(key, github(project));
        }
      }
      if (step === "merge") clock(key);
      if (step === "merge" && (await cancelled(card))) return await abandon(key, store.state.cards[key].delivery);
      const body = await ACTIONS[kind]({ key, card: store.state.cards[key], delivery: store.state.cards[key].delivery, api: github(project), project }, target);
      if (step === "merge" && store.state.cards[key]?.delivery?.errors) record(key, (stored) => delete stored.errors);
      // The merge is not made yet, or the delivery went another way.
      if (body === null) return;
      if (verified) startVerify(key, { about: step, body });
      else next(key, step, { about: step, body }, step === "preview" ? "started" : undefined);
    } catch (error) {
      log({ level: "warn", msg: "delivery step failed", card: key, step, error: error.message });
      if (isFinal(error)) {
        const { question } = store.state.cards[key].delivery;
        if (question) await questions.resolve({ gateId: question, resolution: strings.no, closed: "withdrawn" }).catch(() => {});
        stop(key, { about: step, body: on(key).failed[step](error.message) });
        push(key, "stopped");
      } else {
        later(key, RETRY_MS);
        if (step === "merge") failing(key);
      }
    }
  }

  /** A failure that may pass: after several in a row, the repository's other deliveries go first. */
  function failing(key) {
    const { delivery } = store.state.cards[key];
    const errors = (delivery.errors ?? 0) + 1;
    if (errors >= ERRORS && delivery.queuedAt !== undefined) return requeue(key, []);
    record(key, (stored) => (stored.errors = errors));
  }

  return {
    /**
     * A run says it is done. What the gate finds missing goes back to it and the claim stays; a handoff that passes ends the claim and
     * starts the delivery.
     *
     * @param {object} claim - as `board.assign` gave it.
     * @param {object} run - what the runner observed (`handoff.mjs`), and `repo` when the project has several.
     * @param {{ askTitle?: string, askSummary?: string }} [told] - the run's words for the person who is asked, untrusted.
     * @returns {Promise<{ ok: boolean, missing: string[] } | null>} null when the claim is no longer the runner's.
     */
    async handoff(claim, run, told = {}) {
      const card = board.holds(claim);
      if (!card) return null;
      const project = projectOf(card.project);
      const repo = project && (run.repo ? project.repos.find((r) => r.repo === run.repo) : project.repos[0]);
      if (!repo) return { ok: false, missing: ["The card's repository is not one of a project of Vera Code."] };
      const { ok, missing, pull } = await gate.check({ project, repo, branch: card.branch, run, reviewAnswered: card.followUp?.reviewAsked });
      if (!ok) return { ok, missing };
      const read = await cardRead(tracker, card);
      // A yes holds for one handoff: this one only where the service itself had the run check the very commit that was said yes to.
      let carried = {};
      if (card.approved === run.head && !pull.changesRequested) carried = { yes: true };
      else if (card.reask) carried = { reask: true };
      // A run that only checked the branch comes back to its place in the merge queue.
      if (card.hold) carried.queuedAt = card.hold.queuedAt;
      // The reviews that ask for changes now: the question says one stands, and a newer one is not covered by the answer.
      if (pull.changesRequested) carried.standing = objections(await github(project).watch(repo.repo, pull.number)).filter((id) => id.startsWith("review:"));
      const checks = await awaitable(github(project), repo.repo, run.head, pull);
      const handed = board.handOff(claim, { step: "merge", repo: repo.repo, base: repo.branch, number: pull.number, url: pull.url, sha: run.head, checks, hadChecks: pull.checks.length > 0, changesWorkflows: pull.changesWorkflows, reviewPending: pull.changesRequested, startedAt: now(), ...carried }, {
        title: plainText(told.askTitle, TITLE_MAX),
        summary: plainText(told.askSummary, SUMMARY_MAX) ?? firstSentence(card.words?.description ?? read.description),
        files: pull.files,
        additions: pull.additions,
        deletions: pull.deletions,
        passed: pull.checks.filter((check) => check.state === "success").length,
        failed: pull.checks.filter((check) => check.state === "failure").length,
        url: read.url,
      });
      return handed ? { ok, missing } : null;
    },

    /** One step of each card being delivered. */
    async advance() {
      for (const [key, card] of Object.entries(store.state.cards)) {
        if (card.state !== "delivering" || card.delivery.notBefore > now()) continue;
        try {
          await advance(key);
        } catch (error) {
          log({ level: "warn", msg: "delivery not advanced", card: key, error: error.message });
        }
      }
    },
  };
}
