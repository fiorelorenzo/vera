// The shape an `importCookies` caller must hand over, checked before anything is started or sent (LOR-765). The Settings service has already parsed a
// person's file into this shape (`src/services/settings/cookies.mjs`); this is the harness refusing what a caller that skipped that step could send, because
// the cookies go to a browser over a door that takes whatever JSON it is given and Chrome drops a field it dislikes without saying which.
//
// The answer is a sentence naming the cookie's position and the field, never its name or its value.

// eslint-disable-next-line no-control-regex
const CONTROL = /[\u0000-\u001f\u007f]/;
const HOSTNAME = /^\.?[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?(?:\.[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?)*$/;

export const MAX_COOKIES = 5000;
const MAX_FIELD = 4096;

/**
 * @param {unknown} cookies
 * @returns {string | null} what is wrong with the list, or null when every cookie is one the browser can be given
 */
export function cookieProblem(cookies) {
  if (!Array.isArray(cookies)) return "the cookies are not a list";
  if (cookies.length > MAX_COOKIES) return `more than ${MAX_COOKIES} cookies`;
  for (const [i, c] of cookies.entries()) {
    const at = `cookie ${i + 1}`;
    if (c === null || typeof c !== "object" || Array.isArray(c)) return `${at} is not an object`;
    for (const field of ["name", "value", "domain", "path"]) {
      if (typeof c[field] !== "string") return `${at} has no ${field} as text`;
      if (c[field].length > MAX_FIELD) return `${at} has a ${field} longer than ${MAX_FIELD} characters`;
      if (CONTROL.test(c[field])) return `${at} has a control character in its ${field}`;
    }
    if (c.name === "") return `${at} has an empty name`;
    if (c.domain.length > 253 || !HOSTNAME.test(c.domain)) return `${at} has a domain that is not a host name or an address`;
    if (!c.path.startsWith("/")) return `${at} has a path that does not start with /`;
    if (typeof c.secure !== "boolean" || typeof c.httpOnly !== "boolean") return `${at} does not say whether it is secure and HttpOnly`;
    if (c.sameSite !== undefined && !["Strict", "Lax", "None"].includes(c.sameSite)) return `${at} has a sameSite that is not Strict, Lax or None`;
    if (c.expires !== undefined && !(typeof c.expires === "number" && Number.isFinite(c.expires) && c.expires > 0)) return `${at} has an expiry that is not a time in seconds`;
  }
  return null;
}
