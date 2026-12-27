// Filing an approved plan, and taking it back, as its person (docs/develop/servers/planning.md, "Filing"): on a tracker the project links,
// or as a page of the project where it links none. Where the cards go, and what that tracker cannot hold, is looked at when
// the plan is proposed and again before anything is written.
import { detectLanguage } from "../../code/language.mjs";
import { ordered, toFile } from "../tree.mjs";
import { FilingStop, short, writable } from "./common.mjs";
import { fileCards, undoCards, UNDO_MS } from "./engine.mjs";
import { createGitHub } from "./github.mjs";
import { createJira } from "./jira.mjs";
import { createLinear } from "./linear.mjs";
import { pagePath, planPage, writePage } from "./page.mjs";

const ADAPTERS = { linear: createLinear, jira: createJira, github: createGitHub };
/** Which tracker a plan goes to where the project links several and it names none: the order here, a board after issues. */
const RANK = { linear: 0, jira: 1, github: 2 };
const rank = (link) => RANK[link.kind] * 2 + (link.id.startsWith("PVT_") ? 1 : 0);

/** The cards a yes writes into an existing one instead of creating: only one it may write on. */
export const updatesOf = (tree) => ordered(tree).filter((card) => !card.dropped && card.overlaps?.choice === "update" && writable(card.overlaps, tree.target));

/** The language the cards are written in: what Vera writes beside them is in it too. */
const languageOf = (tree) => detectLanguage(tree.cards.map((card) => `${card.title}\n${card.body}`).join("\n")) ?? "en";

/** A new filing of a plan, before anything is made. */
export const newFiling = (target, now) => ({ target, startedAt: now, writtenAt: now, cards: {}, milestones: {}, updated: {}, deps: {}, linked: {}, baselines: {}, diff: [] });

/** The blocking code for a call the head did not let through. */
const codeOf = (state) => ({ needs_sign_in: "sign_in", no_access: "access", denied: "denied" })[state];

/**
 * @param {object} deps
 * @param {ReturnType<typeof import("../transport.mjs").createTransport>} deps.transport
 * @param {Function} [deps.readBoard] - `createBoardReader` (`../board.mjs`), for the labels a board already uses.
 * @param {(language: string) => object} deps.words - `planning.filing` of `chatStrings(language)`.
 * @param {string} deps.domain - the installation's address, which the link back to a plan is made with.
 */
