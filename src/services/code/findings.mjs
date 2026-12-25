// The bugs and ideas a run finds beside its card (docs/servers/code.md, "What a run finds"). The run only reports them: the service decides by
// the project's policy (`code.projects[].findings`), looks for an open card on the same thing, and files through the tracker adapter. Every
// finding is kept in the state with what became of it and why.
import { cardName } from "./board.mjs";
import { plainText } from "../../shared/question.mjs";
import { SUMMARY_MAX, makeAbout } from "./about.mjs";
import { createHash } from "node:crypto";
import { EXPIRED_RESOLUTION } from "../escalation/gate-store.mjs";
import { archiveClosed } from "./archive.mjs";
import { add, idOf } from "./outbox.mjs";
import { keptLabels } from "./project-of.mjs";
import { holdBack } from "./queue.mjs";

export const FINDING_KINDS = ["bug", "feature", "improvement", "debt"];
export const SEVERITIES = ["low", "medium", "high", "blocking"];
export const BASES = ["ran", "code", "text"];
/** How many cards are filed without asking, per run and per day of a project. */
export const AUTO_PER_RUN = 3;
export const AUTO_PER_DAY = 10;
/** How many findings one run may report at all: each one past policy is a question on the owner's phone or a comment on a card. */
export const PER_RUN = 10;
/** A tracker that did not take a finding is asked again after this, then twice as long each time, up to the longest. */
const RETRY_MS = 30_000;
const MAX_RETRY_MS = 3600_000;
/** Two titles this much alike, by their words, are one thing. */
const SAME = 0.6;
const KEPT_MS = 90 * 24 * 3600_000;
const DAY_MS = 24 * 3600_000;
const PRIORITY = { blocking: 1, high: 2, medium: 3, low: 4 };
const ESTIMATE = { low: 1, medium: 2, high: 3, blocking: 3 };
/** The words teams use for each kind of finding in their group for kinds, the likeliest first. */
const KIND_WORDS = { bug: ["bug", "fix"], feature: ["feature", "enhancement"], improvement: ["improvement", "refactor", "chore"], debt: ["refactor", "chore"] };
const TYPE_WORDS = new Set(Object.values(KIND_WORDS).flat());
/** What a drafted card's words may take, as the person edits them: the head refuses an answer past 8000 characters. */
const MAX_DRAFT = 6000;
/** Each of the three parts of a finding, so that the draft that holds them all is whole in that field. */
const MAX_PART = 1900;
const DONE = new Set(["filed", "duplicate", "discarded", "noted", "failed"]);

const text = (value, max = 4000) => (typeof value === "string" ? value.trim().slice(0, max) : "");
const list = (value) => (Array.isArray(value) ? value.map((item) => text(item, 500)).filter(Boolean).slice(0, 10) : []);
const words = (title) => new Set(title.toLowerCase().split(/[^\p{L}\p{N}]+/u).filter((word) => word.length > 2));
const alike = (a, b) => {
  const [x, y] = [words(a), words(b)];
  const shared = [...x].filter((word) => y.has(word)).length;
  return shared / Math.max(1, x.size + y.size - shared);
};

const groupOf = (label) => label.group?.toLowerCase();
const isArea = (label) => groupOf(label) === "area" || label.name.toLowerCase().startsWith("area:");

/**
 * The kind's and the areas' labels of a new card. The kind comes from the workspace's group for kinds (`type`, or the one the source card's own
 * kind is in), where a second label of that group would be refused; only a team without one gets a loose label. The area is the one the run
 * named when the team has it, else the source card's.
 */
