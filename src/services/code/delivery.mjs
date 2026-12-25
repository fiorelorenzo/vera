// What happens to a card whose handoff passed (docs/servers/code.md, "Delivery"): merge, preview and production, each `auto`, `ask` or `never`
// as the project says, done by the service with the project's token. Every step is written down before the next, and every action can be
// repeated: a restart half way finishes the delivery and merges, tags or dispatches nothing twice. A step the project verifies is followed to
// its end (`verify.mjs`), and a release that fails gets its revert opened, merged only on a yes.
//
// A branch whose base has moved is brought up to date and checked again before it is merged ("Merging on top of what is there"), one delivery
// at a time for a repository. `delivery.sha` is what passed the handoff, and the only other commit merged in its place is that one with nothing
// but the base merged into it, which GitHub is asked about and nobody is believed for (`delivery.updated`).
import { MAX_ANSWER_TEXT, plainText } from "../../shared/question.mjs";
import { EXPIRED_RESOLUTION } from "../escalation/gate-store.mjs";
import { SUMMARY_MAX, TITLE_MAX, cardLink, changeFacts, makeAbout, refOf, titleOf } from "./about.mjs";
import { endCard } from "./board.mjs";
import { add } from "./outbox.mjs";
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
/** How long its checks are waited for before the pull request is left to the person. */
export const RECHECK_WAIT_MS = 2 * 3600_000;
/** A base that moves under every update: after this many the pull request is left to the person. */
export const MAX_UPDATES = 5;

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
 * @param {ReturnType<typeof import("../../render/chat-strings.mjs").chatStrings>["code"]} deps.strings
 * @param {(installation: string) => { readCard: (id: string) => Promise<{ canceled: boolean }> }} deps.tracker
 * @param {(text: string, person?: string) => void} [deps.notify] - to the person's devices.
 * @param {(key: string, gate: string, text: string) => Promise<boolean>} deps.correct - sends a card back to its run with what the person wants changed (`rounds.mjs`).
 * @param {(key: string, news: object) => Promise<boolean>} deps.back - a round for what keeps the merge from being made; false where none starts now.
 * @param {object} [deps.fetching] - test hooks of the web reader, for the address a release is checked at.
 */
