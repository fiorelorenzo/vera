// The two things the product keeps of a browser's sign-ins, as the one place that decides what leaves the browser's own answer (LOR-775): a cookie as
// `{ domain, name, path, secure, httpOnly, expires }` and nothing else, so its value is never copied and no caller, log line or record downstream can hold
// one; and an open tab as its address and title, from which the caller derives an account and keeps only that.

const MAX_COOKIES = 5000;
const MAX_PAGES = 50;
const MAX_TEXT = 300;

/**
 * @typedef {Object} SessionCookie
 * @property {string} domain - as the browser stores it, a leading dot included.
 * @property {string} name
 * @property {string} path
 * @property {boolean} secure
 * @property {boolean} httpOnly
 * @property {number | null} expires - epoch seconds; null for a session cookie.
 *
 * @typedef {Object} SessionPage
 * @property {string} url
 * @property {string} title
 *
 * @typedef {Object} SessionRead
 * @property {boolean} up - false: the browser is not running, so there is nothing to read and the other two are empty.
 * @property {SessionCookie[]} cookies
 * @property {SessionPage[]} pages
 */

/** Cookie metadata from the browser's own list: an explicit field copy, so a value cannot ride along. */
export function metaOf(cookies) {
  const out = [];
  for (const c of Array.isArray(cookies) ? cookies.slice(0, MAX_COOKIES) : []) {
    if (c === null || typeof c !== "object" || typeof c.name !== "string" || typeof c.domain !== "string") continue;
    const expires = typeof c.expires === "number" && Number.isFinite(c.expires) && c.expires > 0 && c.session !== true ? c.expires : null;
    out.push({ domain: c.domain, name: c.name, path: typeof c.path === "string" ? c.path : "/", secure: c.secure === true, httpOnly: c.httpOnly === true, expires });
  }
  return out;
}

/** The open tabs of a `Target.getTargets` answer: web pages only, address and title. */
export function pagesOf(targetInfos) {
  const out = [];
  for (const t of Array.isArray(targetInfos) ? targetInfos : []) {
    if (t?.type !== "page" || typeof t.url !== "string" || !/^https?:\/\//i.test(t.url)) continue;
    out.push({ url: t.url.slice(0, MAX_TEXT * 4), title: typeof t.title === "string" ? t.title.slice(0, MAX_TEXT) : "" });
    if (out.length >= MAX_PAGES) break;
  }
  return out;
}

