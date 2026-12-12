// The MCP tool surface over the pages. Answers are JSON text: a page body travels as a string
// field, so nothing in it can be mistaken for the envelope around it.
import { LIMITS } from "./pages.mjs";

// A caller-supplied name echoed in an error is cut short, so a huge key cannot bloat the answer.
const echo = (value) => String(value).slice(0, 64);
const ok = (value) => ({ isError: false, text: JSON.stringify(value, null, 2) });
const fail = (text) => ({ isError: true, text });

const ID = { type: "string", description: "The page id from page_create or page_list" };
const BASE = { type: "integer", minimum: 1, description: "The revision you last read (page_read or the answer to your last write). Refused with a conflict if the page has moved on." };

const ALLOWED = {
  page_create: ["title", "content", "parentId"],
  page_read: ["id"],
  page_list: ["parentId", "query"],
  page_edit: ["id", "baseRevision", "title", "content", "find", "replace"],
  page_delete: ["id", "baseRevision"],
  page_history: ["id", "revision"],
  page_restore: ["id", "revision", "baseRevision"],
};

const shown = (p) => ({ id: p.id, title: p.title, parentId: p.parentId, revision: p.revision, createdAt: p.createdAt, updatedAt: p.updatedAt });

/**
 * `authorize(headers)` says who is calling (`{ ok: true, caller }` or `{ ok: false, reason }`, `serviceAccess`): the person is read
 * from the signed identity header of the call and from nowhere else, never from an argument.
 */
export function createTools({ pages, authorize }) {
  const definitions = [
    {
      name: "page_create",
      description: `Save a new page: a titled text document (a draft, a note, a plan). Returns its id and revision 1. content is plain text or markdown, up to 200 KiB; title up to ${LIMITS.titleChars} characters. parentId nests it under another page (at most ${LIMITS.depth} levels). At most ${LIMITS.pages} pages.`,
      inputSchema: { type: "object", properties: { title: { type: "string" }, content: { type: "string", description: "Defaults to empty" }, parentId: { type: "string", description: "Id of the parent page" } }, required: ["title"], additionalProperties: false },
    },
    { name: "page_read", description: "Read a page: title, content, revision and updatedAt. Read it right before you edit it: the revision it returns is the baseRevision your edit must send.", inputSchema: { type: "object", properties: { id: ID }, required: ["id"], additionalProperties: false } },
    {
      name: "page_list",
      description: `List pages (id, title, parentId, revision, updatedAt), newest change first, at most ${LIMITS.listResults}. parentId limits it to the children of that page, or "root" for top-level pages. query is a case-insensitive substring search over titles and contents.`,
      inputSchema: { type: "object", properties: { parentId: { type: "string" }, query: { type: "string" } }, additionalProperties: false },
    },
    {
      name: "page_edit",
      description: "Change a page. baseRevision is REQUIRED: if the page is not at that revision the call is refused with a conflict that names the current revision, and nothing is written; re-read the page and redo your change on top of it. Two forms: send title and/or content (replaces the whole body), or find and replace (replaces the one place where find occurs exactly once; refused on zero or several matches). Prefer find and replace for a small change: a whole-content rewrite loses whatever someone else added in between. On success the revision goes up by 1 and the previous body is kept in the history.",
      inputSchema: {
        type: "object",
        properties: { id: ID, baseRevision: BASE, title: { type: "string" }, content: { type: "string" }, find: { type: "string", description: "Exact text to replace; must occur exactly once" }, replace: { type: "string", description: "Replacement text; empty deletes the match" } },
        required: ["id", "baseRevision"],
        additionalProperties: false,
      },
    },
    { name: "page_delete", description: "Delete a page for good, with its history. baseRevision is required like in page_edit. A page that has children cannot be deleted.", inputSchema: { type: "object", properties: { id: ID, baseRevision: BASE }, required: ["id", "baseRevision"], additionalProperties: false } },
    {
      name: "page_history",
      description: `The previous revisions kept for a page (the last ${LIMITS.history}): revision, title, updatedAt, size. With revision, returns that revision's full title and content instead.`,
      inputSchema: { type: "object", properties: { id: ID, revision: { type: "integer", minimum: 1 } }, required: ["id"], additionalProperties: false },
    },
    {
      name: "page_restore",
      description: "Write an old revision's title and content back as a NEW revision (the history is never rewritten). baseRevision is the page's current revision, required like in page_edit.",
      inputSchema: { type: "object", properties: { id: ID, revision: { type: "integer", minimum: 1, description: "A revision from page_history" }, baseRevision: BASE }, required: ["id", "revision", "baseRevision"], additionalProperties: false },
    },
  ];

  const answer = (result, shape) => (result.ok ? ok(shape(result)) : fail(result.error));

  async function call(name, args, ctx) {
    // Own keys only: `constructor`, `toString` or `__proto__` are not tools.
    const allowed = typeof name === "string" && Object.hasOwn(ALLOWED, name) ? ALLOWED[name] : null;
    if (!allowed) return fail(`unknown tool: ${echo(name)}`);
    if (args === null || typeof args !== "object" || Array.isArray(args)) return fail("arguments must be an object");
    const unknown = Object.keys(args).filter((k) => !allowed.includes(k));
    if (unknown.length) return fail(`unknown argument(s) for ${name}: ${unknown.slice(0, 8).map(echo).join(", ")}${unknown.length > 8 ? ", ..." : ""}; allowed: ${allowed.join(", ")}`);
    const who = authorize(ctx?.headers ?? {});
    if (!who.ok) return fail(who.reason);
    const caller = who.caller;
    switch (name) {
      case "page_create":
        return answer(await pages.create(args, caller), (r) => ({ ...shown(r.page) }));
      case "page_read":
        return answer(pages.read(args.id, caller), (r) => ({ ...shown(r.page), content: r.page.content }));
      case "page_list":
        return answer(pages.list(args, caller), (r) => ({ total: r.total, shown: r.pages.length, pages: r.pages }));
      case "page_edit":
        return answer(await pages.edit(args, caller), (r) => shown(r.page));
      case "page_delete":
        return answer(await pages.delete(args, caller), (r) => ({ deleted: r.page.id, title: r.page.title, lastRevision: r.page.revision }));
      case "page_history":
        return answer(pages.history(args, caller), (r) => (r.version ? { current: r.current, ...r.version } : { id: r.id, current: r.current, kept: r.kept }));
      case "page_restore":
        return answer(await pages.restore(args, caller), (r) => ({ ...shown(r.page), restoredFrom: r.restoredFrom }));
    }
  }
  return { definitions, call };
}
