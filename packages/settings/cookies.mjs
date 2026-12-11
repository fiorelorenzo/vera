// A cookie export a person pastes or uploads into the Settings area, parsed into the one shape the browser adapter takes
// (`importCookies` in packages/harness/browser-profiles.mjs). Pure: no file, no network, no clock but the `now` it is given.
//
// Two formats, both what a browser extension writes:
//   1. Netscape / curl `cookies.txt`: seven tab-separated columns (domain, include-subdomains, path, secure, expiry, name, value);
//      a `#HttpOnly_` prefix on the domain marks an HttpOnly cookie, any other line starting with `#` and every blank line is a
//      comment. A row of six columns has no value and is skipped, never guessed at.
//   2. JSON: an array of `{ domain, name, value, path, secure, httpOnly, expirationDate | expires | expiry, session, hostOnly,
//      sameSite }` (EditThisCookie, Cookie-Editor, "Get cookies.txt LOCALLY" JSON) or `{ cookies: [...] }` (a Playwright storage state).
//
// What is refused (the whole file, a `bad_cookie_file` 422 with one plain sentence): no text, text over 2 MB, a file that holds
// control characters outside line breaks and tabs (a binary), neither format, JSON that is not an array or `{ cookies }`, more
// than 5000 cookies, and a cookie whose name is empty, whose name, value or domain holds a control character or a line break,
// whose domain is not a host name or an IP address, or whose path does not start with `/`. One of those means the file is not
// what it says it is, so none of it is used. What is dropped, counted and never fatal: a cookie that has already expired, and a
// row that is not a cookie at all (wrong column count, not an object, a field of the wrong type, a name Chrome cannot hold).
// A file with nothing usable left is refused.
//
// A cookie's name or value is never in an error, a problem or a count: messages name a line or an entry number only.
import { ChangeError } from "./changes.mjs";

export const MAX_TEXT_BYTES = 2 * 1024 * 1024;
export const MAX_COOKIES = 5000;
const MAX_PROBLEMS = 5;
// Chrome's own ceiling for a name and value together.
const MAX_PAIR_BYTES = 4096;

const BAD_FILE = (message) => new ChangeError(message, { code: "bad_cookie_file", status: 422 });

// Controls other than tab, line feed and carriage return: what a text export never has and a binary always does.
// eslint-disable-next-line no-control-regex
const BINARY = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/;
// eslint-disable-next-line no-control-regex
const CONTROL = /[\u0000-\u001f\u007f]/;
const HOSTNAME = /^\.?[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?(?:\.[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?)*$/;
const BAD_NAME = /[\s;,=]/;

const SAME_SITE = { no_restriction: "None", none: "None", lax: "Lax", strict: "Strict" };

const stripDot = (host) => host.replace(/^\./, "");

/** The domains of a list of cookies, leading dot removed, most cookies first: `[{ domain, count }]`. */
export function domainsOf(cookies) {
  const counts = new Map();
  for (const c of cookies) counts.set(stripDot(c.domain), (counts.get(stripDot(c.domain)) ?? 0) + 1);
  return [...counts.entries()].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0])).map(([domain, count]) => ({ domain, count }));
}

/**
 * One cookie from its fields, or what is wrong with it. A refusal throws; a row that is not a usable cookie returns `{ skip }`.
 * `where` names the line or entry for a message ("Line 4", "Entry 4").
 */
function build(raw, where, nowSeconds) {
  const { name, value, domain, path, secure, httpOnly, sameSite, expires, session, hostOnly, subdomains } = raw;
  if (typeof name !== "string" || typeof value !== "string" || typeof domain !== "string") return { skip: `${where} has no name, value or domain in the form a cookie has them.` };
  if (name === "") throw BAD_FILE(`${where} has a cookie with no name, so the file was not used.`);
  if (CONTROL.test(name) || CONTROL.test(value) || CONTROL.test(domain)) throw BAD_FILE(`${where} has a control character or a line break inside a cookie, so the file was not used.`);
  let host = domain.trim().toLowerCase();
  if (host.length > 253 || !HOSTNAME.test(host)) throw BAD_FILE(`${where} has a domain that is not a host name or an IP address, so the file was not used.`);
  const cookiePath = path === undefined || path === "" ? "/" : path;
  if (typeof cookiePath !== "string" || !cookiePath.startsWith("/")) {
    if (typeof cookiePath !== "string") return { skip: `${where} has a path that is not text.` };
    throw BAD_FILE(`${where} has a path that does not start with a slash, so the file was not used.`);
  }
  if (CONTROL.test(cookiePath)) throw BAD_FILE(`${where} has a control character or a line break inside a cookie, so the file was not used.`);
  if (BAD_NAME.test(name) || Buffer.byteLength(name) + Buffer.byteLength(value) > MAX_PAIR_BYTES) return { skip: `${where} is a cookie a browser cannot hold (its name has a space or separator, or it is too large).` };
  if (typeof secure !== "boolean" || typeof httpOnly !== "boolean") return { skip: `${where} has a secure or HttpOnly flag that is not true or false.` };

  // A leading dot means "this host and its subdomains"; the flag the exporter wrote about it wins over how the domain is spelled.
  if (subdomains === true || hostOnly === false) host = host.startsWith(".") ? host : `.${host}`;
  else if (subdomains === false || hostOnly === true) host = stripDot(host);

  let expiry;
  if (session !== true && expires !== undefined && expires !== null) {
    if (typeof expires !== "number" || !Number.isFinite(expires)) return { skip: `${where} has an expiry that is not a number.` };
    // Some exporters write milliseconds. No cookie lives to the year 5138, so a number that large is not seconds.
    const seconds = expires > 1e11 ? expires / 1000 : expires;
    if (seconds > 0) {
      if (seconds <= nowSeconds) return { expired: true };
      expiry = seconds;
    }
  }
  const cookie = { name, value, domain: host, path: cookiePath, secure, httpOnly };
  const site = typeof sameSite === "string" ? SAME_SITE[sameSite.toLowerCase()] : undefined;
  if (site) cookie.sameSite = site;
  if (expiry !== undefined) cookie.expires = expiry;
  return { cookie };
}