function kindAndAreas({ kind, area }, { labels, teamLabels }) {
  const named = (name, among = teamLabels) => among.find((l) => l.name.toLowerCase() === name.toLowerCase());
  const own = labels.find((l) => l.group && TYPE_WORDS.has(l.name.toLowerCase()));
  const group = teamLabels.some((l) => groupOf(l) === "type") ? "type" : own && groupOf(own);
  // Without a group, GitHub's own word stands for the two kinds that are neither a bug nor a debt.
  const words = group ? KIND_WORDS[kind] : [kind, ...(kind === "feature" || kind === "improvement" ? ["enhancement"] : [])];
  const kinds = group ? teamLabels.filter((l) => groupOf(l) === group) : teamLabels;
  const asked = area && (named(`area:${area}`) ?? named(area, teamLabels.filter((l) => !l.group || (groupOf(l) !== group && groupOf(l) !== "repo"))));
  return [words.map((word) => named(word, kinds)).find(Boolean), ...(asked ? [asked] : labels.filter(isArea))];
}

/** What the project's policy says of a finding before the guards: a `high` or `blocking` bug is filed, everything else is asked. */
const policyOf = (project, { kind, severity }) => project.findings?.[kind] ?? (kind === "bug" && PRIORITY[severity] <= 2 ? "auto" : "ask");

/**
 * @param {object} deps
 * @param {ReturnType<typeof import("./store.mjs").createStore>} deps.store
 * @param {ReturnType<typeof import("./board.mjs").createBoard>} deps.board
 * @param {object[]} deps.projects - `code.projects`.
 * @param {{ id: string, archiveDone?: { at: number, downTo: number } }[]} deps.installations
 * @param {(installation: string) => object} deps.tracker - `readSource`, `searchIssues`, `createIssue` and `unarchived` (`tracker.mjs`).
 * @param {Pick<ReturnType<typeof import("../escalation/gate-store.mjs").createGateBroker>, "create" | "list">} deps.questions
 * @param {ReturnType<typeof import("./askee.mjs").createAskee>} deps.askee
 * @param {ReturnType<typeof import("../../render/chat-strings.mjs").chatStrings>["code"]} deps.strings
 * @param {(card: { person?: string, identifier: string, title: string, url: string, source: string }) => void} [deps.filed] - a card filed without asking (`filed.mjs`).
 */