export function createFiler({ transport, readBoard = null, words, domain, now = Date.now, log = () => {} }) {
  const identityOf = (plan) => ({ userId: plan.by, email: plan.email, voice: plan.voice });

  async function contextOf(plan, tree, link) {
    const identity = identityOf(plan);
    let boardLabels = [];
    if (link.kind === "jira" && readBoard) {
      boardLabels = await readBoard({ project: plan.project, identity, plan: plan.id }).then(
        (board) => board.labels.map((label) => label.name),
        () => [],
      );
    }
    return {
      planId: plan.id,
      tree,
      title: short(tree.title),
      planUrl: `https://${domain}/projects/${plan.project}`,
      words: words(languageOf(tree)),
      link,
      boardLabels,
      call: (tool, args) => transport.call({ identity, project: plan.project, link, tool, args, plan: plan.id }),
    };
  }

  /** The linked tracker the plan goes to: the one `wanted` or the plan's project names, else the first by `RANK`. */
  function choose(links, tree, wanted) {
    const usable = links.filter((link) => Object.hasOwn(ADAPTERS, link.kind));
    if (!usable.length) return null;
    const named = (name) => usable.find((link) => name && short(link.name).toLowerCase() === short(name).toLowerCase());
    const ok = usable.filter((link) => link.state === "ok").sort((a, b) => rank(a) - rank(b));
    return named(wanted) ?? named(tree.project?.title) ?? ok[0] ?? usable.sort((a, b) => rank(a) - rank(b))[0];
  }

  async function pagesTarget(plan, tree) {
    try {
      await transport.page.read({ identity: identityOf(plan), project: plan.project, path: pagePath(plan.id, tree.title) });
      return { tracker: "pages", cannot: [] };
    } catch (error) {
      if (error.state !== "no_pages") throw error;
      return { tracker: "none", cannot: [], blocked: { code: "no_pages" } };
    }
  }

  return {
    /**
     * Where a yes would put this plan, and what cannot be held or done there: `{ tracker, server?, id?, name?, url?, newProject?,
     * team?, repository?, like?, cannot, blocked?, unchecked? }`. A yes is given to it, and filing writes nowhere else: `team`
     * is Linear's, `repository` GitHub's, `like` what is taken from the card `beside` names. Throws a `FilingStop` for what the
     * voice can put right (`beside`, `area`).
     */
    async inspect(plan, tree, wanted) {
      const links = await transport.links({ identity: identityOf(plan), project: plan.project });
      const link = choose(links, tree, wanted);
      if (!link) return pagesTarget(plan, tree);
      const target = { tracker: link.kind, server: link.server, id: link.id, ...(link.name ? { name: link.name } : {}), ...(link.url ? { url: link.url } : {}), newProject: tree.project?.new === true, cannot: [] };
      if (link.state !== "ok") return { ...target, blocked: { code: codeOf(link.state) ?? "tracker" } };
      const adapter = ADAPTERS[link.kind](await contextOf(plan, tree, link));
      const cards = ordered(tree).filter((card) => !card.dropped);
      const need = cards.filter((card) => !(card.overlaps?.choice === "update" && card.overlaps.server === link.server && card.overlaps.cardId)).length;
      try {
        const report = await adapter.inspect({ cards, beside: tree.beside, newProject: target.newProject, need });
        return {
          ...target,
          name: report.destination.name ?? target.name,
          ...(report.destination.url ? { url: report.destination.url } : {}),
          ...(report.team ? { team: report.team } : {}),
          ...(report.repository ? { repository: report.repository } : {}),
          ...(report.like ? { like: report.like } : {}),
          cannot: report.cannot,
          ...(report.full ? { blocked: { code: "full", ...report.full } } : {}),
        };
      } catch (error) {
        if (error instanceof FilingStop) {
          if (error.code === "beside" || error.code === "area") throw error;
          return { ...target, blocked: { code: error.code, message: short(error.message, 300) } };
        }
        if (codeOf(error.state)) return { ...target, blocked: { code: codeOf(error.state) } };
        if (error.tool) return { ...target, blocked: { code: "tracker", message: short(error.message, 300) } };
        log({ level: "warn", msg: "a plan's tracker was not looked at", plan: plan.id, error: error.message });
        return { ...target, unchecked: true };
      }
    },

    /** Files what is not filed yet: `save(apply)` writes down each step, `alive()` says whether the plan may go on. */
    async run(plan, { state, save, alive }) {
      const tree = plan.proposal;
      const identity = identityOf(plan);
      const { target } = state();
      if (target.tracker === "pages") {
        await alive();
        const page = await writePage({ transport, identity, project: plan.project, plan, content: planPage(plan, words(languageOf(tree))) });
        await save((filing) => Object.assign(filing, { page, finishedAt: now(), undoUntil: now() + UNDO_MS }));
        return;
      }
      if (target.tracker === "none") throw new FilingStop("no_pages", "This installation keeps no project pages: link a tracker to the project.");
      const links = await transport.links({ identity, project: plan.project });
      const link = links.find((each) => each.server === target.server && each.id === target.id);
      if (!link) throw new FilingStop("access", "The project no longer links that tracker.");
      if (link.state !== "ok") throw new FilingStop(codeOf(link.state) ?? "tracker", "The tracker does not answer you.");
      const context = await contextOf(plan, tree, link);
      const adapter = ADAPTERS[link.kind](context);
      const cards = toFile(tree);
      const updates = updatesOf(tree);
      const report = await adapter.inspect({ cards: [...cards, ...updates], approved: target, newProject: target.newProject, need: cards.filter((card) => !state().cards[card.id]).length });
      if (report.full) throw new FilingStop("full", `The workspace holds ${report.full.used} of ${report.full.max} issues and the plan adds ${report.full.need}.`, { full: report.full });
      if (report.rate) throw new FilingStop("rate", "The tracker asks to wait.", { resetAt: report.rate.resetAt });
      await fileCards({ adapter, context, cards, updates, state, save, alive, now });
      // What was decided and why, kept in the project: nothing of the filing waits on it.
      try {
        const made = Object.fromEntries([...Object.entries(state().cards), ...Object.entries(state().updated)].map(([id, each]) => [id, each]));
        const page = await writePage({ transport, identity, project: plan.project, plan, content: planPage(plan, context.words, made) });
        await save((filing) => (filing.record = page.path));
      } catch (error) {
        log({ level: "warn", msg: "a filed plan's page was not written", plan: plan.id, error: error.message });
      }
    },

    /** Takes back what the filing made and nobody touched since. */
    async undo(plan, { state, save, alive }) {
      const identity = identityOf(plan);
      const filing = state();
      if (filing.target.tracker === "pages") {
        await alive();
        const { path, version } = filing.page;
        const there = await transport.page.read({ identity, project: plan.project, path });
        const untouched = there && there.version === version;
        if (untouched) await transport.page.remove({ identity, project: plan.project, path, base: version });
        await save((next) => Object.assign(next.undo, { closed: untouched ? [path] : [], kept: untouched || !there ? [] : [{ key: path, why: "changed" }], finishedAt: now() }));
        return;
      }
      const links = await transport.links({ identity, project: plan.project });
      const link = links.find((each) => each.server === filing.target.server && each.id === filing.target.id);
      if (!link || link.state !== "ok") throw new FilingStop(codeOf(link?.state) ?? "access", "The tracker does not answer you.");
      const tree = plan.proposal;
      const context = await contextOf(plan, tree, link);
      const adapter = ADAPTERS[link.kind](context);
      /* Taking back needs no team: the linked project may have changed teams since. */
      await adapter.inspect({ cards: [], approved: { ...filing.target, team: undefined }, newProject: filing.target.newProject, need: 0 });
      await undoCards({ adapter, context, cards: toFile(tree), state, save, alive });
    },
  };
}