function parseNetscape(text, nowSeconds) {
  const out = { cookies: [], total: 0, expired: 0, skipped: 0, problems: [] };
  const lines = text.split(/\r\n|\n|\r/);
  for (let i = 0; i < lines.length; i++) {
    let line = lines[i];
    if (line.trim() === "") continue;
    let httpOnly = false;
    if (line.startsWith("#HttpOnly_")) {
      httpOnly = true;
      line = line.slice("#HttpOnly_".length);
    } else if (line.trimStart().startsWith("#")) continue;
    const where = `Line ${i + 1}`;
    out.total += 1;
    if (out.total > MAX_COOKIES) throw BAD_FILE(`This file has more than ${MAX_COOKIES} cookies; export only the sites you need.`);
    const cols = line.split("\t");
    if (cols.length !== 7) {
      out.skipped += 1;
      out.problems.push(`${where} does not have the seven columns of a cookies.txt row (a row with no value is skipped), so it was skipped.`);
      continue;
    }
    const [domain, flag, path, secure, expiry, name, value] = cols;
    const flagOf = (text) => (/^true$/i.test(text.trim()) ? true : /^false$/i.test(text.trim()) ? false : undefined);
    const exp = Number(expiry.trim());
    const built = build({ name, value, domain, path, secure: flagOf(secure), httpOnly, subdomains: flagOf(flag), expires: expiry.trim() === "" || !Number.isFinite(exp) ? Number.NaN : exp }, where, nowSeconds);
    take(out, built);
  }
  return out;
}

function take(out, built) {
  if (built.cookie) out.cookies.push(built.cookie);
  else if (built.expired) out.expired += 1;
  else {
    out.skipped += 1;
    out.problems.push(built.skip);
  }
}

function parseJson(text, nowSeconds) {
  let data;
  try {
    data = JSON.parse(text);
  } catch {
    throw BAD_FILE("This looks like JSON but it is not valid JSON, so nothing was read.");
  }
  const list = Array.isArray(data) ? data : data !== null && typeof data === "object" && Array.isArray(data.cookies) ? data.cookies : null;
  if (list === null) throw BAD_FILE("This JSON is neither a list of cookies nor an object with a `cookies` list.");
  if (list.length > MAX_COOKIES) throw BAD_FILE(`This file has more than ${MAX_COOKIES} cookies; export only the sites you need.`);
  const out = { cookies: [], total: list.length, expired: 0, skipped: 0, problems: [] };
  list.forEach((entry, i) => {
    const where = `Entry ${i + 1}`;
    if (entry === null || typeof entry !== "object" || Array.isArray(entry)) {
      out.skipped += 1;
      out.problems.push(`${where} is not a cookie object, so it was skipped.`);
      return;
    }
    const expires = entry.expirationDate ?? entry.expires ?? entry.expiry;
    take(
      out,
      build(
        { name: entry.name, value: entry.value, domain: entry.domain, path: entry.path, secure: entry.secure ?? false, httpOnly: entry.httpOnly ?? false, sameSite: entry.sameSite, expires, session: entry.session, hostOnly: entry.hostOnly },
        where,
        nowSeconds,
      ),
    );
  });
  return out;
}

/**
 * @param {string} text the file's text
 * @param {{ now?: number | Date }} [options] the moment expiry is judged against (milliseconds or a Date); default the clock
 * @returns {{ format: "netscape"|"json", cookies: Array<{ name: string, value: string, domain: string, path: string, secure: boolean, httpOnly: boolean, sameSite?: "Strict"|"Lax"|"None", expires?: number }>, total: number, expired: number, skipped: number, problems: string[] }}
 * @throws {ChangeError} `bad_cookie_file`, 422, one plain sentence that never carries a name or a value
 */
export function parseCookies(text, { now = Date.now() } = {}) {
  if (typeof text !== "string" || text.trim() === "") throw BAD_FILE("The file is empty.");
  if (Buffer.byteLength(text) > MAX_TEXT_BYTES) throw BAD_FILE("The file is larger than 2 MB; export only the sites you need.");
  const body = text.charCodeAt(0) === 0xfeff ? text.slice(1) : text;
  if (BINARY.test(body)) throw BAD_FILE("This is not a text file: it holds binary data, not a cookie export.");
  const nowSeconds = (now instanceof Date ? now.getTime() : Number(now)) / 1000;
  const format = /^[\s]*[[{]/.test(body) ? "json" : "netscape";
  const parsed = format === "json" ? parseJson(body, nowSeconds) : parseNetscape(body, nowSeconds);
  if (parsed.cookies.length === 0) {
    throw BAD_FILE(
      parsed.expired > 0
        ? "Every cookie in this file has already expired or cannot be read, so there is nothing to import."
        : format === "json"
          ? "None of the entries in this file is a cookie that can be imported."
          : "This does not look like a cookies.txt export or a JSON cookie export.",
    );
  }
  const problems = parsed.problems.length > MAX_PROBLEMS ? [...parsed.problems.slice(0, MAX_PROBLEMS - 1), `${parsed.problems.length - (MAX_PROBLEMS - 1)} more rows were skipped for the same kind of reason.`] : parsed.problems;
  return { format, cookies: parsed.cookies, total: parsed.total, expired: parsed.expired, skipped: parsed.skipped, problems };
}
