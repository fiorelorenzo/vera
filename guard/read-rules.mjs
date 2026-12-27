// Which addresses the guard's read mode (`read-mode.mjs`) may load. Pure: no network, no state. Judged on the address the browser
// is about to ask for, every redirect included, and again on the address a page shows before anything of it is read.
//
// Self-contained: this directory is copied alone into the head's image, so it imports siblings only.
import { actsWhenOpened, addressWords, isMoneyPage } from "./gate-rules.mjs";
import { refusedHost, siteOfHost } from "./host-class.mjs";

// Suffixes under which anybody can have a name, so two hosts under one are two owners' sites.
const SHARED_SUFFIX = /(^|\.)(github\.io|gitlab\.io|blogspot\.com|wordpress\.com|herokuapp\.com|pages\.dev|workers\.dev|vercel\.app|netlify\.app|web\.app|firebaseapp\.com|appspot\.com|azurewebsites\.net|cloudfront\.net|amazonaws\.com|onrender\.com|fly\.dev|myshopify\.com|notion\.site|webflow\.io|wixsite\.com|sharepoint\.com|atlassian\.net|zendesk\.com)$/i;

/** What two hosts must share to be one site: the registrable domain, one label more under a shared suffix; an address is only itself. */
export function siteKey(hostname) {
  const host = String(hostname).toLowerCase().replace(/\.$/, "").replace(/^www\./, "");
  const shared = SHARED_SUFFIX.exec(host);
  if (shared) {
    const suffix = shared[2];
    if (host === suffix) return host;
    return `${host.slice(0, -suffix.length - 1).split(".").at(-1)}.${suffix}`;
  }
  return siteOfHost(host) ?? host;
}

// A sign-in page, by a whole segment of its path or the first label of its host.
const SIGN_IN_SEGMENT = /^(log[-_]?in|sign[-_]?in|sign[-_]?on|signin[-_]?identifier|sso|saml|oauth2?|authorize|auth|authenticate|authentication|accedi|accesso|uas|checkpoint|session[-_]?expired)(\.[a-z]+)?$/i;
const SIGN_IN_HOST = /^(login|log-in|signin|sign-in|sso|auth|idp|accounts)\./i;
/** Whether an address is a sign-in page's. */
export function isSignInAddress(url) {
  let u;
  try {
    u = new URL(String(url));
  } catch {
    return false;
  }
  return SIGN_IN_HOST.test(u.hostname) || u.pathname.split("/").some((segment) => SIGN_IN_SEGMENT.test(segment));
}

// The closed list of pages a round never loads: money, bank, password and account pages. Money surfaces and bank titles come
// from the guard's own money rule (`isMoneyPage`, with the service's patterns); these are the rest, by whole words of the address.
const CLOSED_WORD = /^(password|passwd|pwd|forgot|recover|recovery|resetpassword|credentials?|credenziali|2fa|mfa|otp|twofactor|security|sicurezza|account|accounts|myaccount|profile[-_]?settings|settings|setting|impostazioni|preferences|preferenze|billing|fatturazione|payments?|pagament[oi]|wallet|portafoglio|bank|banking|banca|cards?|carte|apikeys?|tokens?|developer|admin)$/;
const CLOSED_HOST = /^(account|accounts|myaccount|id|secure|pay|payments?|billing|wallet|bank|banking)\./i;

/**
 * Why a round may not load `url`, or null when it may:
 * `scheme` (not a plain http(s) address), `local` (this machine or its network), `signin`, `site` (not the start's site),
 * `action` (it acts by being opened), `closed` (a money, bank, password or account page).
 * @param {string} url
 * @param {{ start: string, money?: RegExp[], title?: string }} of `money` are the service's money surfaces
 * @returns {"scheme" | "local" | "signin" | "site" | "action" | "closed" | null}
 */
export function refusedAddress(url, { start, money = [], title = "" }) {
  let u;
  let from;
  try {
    u = new URL(String(url));
    from = new URL(String(start));
  } catch {
    return "scheme";
  }
  if (!/^https?:$/.test(u.protocol) || u.username || u.password) return "scheme";
  if (refusedHost(u.hostname)) return "local";
  if (isSignInAddress(u.href)) return "signin";
  if (siteKey(u.hostname) !== siteKey(from.hostname)) return "site";
  if (actsWhenOpened(u.href)) return "action";
  if (CLOSED_HOST.test(u.hostname) || addressWords(u.href).some((word) => CLOSED_WORD.test(word)) || isMoneyPage(u.href, title, money)) return "closed";
  return null;
}
