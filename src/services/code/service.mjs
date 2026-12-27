// What the code service does between two requests: queue again what a lost runner held, deliver what passed its handoff, send what the tracker is owed, and archive near a
// plan's cap. `server.mjs` runs it on a timer.
import { join } from "node:path";
import { chatStrings } from "../../render/chat-strings.mjs";
import { archiveClosed } from "./archive.mjs";
import { createAskee } from "./askee.mjs";
import { RUNNER_OFFLINE_MS, createBoard } from "./board.mjs";
import { createDelivery } from "./delivery.mjs";
import { createFiled } from "./filed.mjs";
import { notificationsIn } from "../notify/notifications.mjs";
import { JIRA_NOTICES } from "./jira.mjs";
import { createFindings } from "./findings.mjs";
import { createHeadApi } from "./head-api.mjs";
import { createReady } from "./ready.mjs";
import { createRounds } from "./rounds.mjs";
import { find } from "./status.mjs";
import { createHandoffGate } from "./handoff.mjs";
import { createJiraIntake } from "./jira-intake.mjs";
import { createJobs } from "./job.mjs";
import { createLanguages } from "./language.mjs";
import { createLinearIntake } from "./linear-intake.mjs";
import { createOldPlans } from "./old-plans.mjs";
import { createOutbox } from "./outbox.mjs";
import { createRunTools } from "./run-tools.mjs";
import { createRunnerApi } from "./runner-api.mjs";
import { createStore } from "./store.mjs";
import { codeRemaining, eraseCodePerson, holdPerson } from "./erase.mjs";
import { codeExporters } from "./export.mjs";

const ARCHIVE_EVERY_MS = 3600_000;
const TOKEN_CHECK_EVERY_MS = 2 * 60_000;
/** How soon a tracker that did not answer is asked again: one lost packet is not news. */
const RECHECK_MS = 30_000;

/**
 * @param {{ stateDir: string, installations: { id: string, delegators?: object[], archiveDone?: { at: number, downTo: number } }[], trackers: Map<string, object>, projects?: object[], limits?: object, github?: (project: object) => object, questions?: object, strings?: object, artifactExists?: (id: string) => Promise<boolean>, webhookSecret?: (installation: string) => string, now?: () => number, log?: (event: object) => void }} args
 *   `trackers` holds one adapter per installation id (`tracker.mjs`); `github`, `questions` (the gate store) and `strings` are what delivery needs.
 *   `webhookSecret` gives the signing secret of an installation's webhook.
 */
