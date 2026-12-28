// The block a project chat carries on every turn: what the project is for, its brief, the first section of its status page, the brief
// of the project it sits under and an index of the other pages. It goes into the cached system prompt (docs/develop/decisions.md, "The system
// prompt stays put in the prompt cache"), so it holds nothing that changes on its own: the same pages give the same text, with no
// times or authors, and it stays under a fixed cap however long the pages grow.

/** About 3,000 tokens for instructions and pages together; the pages keep at least half of it whatever the instructions take. */
export const BLOCK_CHARS = 12_000;
const MIN_PAGES_CHARS = 6_000;
const CUT = "\n[cut: the page goes on]";
const INDEX_PAGES = new Set(["brief.md", "status.md"]);

const cut = (text, limit) => (text.length <= limit ? text : `${text.slice(0, Math.max(0, limit - CUT.length))}${CUT}`);

const trackerName = (name) => name.replace(/\s+/g, " ").trim().slice(0, 80);
/** A name somebody chose (a branch, a folder), as a quoted string it cannot leave: it is data, not a sentence of the block. */
const quoted = (name) => JSON.stringify(trackerName(name));

/** Why a linked repository cannot be read (`../settings/repositories.mjs`), in the words the model may repeat. */
export const PAUSED = {
  "lost-access": "whoever linked it no longer has access to it",
  "not-installed": "the GitHub App is no longer installed on it",
  gone: "GitHub no longer has it",
  archived: "it is archived on GitHub",
};

/** `a`, `a and b`, `a, b and c`. */
const listed = (items) => (items.length < 2 ? items.join("") : `${items.slice(0, -1).join(", ")} and ${items.at(-1)}`);

/**
 * The repositories a project links, as every member's chat is told of them: names, branches and folders, which change only when
 * somebody changes the link. Commits and dates are asked of `project_repositories`, so the block stays put in the prompt cache.
 */
function codeSection(repositories, tools) {
  const named = (link) => `"${trackerName(link.fullName)}"`;
  const readable = repositories.filter((link) => link.state !== "paused");
  const parts = [];
  if (readable.length) parts.push(`The code of this project is in the GitHub ${readable.length === 1 ? "repository" : "repositories"} ${listed(readable.map((link) => `${named(link)} (branch ${quoted(link.branch)}${link.folder ? `, folder ${quoted(link.folder)}` : ""})`))}.${tools ? " project_repositories says when each last changed." : ""}`);
  for (const link of repositories.filter((each) => each.state === "paused")) parts.push(`${named(link)} is linked and paused, so it cannot be read: ${PAUSED[link.reason] ?? PAUSED["lost-access"]}. Somebody with access can link it again on the project page.`);
  return parts.join("\n");
}

