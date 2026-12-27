// Pages: titled text documents with a parent, a revision number and a bounded history. The
// whole point is the version check: every change names the revision it was made from, and a
// change made from any other revision is refused without writing, so a writer that read the page
// before someone else's edit can never overwrite it. Content is data. Nothing here interprets it,
// renders it or fetches anything it mentions.
//
// Whose it is: a page carries the `userId` of the person whose conversation created it
// (the signed identity of the call, `access.stamp`), and a page with none is nobody's: none is created without one,
// and the ones an earlier release wrote are given to the owner as the service starts (`../../erasure/unowned.mjs`). Every call that serves a person takes its caller last and sees only
// the pages that person owns: another person's id is "no page with id" like one that never existed, a parent has to be
// one's own, and the count and size caps are each person's own, so one person filling theirs never refuses another.
import { newId } from "./store.mjs";

export const LIMITS = {
  contentBytes: 200 * 1024,
  titleChars: 200,
  pages: 500,
  depth: 4,
  history: 20,
  listResults: 50,
  totalBytes: 64 * 1024 * 1024,
};

const ID = /^[0-9a-f]{16}$/;
const ROOT = "root";
const fail = (error) => ({ ok: false, error });

function checkTitle(title) {
  if (typeof title !== "string" || title.trim() === "") return "title must be a non-empty string";
  if (title.length > LIMITS.titleChars) return `title is ${title.length} characters, the limit is ${LIMITS.titleChars}`;
  if (/[\u0000-\u001f\u007f]/.test(title)) return "title must be one line without control characters";
  return null;
}

function checkContent(content) {
  if (typeof content !== "string") return "content must be a string";
  const bytes = Buffer.byteLength(content, "utf8");
  if (bytes > LIMITS.contentBytes) return `content is ${bytes} bytes, the limit is ${LIMITS.contentBytes} (200 KiB)`;
  return null;
}

function checkRevision(value, name) {
  return Number.isInteger(value) && value >= 1 ? null : `${name} must be a whole number from 1 (the revision page_read returned)`;
}

const findPage = (pages, id) => (typeof id === "string" && ID.test(id) ? pages.find((p) => p.id === id) ?? null : null);
const noPage = (id) => fail(`no page with id ${typeof id === "string" ? JSON.stringify(id.slice(0, 64)) : `of type ${typeof id}`}`);
const conflict = (page, base) =>
  fail(`conflict: page ${page.id} is at revision ${page.revision}, not ${base}. Someone else changed it since you read it; nothing was written. Call page_read, redo the change on top of revision ${page.revision}, and send baseRevision ${page.revision}.`);

function depthOf(pages, page) {
  let depth = 1;
  for (let at = page; at.parentId; depth++) {
    at = pages.find((p) => p.id === at.parentId);
    if (!at || depth > LIMITS.depth + pages.length) throw new Error("the page tree is broken (missing parent or a cycle)");
  }
  return depth;
}

const bytesOf = (page) => Buffer.byteLength(page.content, "utf8") + page.history.reduce((n, h) => n + Buffer.byteLength(h.content, "utf8"), 0);
const totalBytes = (pages) => pages.reduce((n, p) => n + bytesOf(p), 0);

const meta = (p) => ({ id: p.id, title: p.title, parentId: p.parentId, revision: p.revision, updatedAt: p.updatedAt });

/** The page after a change: the old body is pushed onto the history (newest last, capped). */
function revise(page, { title, content }, now) {
  const history = [...page.history, { revision: page.revision, title: page.title, content: page.content, updatedAt: page.updatedAt }].slice(-LIMITS.history);
  return { ...page, title, content, revision: page.revision + 1, updatedAt: now, history };
}

function replaceAt(pages, next) {
  return pages.map((p) => (p.id === next.id ? next : p));
}

/** A write that would take the stored text over the cap is refused; shrinking is always allowed. */
function withinTotal(before, after) {
  const total = totalBytes(after);
  return total <= LIMITS.totalBytes || total <= totalBytes(before) ? null : `the pages hold ${total} bytes with this change, over the ${LIMITS.totalBytes} byte cap (history included); delete pages that are no longer needed`;
}