export function createCodeService({ appUrl, stateDir, installations, trackers, owner, projects = [], limits, github, questions, strings, words = notificationsIn("en"), artifactExists, webhookSecret, agent, images, architectures, app, notify, zone, userIdOf, mayPublish, fetching, now = Date.now, log = () => {} }) {
  const store = createStore(join(stateDir, "board.json"));
  const tracker = (id) => trackers.get(id);
  const languages = createLanguages({ store, projects, tracker, now });
  /** The phrasebook of the place a card is in: what is written there. What a person is asked or told is in `strings`, theirs. */
  const place = (card) => chatStrings(languages.of(card)).code;
  // The board asks it what became of a ready card, and it offers the board new ones.
  let ready;
  const board = createBoard({ place, store, tracker, projects, limits, architectures, owner, strings: strings?.waits, ready: { keeps: (card, fresh) => ready.keeps(card, fresh), seen: (key, fresh) => ready.seen(key, fresh), take: (key) => ready.take(key), look: () => ready.look() }, now, log });
  ready = createReady({ place, languages, store, board, tracker, installations, projects, owner, now, log });
  const askee = createAskee({ store, installations, owner, userIdOf, mayPublish, why: (who) => strings.question.forOwner(who) });
  const outbox = createOutbox({ store, tracker, now, log });
  const delivery = createDelivery({ place, store, board, projects, github, gate: createHandoffGate({ github, artifactExists }), questions, askee, strings, words, tracker, correct: (key, gate, text) => rounds.correct(key, gate, text), back: (key, news) => rounds.back(key, news), notify: (notice, person) => notify?.(notice, person, person ? askee.userOf(person) : null), fetching, now, log });
  const tools = createRunTools({ place, languages, appUrl, installations, owner, store, board, handoff: delivery.handoff, tracker, questions, askee, strings, now });
  const intake = createLinearIntake({ languages, questions, store, board, tracker, secretOf: webhookSecret, installations: installations.filter((each) => each.tracker !== "jira"), projects, owner, reply: (key, id, text) => rounds.reply(key, id, text), rework: (key) => rounds.rework(key), ready, flush: () => outbox.flush(), now, log });
  const findings = createFindings({ place, store, board, projects, installations, tracker, questions, askee, strings, filed: (card) => filed.add(card), now, log });
  const filed = createFiled({ store, words, notify: (notice, person) => notify(notice, person, person ? askee.userOf(person) : null), owner, zone, now });
  const rounds = createRounds({ place, store, board, projects, github, tracker, questions, askee, strings, now, log });
  const jira = createJiraIntake({ languages, owner, store, board, tracker, installations, projects, questions, reply: (key, id, text) => rounds.reply(key, id, text), rework: (key) => rounds.rework(key), tellOwner: (tell, subject) => notify(words.codeNotice({ kind: JIRA_NOTICES[tell], subject }), undefined), now, log });
  const jobs = createJobs({ languages, board, projects, agent, images, tracker, app, language: strings?.languageName, log });
  const oldPlans = createOldPlans({ store, tracker, projects, questions, failed: ({ title, person }) => notify?.(words.codeNotice({ kind: "planFailed", subject: title }), person, askee.userOf(person)), now, log });
  let archiveAt = 0;
  let checkAt = 0;
  /** What the last check of each installation's token said. */
  const checked = new Map();
  async function checkTrackers() {
    for (const { id } of installations) {
      try {
        await tracker(id).check();
        checked.delete(id);
        // The token works again, so the writes it was refused for are sent without waiting.
        if (store.state.trackers[id]?.problem === "auth") store.update((state) => delete state.trackers[id]);
      } catch (error) {
        // A spent budget passes on its own.
        if (error.kind === "rate-limited") checked.delete(id);
        else checked.set(id, { problem: error.kind === "auth" ? "auth" : "unreachable", error: error.message, times: (checked.get(id)?.times ?? 0) + 1 });
      }
    }
  }
  /** Why the service cannot do its work, if it cannot: the last tick that threw, or a state file that does not take a write. */
  let failing = null;
  let unwritable = null;

  return {
    store,
    board,
    /** What Linear's webhook says (`linear-intake.mjs`). */
    intake,
    handoff: delivery.handoff,
    /** What a run asks while it works (`run-tools.mjs`); the runner calls it under its claim. */
    tools,
    /** A person being erased (`erase.mjs`): no card is taken for them while it runs. */
    erase: (person) => {
      holdPerson({ store }, person);
      return eraseCodePerson({ store }, person);
    },
    eraseRemaining: (person) => codeRemaining({ store }, person),
    /** The erasure is over, or taken back. */
    eraseOver: (person) => holdPerson({ store }, person, { release: true }),
    /** A person's export of what this service holds of them (`export.mjs`). */
    exporters: codeExporters({ store }),
    /** What the head asks for a person (`head-api.mjs`), and what a voice reads and proposes in their name (`mcp.mjs`). */
    head: createHeadApi({ place, store, board, filed, tracker, owner, administers: mayPublish, now }),
    filed,
    find: ({ email, card }) => find({ board: store.state, email, owner, card, now: now() })?.told ?? null,
    async ticket({ email, card }) {
      const found = find({ board: store.state, email, owner, card, now: now() });
      if (!found) return null;
      const held = store.state.cards[found.key];
      return tracker(held.installation).describeCard(held.id);
    },
    /** What a run finds beside its card (`findings.mjs`). */
    findings,
    /** What brings a card back after its handoff (`rounds.mjs`). */
    rounds,
    /** What the runners ask, through the head (`runner-api.mjs`). */
    runners: createRunnerApi({ board, tools, findings, jobs, owner }),
    /** What the head's model route asks about a run's token: who the run is for, on which machine, and how its project pays. */
    runs: {
      /** With `model`, one call of the run is counted: `{ spent: true }` when it may make no more. */
      of(token, model) {
        const run = board.runOf(token);
        if (!run) return null;
        if (model !== undefined && !board.countCall(token, model)) return { spent: true };
        return { ...run, pays: projects.find((p) => p.id === run.project)?.pays ?? null };
      },
      limit: (token, model, resetAt) => board.park(token, model, resetAt),
      /** The key a run leases to push (`job.mjs`). */
      lease: jobs.lease,
    },
    /** What `doctor` and the installation's own check read: whether each tracker answers its token, and each runner its heartbeat. */
    status() {
      const at = now();
      return {
        error: unwritable ?? failing,
        trackers: installations.map(({ id }) => {
          const owed = store.state.trackers[id];
          const seen = checked.get(id);
          // A refused token is certain; a tracker that did not answer is reported when it did not answer twice.
          const problem = (seen && (seen.problem === "auth" || seen.times > 1) ? seen : null) ?? (owed?.problem === "auth" ? owed : null);
          return { id, ok: !problem, ...(problem ? { problem: problem.problem, error: problem.error } : {}) };
        }),
        // `running` counts everyone's cards on the machine: what a person is told of their own is counted again (`status.mjs`).
        runners: Object.entries(store.state.runners).map(([id, seenAt]) => ({ id, seenAt: new Date(seenAt).toISOString(), online: at - seenAt < RUNNER_OFFLINE_MS, running: Object.values(store.state.cards).filter((card) => card.claim?.runner === id).length, ...store.state.reports[id] })),
      };
    },
    async tick() {
      try {
        // The checks come first, so that nothing that fails later stops them.
        if (now() >= checkAt) {
          try {
            // Nothing may have changed for hours: a write of its own says the state can still be written.
            store.update(() => {});
            unwritable = null;
          } catch (error) {
            unwritable = `its state cannot be written: ${error.message}`;
          }
          await checkTrackers();
          checkAt = now() + ([...checked.values()].some((problem) => problem.problem === "unreachable") ? RECHECK_MS : TOKEN_CHECK_EVERY_MS);
        }
        board.expire();
        await languages.backfill();
        board.explain();
        await tools.collectAnswers();
        await intake.process();
        await jira.poll();
        await ready.settle();
        await ready.look();
        // Before and after: a delivery can end in the pass that first finds it.
        jira.reconcile();
        await delivery.advance();
        await rounds.advance();
        jira.reconcile();
        await findings.advance();
        await oldPlans.advance();
        filed.send();
        if (now() >= archiveAt) {
          archiveAt = now() + ARCHIVE_EVERY_MS;
          for (const { id, archiveDone } of installations) {
            if (!archiveDone) continue;
            try {
              await archiveClosed({ store, installation: id, tracker: tracker(id), ...archiveDone, now });
            } catch (error) {
              log({ level: "warn", msg: "archive pass failed", installation: id, error: error.message });
            }
          }
        }
        await outbox.flush();
        failing = null;
      } catch (error) {
        failing = `its work is failing: ${error.message}`;
        throw error;
      }
    },
  };
}
