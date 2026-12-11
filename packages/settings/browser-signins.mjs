// What a browser profile is signed in to, worked out from what the browser shows of itself (LOR-775): cookie names, domains and expiry, and the open
// tabs' addresses and titles. Pure: no network, no file, no clock but the `now` it is given.
//
// A known service (`known-services.mjs`) is signed in when one live cookie of its session names is on one of its hosts. Any other site with a live
// HttpOnly cookie that looks like a session is listed by its host, "signed in, account unknown". A cookie that expired is not a sign-in. The account is
// read only where the table says how and an open tab shows it; one that was seen before and is not on screen now is kept while the service stays
// signed in, and goes with it.
//
// What comes out is `{ key, name, site, account, known, expiresAt, since }` per sign-in: a service, an account (an email, a workspace name or site
// name: a short string taken from a tab's address or title, or a cookie's domain), when the longest-lived session cookie ends, and when it was first
// seen. No cookie value is ever an input, so none can be an output.
import { KNOWN_SERVICES, NOT_SESSION, SESSION_LIKE, serviceOfHost } from "./known-services.mjs";

const MAX_SITES = 30;
const MAX_ACCOUNT = 80;
const SECOND_LEVEL = new Set(["co", "com", "org", "net", "gov", "edu", "ac"]);

// eslint-disable-next-line no-control-regex
const CONTROL = /[\u0000-\u001f\u007f]/g;
const cleanAccount = (text) => String(text).replace(CONTROL, " ").trim().slice(0, MAX_ACCOUNT);
const bare = (domain) => String(domain).trim().toLowerCase().replace(/^\./, "");

/** The site a cookie domain belongs to: the last two labels, three under a `co.uk`-shaped suffix; null for an address or a name with no dot. */
function siteOf(host) {
  const h = bare(host).replace(/^www\./, "");
  if (!h.includes(".") || /^[\d.]+$/.test(h) || h.includes(":")) return null;
  const labels = h.split(".");
  const take = labels.length >= 3 && labels.at(-1).length === 2 && SECOND_LEVEL.has(labels.at(-2)) ? 3 : 2;
  return labels.slice(-take).join(".");
}

const sessionLike = (cookie) => cookie.httpOnly === true && SESSION_LIKE.test(cookie.name) && !NOT_SESSION.test(cookie.name);

/**
 * @param {{
 *   cookies: Array<{ domain: string, name: string, httpOnly?: boolean, expires?: number | null }>,
 *   pages?: Array<{ url: string, title: string }>,
 *   now: Date,
 *   previous?: Array<{ key: string, account: string | null, since: string }>,
 * }} input
 * @returns {Array<{ key: string, name: string, site: string, account: string | null, known: boolean, expiresAt: string | null, since: string }>}
 */
export function detectSignIns({ cookies, pages = [], now, previous = [] }) {
  const at = now.getTime() / 1000;
  const live = (Array.isArray(cookies) ? cookies : []).filter((c) => c && typeof c.name === "string" && typeof c.domain === "string" && (c.expires === null || c.expires === undefined || c.expires > at));

  /** @type {Map<string, { service: object | null, site: string, hosts: Set<string>, expires: Array<number | null> }>} */
  const found = new Map();
  const note = (key, service, site, host, cookie) => {
    const entry = found.get(key) ?? { service, site, hosts: new Set(), expires: [] };
    entry.hosts.add(host);
    entry.expires.push(typeof cookie.expires === "number" && cookie.expires > 0 ? cookie.expires : null);
    found.set(key, entry);
  };
  for (const cookie of live) {
    const host = bare(cookie.domain);
    const service = serviceOfHost(host);
    if (service) {
      if (service.names?.includes(cookie.name) || (service.pattern === true && sessionLike(cookie))) note(service.key, service, service.site, host, cookie);
    } else if (sessionLike(cookie)) {
      const site = siteOf(host);
      if (site) note(`site:${site}`, null, site, host, cookie);
    }
  }

  const now0 = now.toISOString();
  const was = (key, account) => previous.find((p) => p.key === key && p.account === account);
  const items = [];
  for (const service of KNOWN_SERVICES) {
    const entry = found.get(service.key);
    if (!entry) continue;
    const seen = (service.accounts?.({ pages, hosts: [...entry.hosts] }) ?? []).map(cleanAccount).filter(Boolean);
    const remembered = previous.filter((p) => p.key === service.key && p.account !== null).map((p) => p.account);
    const accounts = seen.length > 0 ? seen : remembered.slice(0, 5);
    const persistent = entry.expires.filter((e) => e !== null);
    const expiresAt = persistent.length > 0 ? new Date(Math.max(...persistent) * 1000).toISOString() : null;
    for (const account of accounts.length > 0 ? accounts : [null]) {
      items.push({ key: service.key, name: service.name, site: service.site, account, known: true, expiresAt, since: was(service.key, account)?.since ?? was(service.key, null)?.since ?? now0 });
    }
  }
  const sites = [...found.entries()].filter(([, e]) => e.service === null).sort((a, b) => a[1].site.localeCompare(b[1].site)).slice(0, MAX_SITES);
  for (const [key, entry] of sites) {
    const persistent = entry.expires.filter((e) => e !== null);
    items.push({ key, name: entry.site, site: entry.site, account: null, known: false, expiresAt: persistent.length > 0 ? new Date(Math.max(...persistent) * 1000).toISOString() : null, since: was(key, null)?.since ?? now0 });
  }
  return items;
}