/**
 * @param {object} deps
 * @param {ReturnType<import("./store.mjs").createPageStore>} deps.store
 * @param {() => string} [deps.now]
 * @param {{ owns: (page: { userId?: string }, caller: object) => boolean, stamp: (caller: object) => object }} deps.access who owns what (`serviceAccess`)
 */
export function createPages({ store, now = () => new Date().toISOString(), access }) {
  /** The pages `caller` owns. */
  const mine = (pages, caller) => pages.filter((p) => access.owns(p, caller));
  return {
    create({ title, content = "", parentId }, caller) {
      const bad = checkTitle(title) ?? checkContent(content);
      if (bad) return Promise.resolve(fail(bad));
      if (parentId !== undefined && (typeof parentId !== "string" || !ID.test(parentId))) return Promise.resolve(fail("parentId must be a page id from page_list"));
      return store.update((pages) => {
        if (mine(pages, caller).length >= LIMITS.pages) return { result: fail(`there are already ${LIMITS.pages} pages, the limit; delete one first`) };
        let depth = 1;
        if (parentId !== undefined) {
          const parent = findPage(mine(pages, caller), parentId);
          if (!parent) return { result: noPage(parentId) };
          depth = depthOf(pages, parent) + 1;
          if (depth > LIMITS.depth) return { result: fail(`pages nest at most ${LIMITS.depth} levels deep, and ${parentId} is already at level ${depth - 1}`) };
        }
        let id = newId();
        while (pages.some((p) => p.id === id)) id = newId();
        const at = now();
        const page = { id, title, content, parentId: parentId ?? null, revision: 1, createdAt: at, updatedAt: at, history: [], ...access.stamp(caller) };
        const next = [...pages, page];
        const over = withinTotal(mine(pages, caller), mine(next, caller));
        if (over) return { result: fail(over) };
        return { pages: next, result: { ok: true, page } };
      });
    },

    /** Removes every page stamped with exactly this account id, with its kept revisions; how many there were. */
    erase(userId) {
      return store.update((pages) => {
        const kept = pages.filter((p) => p.userId !== userId);
        const count = pages.length - kept.length;
        return count > 0 ? { pages: kept, result: count } : { result: 0 };
      });
    },

    /** How many pages are still stamped with this account id. */
    countOf: (userId) => store.all().filter((p) => p.userId === userId).length,

    read(id, caller) {
      const page = findPage(mine(store.all(), caller), id);
      return page ? { ok: true, page } : noPage(id);
    },

    list({ parentId, query } = {}, caller) {
      if (parentId !== undefined && (typeof parentId !== "string" || (parentId !== ROOT && !ID.test(parentId)))) return fail(`parentId must be a page id, or "${ROOT}" for top-level pages`);
      if (query !== undefined && typeof query !== "string") return fail("query must be a string");
      const needle = query?.toLowerCase();
      const matched = mine(store.all(), caller)
        .filter((p) => parentId === undefined || (parentId === ROOT ? p.parentId === null : p.parentId === parentId))
        .filter((p) => !needle || p.title.toLowerCase().includes(needle) || p.content.toLowerCase().includes(needle))
        .sort((a, b) => (a.updatedAt < b.updatedAt ? 1 : a.updatedAt > b.updatedAt ? -1 : 0));
      return { ok: true, pages: matched.slice(0, LIMITS.listResults).map(meta), total: matched.length };
    },

    /** Whole-body form (`title` and/or `content`) or patch form (`find` + `replace`), never both. */
    edit({ id, baseRevision, title, content, find, replace }, caller) {
      const badRev = checkRevision(baseRevision, "baseRevision");
      if (badRev) return Promise.resolve(fail(badRev));
      const patch = find !== undefined || replace !== undefined;
      if (patch && (title !== undefined || content !== undefined)) return Promise.resolve(fail("send either title/content or find/replace, not both"));
      if (patch) {
        if (typeof find !== "string" || find === "") return Promise.resolve(fail("find must be a non-empty string"));
        if (typeof replace !== "string") return Promise.resolve(fail("replace must be a string (it may be empty to delete the matched text)"));
      } else {
        if (title === undefined && content === undefined) return Promise.resolve(fail("nothing to change: send title, content, or find with replace"));
        const bad = (title !== undefined && checkTitle(title)) || (content !== undefined && checkContent(content));
        if (bad) return Promise.resolve(fail(bad));
      }
      return store.update((pages) => {
        const page = findPage(mine(pages, caller), id);
        if (!page) return { result: noPage(id) };
        if (page.revision !== baseRevision) return { result: conflict(page, baseRevision) };
        let nextContent = content ?? page.content;
        if (patch) {
          const first = page.content.indexOf(find);
          if (first === -1) return { result: fail(`find text not found in page ${page.id} at revision ${page.revision}; nothing was written. Call page_read and copy the text exactly.`) };
          if (page.content.indexOf(find, first + find.length) !== -1) {
            let count = 0;
            for (let at = page.content.indexOf(find); at !== -1; at = page.content.indexOf(find, at + find.length)) count++;
            return { result: fail(`find text occurs ${count} times in page ${page.id}; it must occur exactly once. Nothing was written. Include more surrounding text in find.`) };
          }
          nextContent = page.content.slice(0, first) + replace + page.content.slice(first + find.length);
          const bad = checkContent(nextContent);
          if (bad) return { result: fail(`the patched ${bad}`) };
        }
        const nextTitle = title ?? page.title;
        if (nextTitle === page.title && nextContent === page.content) return { result: fail(`nothing to change: the page already has this title and content; revision stays ${page.revision}`) };
        const next = replaceAt(pages, revise(page, { title: nextTitle, content: nextContent }, now()));
        const over = withinTotal(mine(pages, caller), mine(next, caller));
        if (over) return { result: fail(over) };
        return { pages: next, result: { ok: true, page: next.find((p) => p.id === page.id) } };
      });
    },

    delete({ id, baseRevision }, caller) {
      const badRev = checkRevision(baseRevision, "baseRevision");
      if (badRev) return Promise.resolve(fail(badRev));
      return store.update((pages) => {
        const page = findPage(mine(pages, caller), id);
        if (!page) return { result: noPage(id) };
        if (page.revision !== baseRevision) return { result: conflict(page, baseRevision) };
        const children = pages.filter((p) => p.parentId === page.id);
        if (children.length > 0) return { result: fail(`page ${page.id} has ${children.length} child page(s) (${children.map((c) => c.id).join(", ")}); delete them first. Nothing was written.`) };
        return { pages: pages.filter((p) => p.id !== page.id), result: { ok: true, page } };
      });
    },

    /** The kept revisions, oldest first, without bodies; with `revision`, that one body. */
    history({ id, revision } = {}, caller) {
      const badRev = revision !== undefined && checkRevision(revision, "revision");
      if (badRev) return fail(badRev);
      const page = findPage(mine(store.all(), caller), id);
      if (!page) return noPage(id);
      if (revision !== undefined) {
        const old = page.history.find((h) => h.revision === revision);
        return old ? { ok: true, current: page.revision, version: old } : fail(`revision ${revision} is not kept for page ${page.id}; kept: ${page.history.map((h) => h.revision).join(", ") || "none"}`);
      }
      return {
        ok: true,
        id: page.id,
        current: page.revision,
        kept: page.history.map((h) => ({ revision: h.revision, title: h.title, updatedAt: h.updatedAt, bytes: Buffer.byteLength(h.content, "utf8") })),
      };
    },

    /** An old body written as a new revision: the history only ever grows forward. */
    restore({ id, revision, baseRevision }, caller) {
      const badRev = checkRevision(baseRevision, "baseRevision") ?? checkRevision(revision, "revision");
      if (badRev) return Promise.resolve(fail(badRev));
      return store.update((pages) => {
        const page = findPage(mine(pages, caller), id);
        if (!page) return { result: noPage(id) };
        if (page.revision !== baseRevision) return { result: conflict(page, baseRevision) };
        const old = page.history.find((h) => h.revision === revision);
        if (!old) return { result: fail(`revision ${revision} is not kept for page ${page.id}; kept: ${page.history.map((h) => h.revision).join(", ") || "none"}`) };
        const next = replaceAt(pages, revise(page, { title: old.title, content: old.content }, now()));
        const over = withinTotal(mine(pages, caller), mine(next, caller));
        if (over) return { result: fail(over) };
        return { pages: next, result: { ok: true, page: next.find((p) => p.id === page.id), restoredFrom: revision } };
      });
    },

    stats: () => ({ pages: store.all().length, bytes: totalBytes(store.all()) }),
  };
}
