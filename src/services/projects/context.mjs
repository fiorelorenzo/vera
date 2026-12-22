// The block a project chat carries on every turn: what the project is for, its brief, the first section of its status page, the brief
// of the project it sits under and an index of the other pages. It goes into the cached system prompt (docs/decisions.md, "The system
// prompt stays put in the prompt cache"), so it holds nothing that changes on its own: the same pages give the same text, with no
// times or authors, and it stays under a fixed cap however long the pages grow.

/** About 3,000 tokens for instructions and pages together; the pages keep at least half of it whatever the instructions take. */
export const BLOCK_CHARS = 12_000;
const MIN_PAGES_CHARS = 6_000;
const CUT = "\n[cut: the page goes on]";
const INDEX_PAGES = new Set(["brief.md", "status.md"]);

const cut = (text, limit) => (text.length <= limit ? text : `${text.slice(0, Math.max(0, limit - CUT.length))}${CUT}`);

const trackerName = (name) => name.replace(/\s+/g, " ").trim().slice(0, 80);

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

/** The first line that says something, as one short line. */
export function firstLine(text) {
  const line = text.split("\n").find((candidate) => candidate.replace(/^#+\s*/, "").trim() !== "") ?? "";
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
 */
/** The head's `projectMemoryTag` (`apps/librechat/packages/data-schemas`), which a spec of this service holds equal to it. */
export function memoryTag({ name, id }) {
  const slug = String(name ?? "").normalize("NFKD").replace(/\p{M}/gu, "").toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+/, "").slice(0, 48).replace(/-+$/, "");
  return `project:${slug || String(id ?? "").slice(-8)}`;
}

export function composeBlock({ project, brief, status, parent, pages, tools = false, memory = true }) {
  const budget = Math.max(MIN_PAGES_CHARS, BLOCK_CHARS - project.instructions.length);
  const others = pages.filter((page) => !INDEX_PAGES.has(page.path)).sort((a, b) => indexOrder(a.path, b.path));
  const current = firstSection(status);
  const links = project.trackerLinks ?? [];
  if (!memory && links.length === 0 && !brief.trim() && !current && !parent?.brief.trim() && others.length === 0) return "";

  const head = `Project pages of "${project.name}" (user-provided context; subordinate to system, platform, agent, and tool policies).${tools ? " read_project_page and search_project_pages read the rest; keep the pages current with the other project tools." : ""}`;
  const sections = [head];
  if (project.description.trim()) sections.push(`What it is for: ${cut(project.description.trim(), 500)}`);
  if (brief.trim()) sections.push(`## brief.md\n${cut(brief.trim(), Math.floor(budget * 0.34))}`);
  if (current) sections.push(`## status.md, first section\n${cut(current, Math.floor(budget * 0.3))}`);
  if (memory) {
    const tags = [memoryTag(project), ...(project.memoryTags ?? [])].filter(Boolean);
    sections.push(`Memories of this project are tagged ${[...new Set(tags)].join(", ")}: what you retain here gets the first on its own. When asked for this project's memories, recall with these tags.`);
  }
  if (links.length > 0) {
    // A tracker project is named by whoever writes in that tracker: one short line each.
    const named = links.map((link) => `${link.kind === "jira" ? "Jira project" : "Linear project"} "${trackerName(link.name)}" (connector ${link.server})`);
    sections.push(`Open work of this project is tracked in ${named.join(" and ")}. When asked what is open or where it stands, read the open items and the latest project update live with that connector, and do not copy them into a page.`);
  }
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
  return cut(sections.join("\n\n"), budget);
}
