// The board of the project a plan is for (docs/develop/servers/planning.md, "What the board already holds"): the open and recently
// closed cards of each tracker project it links, read as the plan's person in few requests and kept in memory for the plan's
// life. Everything in it is the tracker's words: cleaned and bounded here, never obeyed by anybody.
//
// The reading goes through `transport` (`transport.mjs`), which speaks to the head, the one holder of a person's connectors:
//   links({ identity, project })                  -> [{ server, kind, id, name, url?, site?, state, tools? }]
//   call({ identity, project, link, tool, args }) -> what that tool answers, parsed
import { plainText } from "../../shared/question.mjs";
import { textOfAdf } from "../code/jira.mjs";

export const BOARD = Object.freeze({ cards: 1000, summary: 240, closedDays: 90, kept: 20, ttlMs: 600_000, atOnce: 4, labels: 200, milestones: 100 });
// What was read is kept in this process alone: a restart or another replica reads again.

const DAY_MS = 86_400_000;
const OPEN_TYPES = ["triage", "backlog", "unstarted", "started"];
const CLOSED_TYPES = ["completed", "canceled"];
const JIRA_PAGE = 100;

const list = (value) => (Array.isArray(value) ? value.filter((each) => each && typeof each === "object") : []);
/** A name a tracker answers as the string itself or as `{ name }`. */
const named = (value) => (typeof value === "string" ? value : typeof value?.name === "string" ? value.name : "");
const http = (value) => (typeof value === "string" && value.length <= 2000 && /^https?:\/\/\S+$/.test(value) ? value : null);
const date = (value) => (typeof value === "string" && !Number.isNaN(Date.parse(value)) ? value : undefined);