export function createDelivery({ store, board, projects, github, gate, questions, askee, strings, tracker, correct, back, notify = () => {}, fetching, now = Date.now, log = () => {} }) {
  const projectOf = (id) => projects.find((project) => project.id === id);

  /** Changes a card's delivery and, with `say`, owes the tracker a comment about it, in one write. */
  const record = (key, change, say) =>
    store.update((state) => {
      const card = state.cards[key];
      if (say) add(state, { key: `${key}/${card.run}/delivery/${say.about}`, installation: card.installation, card: card.id, kind: "comment", body: say.body }, now());
      change(card.delivery, card);
    });
  const next = (key, step, say, preview) =>
    record(
      key,
      (delivery, card) => {
        if (preview) delivery.preview = preview;
        const following = STEPS[STEPS.indexOf(step) + 1];
        if (following) {
          delivery.step = following;
          delete delivery.question;
          delete delivery.since;
          delete delivery.verify;
        } else {
          endCard(card, now());
        }
      },
      say,
    );
  const stop = (key, say) => record(key, (_delivery, card) => endCard(card, now()), say);
  const cancelled = async (card) => {
    const of = tracker(card.installation);
    if (!of) throw new TrackerError("permanent", `the tracker installation ${card.installation} is no longer configured`);
    return (await of.readCard(card.id)).canceled;
  };
  /** Ends a delivery whose card was cancelled, and takes its question off the phone. */
  async function abandon(key, delivery) {
    if (delivery.question) await questions.resolve({ gateId: delivery.question, resolution: strings.no }).catch(() => {});
    stop(key, { about: delivery.revert ? "revert-answer" : delivery.step, body: delivery.merged ? strings.cancelledMerged : strings.cancelled(delivery.url) });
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
    let body = strings.closedByHand(delivery.url);
    if (opened) body = pull.merged ? strings.verify.revertedByHand(opened.url) : strings.verify.revertClosed(opened.url);
    store.update(withdraw);
    stop(key, { about: opened ? "revert-answer" : "merge", body });
  }

  /** What a step's question is about, from what the handoff recorded and what the project says happens next. */
  function aboutStep(card, project, kind) {
    const { delivery, change } = card;
    const { preview, production } = project.delivery;
    const words = strings.answers;
    const released = production.mode === "auto" && production.trigger !== "none";
    const deploys = kind === "release" && production.trigger.startsWith("workflow:");
    const state = delivery.preview ?? (preview.trigger === "pr" ? "pull-request" : preview.trigger !== "none" && delivery.step === "merge" ? "after-merge" : null);
    const facts = [...changeFacts(change), { type: "base", branch: delivery.base }];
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
  const moved = () => Object.assign(new Error(strings.moved), { status: 409 });
  /** Ends the delivery with its pull request open, and says why on the card and to the person. */
  function leave(key, body) {
    const { person } = store.state.cards[key];
    stop(key, { about: "merge", body });
    notify(body, person);
  }
  /** What passed cannot be merged as it is: back to the run, or where no round starts now, left open. */
  async function sendBack(key, news, body) {
    const reviewAsked = store.state.cards[key].delivery.reviewPending;
    if (!(await back(key, { ...news, reviewAsked })) && store.state.cards[key]?.state === "delivering") leave(key, body);
  }
  /** Writes down the commit that is now merged in place of the approved one. */
  const adopt = (key, sha, say) =>
    record(
      key,
      (delivery) => {
        delivery.updated = sha;
        delivery.updatedAt = now();
        delivery.updates = (delivery.updates ?? 0) + 1;
      },
      say,
    );
  /** Whether another delivery into the repository is between bringing its branch up to date and its merge. */
  const taken = (key, repo) => Object.entries(store.state.cards).some(([other, card]) => other !== key && card.state === "delivering" && card.delivery.step === "merge" && card.delivery.turn && card.delivery.repo === repo);

  /** Merges the base, which moved, into the branch; a conflict goes back to the run. */
  async function update({ key, card, delivery, api }, head, drift) {
    const { repo, base, number, url } = delivery;
    const times = delivery.updates ?? 0;
    if (times >= MAX_UPDATES) return leave(key, strings.keepsMoving(url, base));
    const made = await api.mergeInto(repo, card.branch, drift.tip, `Merge ${base} into ${card.branch}`);
    // The branch took it meanwhile, which the next look reads.
    if (!made) return later(key, RECHECK_MS);
    if (made.conflict) {
      const words = strings.rounds;
      const files = await api.changedByBoth(repo, number, drift.fork, drift.tip);
      return sendBack(key, { seen: [`conflict:${head}:${drift.tip}`], parts: [{ text: words.conflict(base, files) }], why: words.whyConflict(base) }, strings.notMergedConflict(url, base));
    }
    // Only the base into the very commit that was to be merged: anything else was pushed there meanwhile.
    if (made.parents[0] !== head || made.parents[1] !== drift.tip) throw moved();
    adopt(key, made.sha, { about: `update-${times + 1}`, body: strings.updated(base) });
    later(key, RECHECK_MS);
  }

  /**
   * Whether the branch brought up to date has passed its checks again: those the base requires and those that reported on what passed the
   * handoff. Waits for them; a failure goes back to the run, and checks that never report leave the pull request open.
   */
  async function rechecked({ key, card, delivery, api, project }, head) {
    const { repo, base, number, url } = delivery;
    const waited = now() - delivery.updatedAt;
    const wait = (silent = []) => {
      if (waited < RECHECK_WAIT_MS) later(key, RECHECK_MS);
      else leave(key, strings.checksSilent(url, silent.join(", ")));
      return false;
    };
    if (waited < RECHECK_MS) return wait();
    const { head: at, pull } = await api.facts(repo, card.branch, base);
    // GitHub shows a push on the pull request a moment after it has it.
    if (at !== head || pull?.head !== head) return wait();
    const awaited = [...new Set([...pull.required, ...(delivery.checks ?? [])])].filter((name) => !pull.checks.some((check) => check.name === name));
    const running = [...pull.checks.filter((check) => check.state === "pending").map((check) => check.name), ...awaited];
    if (running.length || (project.ci && !pull.checks.length)) return wait(running);
    const words = strings.rounds;
    if (pull.checks.some((check) => check.state === "failure")) {
      // With the job of each, whose log the round quotes.
      const failed = (await api.watch(repo, number)).checks.filter((check) => check.failed);
      const names = failed.map((check) => check.name).join(", ");
      await sendBack(key, { seen: failed.map((check) => `check:${head}:${check.name}`), parts: [{ text: words.updatedBranch(base) }, ...failed.map((check) => ({ check, text: words.failedUpdated(check.name, base) }))], why: words.whyUpdated(names, base) }, strings.notMergedChecks(url, base));
      return false;
    }
    // With no check on GitHub, the project's own are the run's machine's to run: the run is asked to, and the yes holds for the same commit.
    if (!project.ci && project.checks.length) {
      record(key, (stored, held) => {
        if (stored.yes && held.pr) held.pr.approved = head;
      });
      await sendBack(key, { seen: [`update:${head}`], parts: [{ text: words.updatedBranch(base) }, { text: words.runChecks }], why: words.whyRunChecks(base) }, strings.notMergedChecks(url, base));
      return false;
    }
    return true;
  }

  /**
   * Merges what passed the handoff, on top of what the base holds now. Answers what to say once it is merged, or null while it is not.
   */
  async function merge(step) {
    const { key, card, delivery, api, project } = step;
    const { repo, number, base, url } = delivery;
    let head = delivery.updated ?? delivery.sha;
    const pull = await api.pull(repo, number);
    if (pull.base !== base) throw moved();
    // Only what passed the handoff is delivered, whoever merged it: that commit, or that one with the base merged in and nothing else, which
    // an update of an earlier life of this step made, or a person asked GitHub for.
    if (pull.head !== head) {
      if (!(await api.isUpdate(repo, pull.head, head, base))) throw moved();
      head = pull.head;
      adopt(key, head);
    }
    // Merged by an earlier life of this step, or by a person: the commit that was merged is the one to deliver.
    if (pull.merged) return pull.mergeSha;
    if (pull.closed) return stop(key, { about: "merge", body: strings.closedByHand(url) }), null;
    // Sent back while the rounds were used up, and this life was cut short before the delivery ended: it waits for that answer.
    if (card.pr?.waiting) return leave(key, strings.notMergedChecks(url, base)), null;
    if (taken(key, repo)) return later(key, RECHECK_MS), null;
    if (!delivery.turn) record(key, (stored) => (stored.turn = true));
    const drift = await api.drift(repo, base, head);
    const current = { ...step, delivery: store.state.cards[key].delivery };
    if (drift.behind) return (await update(current, head, drift)), null;
    if (current.delivery.updated && !(await rechecked(current, head))) return null;
    try {
      return await api.merge(repo, number, head, project.delivery.method);
    } catch (error) {
      // The base moved between the look and the merge: brought up to date again, not taken for a refusal.
      if (error.status !== 405 || !(await api.drift(repo, base, head)).behind) throw error;
      return later(key, RECHECK_MS), null;
    }
  }

  const ACTIONS = {
    async merge(step) {
      const { key, delivery } = step;
      const merged = await merge(step);
      if (merged === null) return null;
      record(key, (stored) => (stored.merged = merged));
      // Where a merge moves no card by itself (an issue of GitHub), the service closes it.
      store.update((state) => {
        const card = state.cards[key];
        if (tracker(card.installation)?.closesOnMerge) add(state, { key: `${key}/${card.run}/close`, installation: card.installation, card: card.id, kind: "state" }, now());
      });
      return strings.merged(delivery.url);
    },
    async branch({ delivery, api }, name) {
      await api.setBranch(delivery.repo, name, delivery.merged);
      return strings.branchMoved(name);
    },
    async tag({ key, delivery, api }, pattern) {
      // Named once and kept: a retry on another day tags the same name.
      const name = delivery.tag ?? pattern.replace("{sha}", delivery.merged.slice(0, 7)).replace("{date}", new Date(now()).toISOString().slice(0, 10));
      record(key, (stored) => (stored.tag = name));
      await api.tag(delivery.repo, name, delivery.merged);
      return strings.tagged(name);
    },
    async workflow({ key, delivery, api }, file) {
      // A dispatch has no name to repeat it under: the time it was first tried says which runs are already its own.
      const since = delivery.since;
      if (!since) record(key, (stored) => (stored.since = new Date(now()).toISOString().replace(/\.\d+Z$/, "Z")));
      if (!(since && (await api.dispatched(delivery.repo, file, delivery.base, since)))) await api.dispatch(delivery.repo, file, delivery.base);
      return strings.dispatched(file);
    },
  };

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

  function releaseFailed(key, rules, said) {
    saw(key, said);
    const { step } = store.state.cards[key].delivery;
    if (rules.onFail === "notify") {
      const body = strings.verify.failed[step](said);
      const { person } = store.state.cards[key];
      stop(key, { about: `verify-${step}`, body });
      return notify(body, person);
    }
    record(key, (stored) => (stored.revert = { said }), { about: `verify-${step}`, body: strings.verify.failed[step](said) });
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
      const end = await triggerEnd({ api: github(project), delivery, kind, target, strings: strings.verify, at: now() });
      if (end.pending) return later(key, POLL_MS);
      if (end.failed) return releaseFailed(key, rules, end.failed);
      until = now() + rules.withinMin * 60_000;
      released = end.released;
      record(key, (stored) => Object.assign(stored.verify, { until, released }));
    }
    const version = rules.version ? (kind === "tag" ? delivery.tag : released.slice(0, 7)) : null;
    const { ok, said } = await askAddress(rules, version, strings.verify, fetching);
    if (ok) {
      saw(key, said);
      return next(key, step, { about: `verify-${step}`, body: strings.verify.passed[step](said) }, step === "preview" ? "ready" : undefined);
    }
    if (now() >= until) return releaseFailed(key, rules, said);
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
      record(key, (stored) => (stored.revert = opened), { about: "revert", body: strings.verify.opened(opened.url) });
    }
    if (opened.yesAt === undefined) {
      // Merging it releases: that yes is for who may publish.
      const held = store.state.cards[key];
      const said = await answer(key, held.delivery, strings.question.revert(refOf(card)), { publishing: true }, aboutStep(held, project, "revert"));
      if (said === null) return;
      if (said !== "yes") return stop(key, { about: "revert-answer", body: strings.verify.kept(opened.url) });
      record(key, (stored) => (stored.revert.yesAt = now()));
    }
    if (!(await api.pull(delivery.repo, opened.number)).merged) await api.merge(delivery.repo, opened.number, opened.sha, project.delivery.method);
    stop(key, { about: "revert-answer", body: strings.verify.reverted(opened.url) });
  }

  /** A refusal of GitHub while a release is verified or reverted: what is told depends on how far it got. */
  async function giveUp(key, error) {
    const { delivery, person } = store.state.cards[key];
    const { question, step, revert: opened } = delivery;
    if (question) await questions.resolve({ gateId: question, resolution: strings.no }).catch(() => {});
    let body = strings.failed[step](error.message);
    if (opened?.number !== undefined) body = strings.verify.revertFailed(opened.url, error.message);
    else if (opened) body = strings.verify.noRevert(error.message);
    else if (delivery.verify) body = strings.verify.unchecked(error.message);
    stop(key, { about: opened ? "revert-answer" : step, body });
    if (opened || delivery.verify) notify(body, person);
  }

  async function advance(key) {
    const card = store.state.cards[key];
    const delivery = card.delivery;
    const { step } = delivery;
    const project = projectOf(card.project);
    if (!project) {
      if (delivery.question) await questions.resolve({ gateId: delivery.question, resolution: strings.no }).catch(() => {});
      return stop(key, { about: step, body: strings.projectGone });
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
    // A change to workflows or actions could have made its own checks pass: it is never merged without a yes.
    const risky = step === "merge" && Boolean(delivery.changesWorkflows || delivery.reviewPending);
    const configured = step === "merge" ? project.delivery.merge : project.delivery[step].mode;
    const mode = risky && configured === "auto" ? "ask" : configured;
    const [kind, target] = step === "merge" ? ["merge"] : project.delivery[step].trigger.split(/:(.*)/s);
    const verified = step !== "merge" && project.delivery[step].verify;
    // Nothing to do at this step: no trigger, or the preview is the pull request's own. A repository that releases on merge by itself is still checked.
    if (kind === "none" || kind === "pr") return verified && kind === "none" ? startVerify(key) : next(key, step);
    if (mode === "never") return step === "merge" ? stop(key, { about: "merge", body: strings.leftToMerge(delivery.url) }) : next(key, step, undefined, step === "preview" ? "skipped" : undefined);
    try {
      // A yes to the merge is kept: it holds while the branch is brought up to date.
      if (mode === "ask" && !(step === "merge" && (delivery.byHand || delivery.yes))) {
        const name = refOf(card);
        let sentence = strings.question[step](name);
        if (delivery.changesWorkflows && step === "merge") sentence = strings.question.workflows(name);
        else if (risky) sentence = strings.question.reviewed(name);
        else if (step === "production" && kind === "workflow") sentence = strings.question.deploysBase(name, target, delivery.base);
        const asked = step === "production" ? "release" : delivery.changesWorkflows && step === "merge" ? "workflows" : step;
        // With production automatic, a yes to any step before it releases: those are for who may publish, as a release is.
        const released = project.delivery.production.mode === "auto" && project.delivery.production.trigger !== "none";
        const said = await answer(key, delivery, sentence, { publishing: released || step === "production" || risky }, aboutStep(card, project, asked));
        if (said === null) return;
        if (said === "no") {
          const say = { about: step, body: strings.declined[step] };
          return step === "merge" ? stop(key, say) : next(key, step, say, step === "preview" ? "skipped" : undefined);
        }
        // Only the merge offers a correction: the round ends this delivery, and the next handoff asks again.
        if (said !== "yes") {
          if (!(await correct(key, said.gate, said.text))) stop(key, { about: "merge", body: strings.notCorrected(delivery.url) });
          return;
        }
        // The question is over: the card is no longer waiting for anybody, while its branch may still be brought up to date.
        if (step === "merge")
          record(key, (stored) => {
            stored.yes = true;
            delete stored.question;
          });
      }
      if (step === "merge" && (await cancelled(card))) return await abandon(key, store.state.cards[key].delivery);
      const body = await ACTIONS[kind]({ key, card: store.state.cards[key], delivery: store.state.cards[key].delivery, api: github(project), project }, target);
      // The merge is not made yet, or the delivery went another way.
      if (body === null) return;
      if (verified) startVerify(key, { about: step, body });
      else next(key, step, { about: step, body }, step === "preview" ? "started" : undefined);
    } catch (error) {
      log({ level: "warn", msg: "delivery step failed", card: key, step, error: error.message });
      if (isFinal(error)) {
        const { question } = store.state.cards[key].delivery;
        if (question) await questions.resolve({ gateId: question, resolution: strings.no }).catch(() => {});
        stop(key, { about: step, body: strings.failed[step](error.message) });
      } else later(key, RETRY_MS);
    }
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
      const url = await cardLink(tracker, card);
      // A yes given to the very commit, which the service made and only had the run check, holds.
      const yes = card.pr?.approved === run.head ? { yes: true } : {};
      const handed = board.handOff(claim, { step: "merge", repo: repo.repo, base: repo.branch, number: pull.number, url: pull.url, sha: run.head, checks: pull.checks.map((check) => check.name), changesWorkflows: pull.changesWorkflows, reviewPending: pull.changesRequested, startedAt: now(), ...yes }, {
        title: plainText(told.askTitle, TITLE_MAX),
        summary: plainText(told.askSummary, SUMMARY_MAX),
        files: pull.files,
        additions: pull.additions,
        deletions: pull.deletions,
        passed: pull.checks.filter((check) => check.state === "success").length,
        failed: pull.checks.filter((check) => check.state === "failure").length,
        url,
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