export function createFindings({ place, store, board, projects, installations, tracker, questions, askee, strings, filed = () => {}, now = Date.now, log = () => {} }) {
  const all = () => store.state.findings ?? {};
  const busy = new Set();

  /** Changes a finding and, in the same write, owes the tracker what that says. */
  const record = (key, change, writes = []) =>
    store.update((state) => {
      const finding = state.findings[key];
      Object.assign(finding, change);
      for (const { about, ...write } of writes) add(state, { key: `${key}/${about}`, installation: finding.installation, card: finding.card, ...write }, now());
    });
  const comment = (about, body, card) => ({ about, kind: "comment", body, ...(card ? { card } : {}) });

  const autoFiled = (of) => Object.values(all()).filter((other) => other.auto && other.status !== "failed" && of(other)).length;

  const later = (finding) => ({ tries: (finding.tries ?? 0) + 1, notBefore: now() + Math.min(MAX_RETRY_MS, RETRY_MS * 2 ** (finding.tries ?? 0)) });
  /** Whether to leave a finding for now: it is waiting after a failure, or its tracker refused the token or its budget is spent. */
  const waits = (finding) => finding.notBefore > now() || (finding.status !== "asking" && store.state.trackers[finding.installation]?.until > now());

  /** `[mode, why]`: what happens to a new finding, and what decided it. */
  function decide(project, finding) {
    const policy = policyOf(project, finding);
    if (policy === "never") return ["never", "policy"];
    if (finding.outside) return ["ask", "outside"];
    if (finding.basis === "text") return ["ask", "unproven"];
    if (policy === "ask") return ["ask", "policy"];
    const { perRun = AUTO_PER_RUN, perDay = AUTO_PER_DAY } = project.findings ?? {};
    if (autoFiled((other) => other.run === finding.run && other.card === finding.card) >= perRun) return ["ask", "limit"];
    if (autoFiled((other) => other.project === finding.project && now() - other.at < DAY_MS) >= perDay) return ["ask", "limit"];
    return ["auto", "policy"];
  }

  /** What is written on the tracker of a finding: the phrasebook of the card it was found beside. */
  const on = (finding) => place(finding);

  /** The card's words before anything about where they come from: what the person is shown, and may change. */
  const draftOf = (finding) => on(finding).findings.draft(finding.observed, finding.needed, finding.doneWhen);
  const description = (finding, source) =>
    [
      finding.draft ?? draftOf(finding),
      finding.evidence.length ? `**Evidence.**\n${finding.evidence.map((line) => `- ${line}`).join("\n")}` : "",
      on(finding).findings.foundOn(source.identifier, source.url),
    ]
      .filter(Boolean)
      .join("\n\n");

  /** The source card's project, milestone and repository labels, and a label for the kind and the area, from the labels the team already has. */
  function cardOf(finding, source) {
    const kept = keptLabels(source.labels, projects.find(({ id }) => id === finding.project));
    // A tracker takes one label of a group: a group a kept label is in gets no second one.
    const taken = new Set(kept.map(groupOf).filter(Boolean));
    const labels = [...kept, ...kindAndAreas(finding, source).filter((l) => l && !taken.has(groupOf(l)))];
    return {
      id: idOf(finding.key),
      teamId: source.teamId,
      title: finding.title,
      description: description(finding, source),
      priority: PRIORITY[finding.severity],
      labelIds: [...new Set(labels.filter(Boolean).map((l) => l.id))],
      ...(source.projectId ? { projectId: source.projectId } : {}),
      ...(source.milestoneId ? { projectMilestoneId: source.milestoneId } : {}),
      ...(source.estimates ? { estimate: ESTIMATE[finding.severity] } : {}),
    };
  }

  /** Near the plan's cap, the finished cards go first: true while the card has to wait for that. */
  async function full(finding) {
    const cap = installations.find(({ id }) => id === finding.installation)?.archiveDone;
    return cap ? (await archiveClosed({ store, installation: finding.installation, tracker: tracker(finding.installation), ...cap, now })) > 0 : false;
  }


  /** An open card on the same thing gets a comment and a link instead of a second card: true when there was one. */
  async function seen(key, finding, to, source) {
      const [near] = (await to.searchIssues({ teamId: source.teamId, title: finding.title }))
        .filter((found) => found.id !== finding.card)
        .map((found) => ({ ...found, score: alike(found.title, finding.title) }))
        .filter((found) => found.score >= SAME)
        .sort((a, b) => b.score - a.score);
      if (near) {
        record(key, { status: "duplicate", url: near.url, identifier: near.identifier, auto: false }, [
          comment("same", `${on(finding).findings.seenAgain(source.identifier, source.url)}\n\n${description(finding, source)}`, near.id),
          { about: "relate", kind: "relate", other: near.id },
          comment("said", on(finding).findings.already(finding.title, near.identifier, near.url)),
        ]);
        return true;
      }
      return false;
  }

  const STEPS = {
    async new(key, finding) {
      const to = tracker(finding.installation);
      const source = await to.readSource(finding.card);
      record(key, { sourceUrl: source.url });
      // Where others read what is filed (a public repository, a client's Jira), a run's account of a flaw leaves only on the owner's yes, unless the project says `auto` for its kind.
      if (source.public && projects.find(({ id }) => id === finding.project)?.findings?.[finding.kind] !== "auto") {
        record(key, { status: "asking", mode: "ask", auto: false, why: "public" });
        return true;
      }
      if (await seen(key, finding, to, source)) return;
      record(key, { status: finding.mode === "ask" ? "asking" : "filing" });
      return true;
    },

    async asking(key, finding) {
      const title = plainText(finding.title, 200) ?? finding.identifierOfSource;
      // The title and the sentence are what a push shows; who reads only this text reads under them what would be filed.
      const question = `${title}\n${strings.findings.question(finding.identifierOfSource, finding.kind)}\n\n${finding.observed}\n\n${finding.needed}\n\n${finding.doneWhen}`;
      // One that expired said nothing: it is asked again.
      const gates = (await questions.list({})).gates.filter((g) => g.resolution !== EXPIRED_RESOLUTION);
      const gate = finding.gate ? gates.find((g) => g.id === finding.gate) : gates.find((g) => g.question === question && Date.parse(g.createdAt) >= finding.at);
      if (!gate) {
        const options = [strings.findings.file, strings.findings.discard];
        // The drafted card, which a surface that draws forms lets the person change before filing it; one that only offers the choices files it as it is.
        const requestedSchema = {
          type: "object",
          properties: {
            answer: { type: "string", enum: options },
            title: { type: "string", title: strings.findings.titleField, minLength: 1, maxLength: 200, default: finding.title },
            description: { type: "string", title: strings.findings.bodyField, minLength: 1, maxLength: MAX_DRAFT, default: draftOf(finding).slice(0, MAX_DRAFT) },
          },
          required: ["answer"],
        };
        const about = makeAbout({
          kind: "finding",
          title,
          summary: plainText(finding.observed, SUMMARY_MAX),
          card: finding.identifierOfSource,
          // `public`: what is filed is read by others.
          facts: [{ type: "finding", kind: finding.kind, severity: finding.severity }, ...(finding.why === "public" ? [{ type: "public" }] : [])],
          links: [["card", finding.sourceUrl]],
          answers: [{ value: options[0], consequence: "filed" }, { value: options[1], consequence: "discarded" }],
        });
        const { gateId } = await questions.create({ question, options, form: { requestedSchema, source: "finding", about }, ...askee.of(finding) });
        record(key, { gate: gateId });
        return;
      }
      if (gate.status === "pending") return;
      const content = gate.answer?.content;
      const answer = content?.answer ?? gate.resolution.trim();
      // Anything but a yes leaves the tracker alone.
      if (answer !== gate.options[0]) {
        record(key, { status: "discarded" }, [comment("said", on(finding).findings.discarded(finding.title))]);
        return;
      }
      const changed = text(content?.title, 200);
      const draft = text(content?.description, MAX_DRAFT);
      record(key, { status: "filing", ...(changed ? { title: changed } : {}), ...(draft ? { draft } : {}) });
      return true;
    },

    async filing(key, finding) {
      // Counting the workspace's cards reads all of them: not again until the archiving had time.
      if (await full(finding)) return record(key, later(finding));
      const to = tracker(finding.installation);
      const source = await to.readSource(finding.card);
      // Asked before the search, which would have published it: the search comes now.
      if (finding.why === "public" && (await seen(key, finding, to, source))) return;
      const { id, identifier, url } = await to.createIssue(cardOf(finding, source));
      // Nobody saw this one before it was filed, so Vera does not take it by herself until somebody moves or delegates it.
      if (finding.auto) store.update((state) => holdBack(state, `${finding.installation}:${id}`, finding.project, now()));
      record(key, { status: "filed", identifier, url }, [{ about: "relate", kind: "relate", other: id }, comment("said", on(finding).findings.filed(finding.title, identifier, url))]);
      // A card the person was asked about needs no telling.
      if (finding.auto) filed({ person: finding.person, identifier, title: finding.title, url, source: finding.sourceName ?? source.identifier });
    },
  };

  /** Takes one finding as far as it can go now. A tracker that did not answer is asked again on a later pass; one that refuses is final. */
  async function run(key) {
    if (busy.has(key)) return;
    busy.add(key);
    try {
      let finding = all()[key];
      while (finding && !DONE.has(finding.status) && tracker(finding.installation) && !waits(finding) && (await STEPS[finding.status](key, finding))) finding = all()[key];
    } catch (error) {
      log({ level: "warn", msg: "finding not handled", finding: key, error: error.message });
      if (error.kind === "permanent") record(key, { status: "failed", error: error.message }, [comment("said", on(all()[key]).findings.failed(all()[key].title, error.message))]);
      else record(key, { ...later(all()[key]), ...(error.resetAt ? { notBefore: error.resetAt } : {}) });
    } finally {
      busy.delete(key);
    }
  }

  const SAYS = {
    filed: (f) => `Filed as ${f.identifier}: ${f.url}. Go on with your card; do not fix it here.`,
    duplicate: (f) => `${f.identifier} is already open for it (${f.url}): your account was added there. Do not fix it here.`,
    asking: () => "The owner is asked whether to file it. Do not wait for the answer and do not fix it here: go on with your card.",
    filing: () => "Taken: it will be filed. Do not fix it here: go on with your card.",
    new: () => "Taken: it will be filed. Do not fix it here: go on with your card.",
    noted: () => "Noted for the record; this project files no card for it. Mention it in your summary and do not fix it here.",
    failed: (f) => `The tracker refused the card: ${f.error}. Mention it in your summary.`,
    discarded: () => "The owner did not want it filed.",
  };

  return {
    /** The run's `report_finding`. The same finding reported again answers what became of it. */
    async report(claim, input) {
      const card = board.holds(claim);
      if (!card) return { ok: false, say: "This run no longer holds its card: stop working." };
      const project = projects.find(({ id }) => id === card.project);
      if (!project) return { ok: false, say: "This project is no longer configured: put it in your summary." };
      const finding = {
        kind: input.kind,
        severity: input.severity,
        basis: BASES.includes(input.basis) ? input.basis : "text",
        title: text(input.title, 200),
        observed: text(input.observed, MAX_PART),
        needed: text(input.needed, MAX_PART),
        doneWhen: text(input.doneWhen, MAX_PART),
        evidence: list(input.evidence),
        area: text(input.area, 60),
      };
      const missing = ["title", "observed", "needed", "doneWhen"].filter((field) => !finding[field]);
      if (!FINDING_KINDS.includes(finding.kind)) missing.push(`kind (${FINDING_KINDS.join(", ")})`);
      if (!SEVERITIES.includes(finding.severity)) missing.push(`severity (${SEVERITIES.join(", ")})`);
      if (missing.length) return { ok: false, say: `Not taken. Give: ${missing.join(", ")}.` };
      const key = `finding/${card.installation}:${card.id}/${card.run}/${createHash("sha256").update([...words(finding.title)].sort().join(" ")).digest("hex").slice(0, 16)}`;
      if (!all()[key]) {
        if (Object.values(all()).filter((other) => other.run === card.run && other.card === card.id).length >= PER_RUN) return { ok: false, say: `Not taken: a run reports at most ${PER_RUN} findings. Put the rest in your summary.` };
        const repo = text(input.repo, 200);
        const of = { ...finding, key, installation: card.installation, card: card.id, identifierOfSource: card.identifier ?? card.id, sourceName: cardName(card), person: card.person, language: card.language, run: card.run, project: project.id, at: now(), outside: Boolean(repo) && !project.repos.some((r) => r.repo.toLowerCase() === repo.toLowerCase()) };
        const [mode, why] = decide(project, of);
        store.update((state) => {
          state.findings ??= {};
          for (const [old, { at }] of Object.entries(state.findings)) if (now() - at > KEPT_MS && state.findings[old].status !== "asking") delete state.findings[old];
          state.findings[key] = { ...of, mode, why, auto: mode === "auto", status: mode === "never" ? "noted" : "new" };
        });
      }
      await run(key);
      const kept = all()[key];
      return { ok: kept.status !== "failed", say: SAYS[kept.status](kept) };
    },

    /** What the service's tick does: the owner's answers, and whatever the tracker did not take the first time. */
    async advance() {
      for (const [key, finding] of Object.entries(all())) if (!DONE.has(finding.status)) await run(key);
    },
  };
}