/** The first words of a card's description, one line, without the marks of markdown. */
function summaryOf(value) {
  const raw = typeof value === "string" ? value : value && typeof value === "object" ? textOfAdf(value) : "";
  if (!raw) return "";
  return (plainText(raw.slice(0, BOARD.summary * 4).replace(/[#*_`>|[\]]+/g, " ").replace(/\s+/g, " "), 4000) ?? "").slice(0, BOARD.summary).trim();
}

/**
 * One card as the rest of the service reads it, or null for one with no name or no title. `container` and `cardId` are where
 * the tracker keeps it (project or repository) and its own id there.
 */
function cardOf(link, { id, title, state, url, updatedAt, closedAt, description, milestone, container, cardId }) {
  const key = plainText(id, 60);
  const name = plainText(title, 200);
  if (!key || !name) return null;
  return {
    id: key,
    key,
    title: name,
    state,
    url: http(url),
    updatedAt: date(updatedAt),
    ...(state === "open" ? {} : { closedAt: date(closedAt) ?? date(updatedAt) }),
    summary: summaryOf(description),
    tracker: link.kind,
    server: link.server,
    project: link.id,
    container: plainText(container, 200) ?? link.id,
    cardId: plainText(cardId, 100) ?? key,
    ...(milestone ? { milestone: plainText(named(milestone), 200) } : {}),
  };
}

/**
 * Pages of one list by `skip`, a few at a time, until one says there is no more, `enough` says the rest is of no use, or
 * `most` items are held.
 */
async function paged(read, size, { most = BOARD.cards, enough = () => false } = {}) {
  const items = [];
  for (let page = 0; items.length < most; ) {
    // The first page alone: most boards end in it, or soon after.
    const batch = Array.from({ length: page ? BOARD.atOnce : 1 }, () => page++ * size);
    const answers = await Promise.all(batch.map(read));
    for (const { found, more } of answers) {
      items.push(...found);
      if (!more || enough(found)) return { items, more: more && items.length >= most };
    }
  }
  return { items, more: true };
}

/** Pages by cursor, one after the other. */
async function followed(read, { most = BOARD.cards, enough = () => false } = {}) {
  const items = [];
  let cursor;
  do {
    const { found, next } = await read(cursor);
    items.push(...found);
    if (enough(found)) return { items, more: false };
    cursor = next;
  } while (cursor && items.length < most);
  return { items, more: Boolean(cursor) };
}

/** Fields of Linear's `ListIssues`: those the project page asks for, and more that a connector may not know. */
const BASIC = { identifier: true, title: true, status: true, url: true, updatedAt: true };
const FULL = { ...BASIC, description: true, completedAt: true, canceledAt: true, projectMilestone: true, team: true };

async function linearBoard({ link, call, since }) {
  const tools = new Set(link.tools ?? []);
  const modern = tools.has("ListIssues");
  let select = FULL;
  const read = async (tool, args) => {
    if (!modern) return call(tool, args);
    try {
      return await call(tool, { ...args, select });
    } catch (error) {
      if (select === BASIC || error.state) throw error;
      select = BASIC;
      return call(tool, { ...args, select });
    }
  };
  const old = (closedAt) => (card) => (date(closedAt(card)) ? Date.parse(closedAt(card)) < since : false);
  const closedAtOf = (issue) => issue.completedAt ?? issue.canceledAt ?? issue.updatedAt;
  /** Newest first, so a page that ends before the window is the last one worth reading. */
  const enough = (found) => found.length > 0 && old((card) => card.updatedAt)(found.at(-1));
  const asCard = (issue, state) =>
    cardOf(link, {
      id: issue.identifier ?? issue.id,
      cardId: issue.id ?? issue.identifier,
      title: issue.title,
      state,
      url: issue.url,
      updatedAt: issue.updatedAt,
      closedAt: closedAtOf(issue),
      description: issue.description,
      milestone: issue.projectMilestone,
    });
  /** `archived`: a tracker archives what closed some time ago, or to make room, and leaves it out unless asked. */
  const ofTypes = async (types, { archived = false, ...options }) => {
    if (modern)
      return paged(
        async (skip) => {
          const data = await read("ListIssues", { view: { type: "Project", projectId: link.id }, filter: { statusType: { $in: types } }, ...(archived ? { archiveMode: "all" } : {}), limit: 50, skip, orderBy: "updatedAt", orderDirection: "DESC" });
          const found = list(data.issues);
          return { found, more: data.page?.hasMore ?? found.length === 50 };
        },
        50,
        options,
      );
    // `list_issues` filters by one state at a time.
    const pages = await Promise.all(
      types.map((type) =>
        followed(async (cursor) => {
          const data = await read("list_issues", { project: link.id, state: type, limit: 250, orderBy: "updatedAt", includeArchived: archived, ...(cursor ? { cursor } : {}) });
          return { found: list(data.issues ?? data.items), next: data.hasNextPage ? data.cursor : null };
        }, options),
      ),
    );
    return { items: pages.flatMap((page) => page.items), more: pages.some((page) => page.more) };
  };

  const open = await ofTypes(OPEN_TYPES, {});
  const closed = await ofTypes(CLOSED_TYPES, { archived: true, enough, most: BOARD.cards - Math.min(open.items.length, BOARD.cards / 2) });
  const cards = [
    ...open.items.map((issue) => asCard(issue, "open")),
    ...closed.items.filter((issue) => !old(closedAtOf)(issue)).map((issue) => asCard(issue, issue.canceledAt || /cancel|duplicate/i.test(named(issue.status)) ? "canceled" : "done")),
  ].filter(Boolean);

  const team = open.items.concat(closed.items).map((issue) => issue.team).find((each) => each?.id);
  const optional = (tool, args) => (tools.has(tool) ? call(tool, args).catch(() => ({})) : Promise.resolve({}));
  const [labels, milestones] = await Promise.all([
    modern
      ? optional("ListIssueLabels", { view: team ? { type: "Team", team: { id: team.id } } : { type: "Workspace" }, limit: 50 })
      : optional("list_issue_labels", { ...(team ? { team: team.id } : {}), limit: 100 }),
    optional("list_milestones", { project: link.id }),
  ]);
  const known = list(milestones.milestones).map((each) => ({ id: each.id, name: each.name }));
  return {
    cards,
    more: open.more || closed.more,
    labels: list(labels.issueLabels ?? labels.labels ?? labels.items),
    milestones: known.length ? known : cards.filter((card) => card.milestone).map((card) => ({ name: card.milestone })),
  };
}

async function jiraBoard({ link, call }) {
  // The key comes from the project's record: held to Jira's own alphabet, so it cannot end the quoted string.
  if (!/^[A-Z][A-Z0-9_]{0,31}$/.test(link.id) || !link.site) throw new Error("not a Jira link");
  const base = link.url?.replace(/\/browse\/[^/]*$/, "");
  const { items, more } = await followed(async (nextPageToken) => {
    const answer = await call("searchJiraIssuesUsingJql", {
      cloudId: link.site,
      jql: `project = "${link.id}" AND (statusCategory != Done OR updated >= -${BOARD.closedDays}d) ORDER BY statusCategory ASC, updated DESC`,
      fields: ["summary", "status", "updated", "description", "resolutiondate", "labels", "fixVersions", "resolution"],
      maxResults: JIRA_PAGE,
      ...(nextPageToken ? { nextPageToken } : {}),
    });
    const data = answer.data ?? answer;
    return { found: list(data.issues?.nodes ?? data.issues), next: data.isLast === true ? null : (data.nextPageToken ?? data.issues?.nextPageToken ?? null) };
  });
  const cards = items
    .map((issue) => {
      const fields = issue.fields ?? {};
      const done = fields.status?.statusCategory?.key === "done";
      const canceled = /won't|cancel|duplicate|declined/i.test(`${named(fields.resolution)} ${named(fields.status)}`);
      return cardOf(link, {
        id: issue.key,
        cardId: issue.id,
        title: fields.summary,
        state: done ? (canceled ? "canceled" : "done") : "open",
        url: base ? `${base}/browse/${issue.key}` : null,
        updatedAt: fields.updated,
        closedAt: fields.resolutiondate,
        description: fields.description,
        milestone: list(fields.fixVersions)[0],
      });
    })
    .filter(Boolean);
  return {
    cards,
    more,
    labels: items.flatMap((issue) => (Array.isArray(issue.fields?.labels) ? issue.fields.labels : [])),
    milestones: items.flatMap((issue) => list(issue.fields?.fixVersions)),
  };
}

/** The Settings service reads GitHub with the person's own sign-in and answers the board already in one shape. */
async function githubBoard({ link, call, since }) {
  const data = await call("board", { id: link.id, since: new Date(since).toISOString() });
  return {
    cards: list(data.cards).map((card) => cardOf(link, card)).filter(Boolean),
    more: data.more === true,
    labels: list(data.labels),
    milestones: list(data.milestones),
  };
}

const READERS = { linear: linearBoard, jira: jiraBoard, github: githubBoard };

/** Labels or milestones once each, by name. */
function namesOf(items, most, extra = () => ({})) {
  const found = new Map();
  for (const item of items) {
    const name = plainText(named(item), 100);
    if (!name || found.has(name) || found.size >= most) continue;
    const id = plainText(item?.id, 100);
    found.set(name, { ...(id ? { id } : {}), name, ...extra(item) });
  }
  return [...found.values()];
}

/** Open cards first, then the closed ones by date, at most `BOARD.cards`. */
function kept(cards) {
  const open = cards.filter((card) => card.state === "open");
  const closed = cards.filter((card) => card.state !== "open").sort((a, b) => (b.closedAt ?? "").localeCompare(a.closedAt ?? ""));
  return open.concat(closed).slice(0, BOARD.cards);
}

/**
 * @param {object} deps
 * @param {{ links: Function, call: Function }} deps.transport
 * @returns `readBoard({ project, identity, plan?, fresh? })`, answering
 *   `{ tracker, cards, projects, milestones, labels, limit?, more, unread, at }`. `identity` is `{ userId, email }` of the
 *   person it is read as. What was read is kept for ten minutes, while the links stay the same; `fresh` reads again.
 */
export function createBoardReader({ transport, now = Date.now, log = () => {} }) {
  /** `userId|project|plan` -> the read, in the order last used. */
  const boards = new Map();
  /** What the project links and the person reaches, so that a link taken away or signed out is not served from memory. */
  const signatureOf = (links) => links.map((link) => `${link.server}/${link.id}/${link.state ?? "ok"}`).sort().join();

  async function read({ project, identity }, seen) {
    const at = now();
    const since = at - BOARD.closedDays * DAY_MS;
    const links = await transport.links({ identity, project });
    seen.signature = signatureOf(links);
    const unread = [];
    const answers = [];
    for (const link of links) {
      const failed = (state) => unread.push({ server: link.server, kind: link.kind, name: plainText(link.name, 200) ?? link.id, state });
      if (link.state && link.state !== "ok") {
        failed(link.state);
        continue;
      }
      if (!Object.hasOwn(READERS, link.kind)) continue;
      try {
        const call = (tool, args) => transport.call({ identity, project, link, tool, args });
        answers.push({ link, ...(await READERS[link.kind]({ link, call, since })) });
      } catch (error) {
        log({ level: "warn", msg: "a tracker was not read for a plan", server: link.server, error: error.message });
        failed(error.state ?? "error");
      }
    }
    const cards = answers.flatMap((answer) => answer.cards);
    return {
      tracker: answers[0]?.link.kind ?? null,
      cards: kept(cards),
      projects: answers.map(({ link }) => ({ id: link.id, name: plainText(link.name, 200) ?? link.id, ...(http(link.url) ? { url: link.url } : {}), server: link.server, kind: link.kind, ...(link.site ? { site: link.site } : {}) })),
      milestones: answers.flatMap((answer) => namesOf(answer.milestones, BOARD.milestones, () => ({ project: answer.link.id }))),
      labels: namesOf(answers.flatMap((answer) => answer.labels), BOARD.labels),
      more: cards.length > BOARD.cards || answers.some((answer) => answer.more),
      unread,
      at,
    };
  }

  async function readBoard({ project, identity, plan = null, fresh = false }) {
    const key = `${identity.userId}|${identity.voice ?? ""}|${project}|${plan ?? ""}`;
    let held = boards.get(key);
    if (held && (fresh || now() - held.at >= BOARD.ttlMs)) held = undefined;
    if (held) {
      const links = await transport.links({ identity, project });
      await held.board;
      if (held.signature !== signatureOf(links)) held = undefined;
    }
    if (!held) {
      held = { at: now() };
      held.board = read({ project, identity }, held);
    }
    boards.delete(key);
    boards.set(key, held);
    if (boards.size > BOARD.kept) boards.delete(boards.keys().next().value);
    // What was not read is asked again the next time, not kept.
    held.board.then(
      (board) => board.unread.length && boards.get(key) === held && boards.delete(key),
      () => boards.get(key) === held && boards.delete(key),
    );
    return held.board;
  }

  /** What erasing a person removes here: what was read as them. */
  readBoard.erasePerson = (userId) => {
    for (const key of boards.keys()) if (key.startsWith(`${userId}|`)) boards.delete(key);
  };
  return readBoard;
}