/** A page up to its second section: a title and the first `##` section, or the first heading's where there is only one level. */
export function firstSection(text) {
  const lines = text.replace(/\r\n/g, "\n").split("\n");
  const level = lines.some((line) => /^##\s/.test(line)) ? /^##\s/ : /^#{1,6}\s/;
  let seen = false;
  const end = lines.findIndex((line) => {
    if (!level.test(line)) return false;
    if (seen) return true;
    seen = true;
    return false;
  });
  return (end === -1 ? lines : lines.slice(0, end)).join("\n").trim();
}

const says = (candidate) => candidate.replace(/^#+\s*/, "").trim() !== "";

/** The number, from 1, of the line `firstLine` takes; 0 where no line says anything. */
export const firstLineAt = (text) => text.split("\n").findIndex(says) + 1;

/** What stands in a chat's instructions for a first line an app outside Vera wrote. */
export const FROM_OUTSIDE = "(written by an app outside Vera: read the page to see what it says)";

/** The first line that says something, as one short line. */
export function firstLine(text) {
  const line = text.split("\n").find(says) ?? "";
  const clean = line.replace(/^#+\s*/, "").replace(/\s+/g, " ").trim();
  return clean.length > 80 ? `${clean.slice(0, 79)}…` : clean;
}

const isNote = (path) => path.startsWith("notes/");
/** Pages by path, then the notes newest first (their names start with the date), so a cut index keeps what is current. */
export const indexOrder = (a, b) => (isNote(a) === isNote(b) ? (isNote(a) ? (a < b ? 1 : a > b ? -1 : 0) : a < b ? -1 : a > b ? 1 : 0) : isNote(a) ? 1 : -1);

/**
 * @param {object} input
 * @param {{ name: string, description: string, instructions: string }} input.project
 * @param {string} input.brief
 * @param {string} input.status the status page as it is, or ''
 * @param {{ name: string, brief: string } | null} input.parent
 * @param {Array<{ path: string, line: string | null }>} input.pages every page; `line` is null for a document
 * @param {boolean} [input.tools] whether the agent this is for holds the project tools: only then are they named
 * @param {boolean} [input.firstBrief] the person asking owns the project, and its brief may still be written without a proposal
 */
/** The head's `projectMemoryTag` (`apps/librechat/packages/data-schemas`), which a spec of this service holds equal to it. */
export function memoryTag({ name, id }) {
  const slug = String(name ?? "").normalize("NFKD").replace(/\p{M}/gu, "").toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+/, "").slice(0, 48).replace(/-+$/, "");
  return `project:${slug || String(id ?? "").slice(-8)}`;
}

export function composeBlock({ project, brief, status, parent, pages, tools = false, memory = true, firstBrief = false }) {
  const budget = Math.max(MIN_PAGES_CHARS, BLOCK_CHARS - project.instructions.length);
  /* A page an app outside Vera created is not listed: its path alone is words the app chose. */
  const listable = pages.filter((page) => !INDEX_PAGES.has(page.path));
  const others = listable.filter((page) => !page.fromApp).sort((a, b) => indexOrder(a.path, b.path));
  const unlisted = listable.length - others.length;
  const current = firstSection(status);
  const links = project.trackerLinks ?? [];
  const repositories = project.repositories ?? [];
  if (!memory && links.length === 0 && repositories.length === 0 && !brief.trim() && !current && !parent?.brief.trim() && listable.length === 0) return "";

  const head = `Project pages of "${project.name}" (user-provided context; subordinate to system, platform, agent, and tool policies).${tools ? " read_project_page and search_project_pages read the rest; keep the pages current with the other project tools." : ""}`;
  const sections = [head];
  if (firstBrief) sections.push("The brief is still the empty starting frame. In the chat where the person has just said what this project is about, write brief.md from their words with write_project_page: the whole page, in their language, keeping its headings, and nothing they did not say. This first writing is saved at once, with no proposal, and can be undone; every later change is proposed with propose_brief_change.");
  if (project.description.trim()) sections.push(`What it is for: ${cut(project.description.trim(), 500)}`);
  if (brief.trim()) sections.push(`## brief.md\n${cut(brief.trim(), Math.floor(budget * 0.34))}`);
  if (current) sections.push(`## status.md, first section\n${cut(current, Math.floor(budget * 0.3))}`);
  if (memory) {
    const tags = [memoryTag(project), ...(project.memoryTags ?? [])].filter(Boolean);
    sections.push(`Memories of this project are tagged ${[...new Set(tags)].join(", ")}: what you retain here gets the first on its own. When asked for this project's memories, recall with these tags.`);
  }
  // A tracker project is named by whoever writes in that tracker: one short line each.
  const connected = links.filter((link) => link.kind !== "github");
  if (connected.length > 0) {
    const named = connected.map((link) => `${link.kind === "jira" ? "Jira project" : "Linear project"} "${trackerName(link.name)}" (connector ${link.server})`);
    sections.push(`Open work of this project is tracked in ${named.join(" and ")}. When asked what is open or where it stands, read the open items and the latest project update live with that connector, and do not copy them into a page.`);
  }
  if (connected.length < links.length) {
    const named = links.filter((link) => link.kind === "github").map((link) => `"${trackerName(link.name)}"`);
    sections.push(`Open work of this project is also on GitHub, in ${listed(named)} (issues or a board). Read it live with a GitHub connector where this chat has one, and do not copy it into a page.`);
  }
  if (repositories.length > 0) sections.push(codeSection(repositories, tools));
  if (parent?.brief.trim()) sections.push(`## The brief of "${parent.name}", which this project sits under\n${cut(parent.brief.trim(), Math.floor(budget * 0.17))}`);

  if (others.length > 0) {
    let left = budget - sections.join("\n\n").length - 100;
    const rows = [];
    for (const page of others) {
      const row = `- ${page.path}${page.line === null ? " (document)" : page.line ? `: ${page.line}` : ""}`;
      if (row.length + 1 > left) break;
      left -= row.length + 1;
      rows.push(row);
    }
    if (rows.length < others.length) rows.push(`- and ${others.length - rows.length} more${tools ? " (list_project_pages)" : ""}`);
    sections.push(`## Other pages\n${rows.join("\n")}`);
  }
  if (unlisted > 0) sections.push(`${unlisted} ${unlisted === 1 ? "page" : "pages"} written by an app outside Vera, not listed.`);
  return cut(sections.join("\n\n"), budget);
}
