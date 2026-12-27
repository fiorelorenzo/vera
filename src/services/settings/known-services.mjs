// The services a browser profile can be signed in to that the product knows by name, and what each one's sign-in looks like from outside:
// which cookies, by NAME, on which hosts, mean "signed in", and, where a page the profile already has open shows it, how to read the account from that
// tab's address or title. Nothing here reads a cookie's value or a page's content, and nothing makes a request: the detector (`browser-signins.mjs`)
// is given cookie names, domains and expiry and the open tabs' addresses and titles, and keeps only the verdict.
//
// An entry:
//   key       the service's key in the `services` list a person keeps (`google`, `github`): the same word, so a detected sign-in and a typed one are one line
//   name      what a person reads
//   site      the host whose logo stands for it, always one site of the service
//   hosts     the cookie domains that are the service (a cookie on one of them, or a subdomain, counts)
//   names     cookie names that are the service's session: any one live cookie of them is "signed in"
//   pattern   for a service whose session cookie's name was not confirmed: any live HttpOnly cookie on its hosts whose name looks like a session counts
//   accounts  `({ pages, hosts }) => string[]`: the accounts the open tabs (and the matched cookie domains) show; empty when none shows
//
// A name that is not here is still found: a site with a live HttpOnly cookie that looks like a session is listed by its host as "signed in, account
// unknown" (`SESSION_LIKE`). That is a heuristic, and the one place this file guesses.

const EMAIL = /[A-Za-z0-9._%+-]+@[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)*\.[A-Za-z]{2,}/;
const SLUG = /^[a-z0-9][a-z0-9-]{1,38}$/;
const HEX_TAIL = /[0-9a-f]{32}$/i;

/** A cookie name that looks like a login session. Not a CSRF token, not a consent or tracking cookie. */
export const SESSION_LIKE = /(^|[^a-z])(sess(ion)?(id)?|sid|auth|login|jwt)([^a-z]|$)|sessionid|session_id|sessid/i;
export const NOT_SESSION = /csrf|xsrf|consent|tracking|analytics|optanon|cookie/i;

const hostOf = (url) => {
  try {
    return new URL(url).hostname.toLowerCase();
  } catch {
    return "";
  }
};
const onHost = (host, suffix) => host === suffix || host.endsWith(`.${suffix}`);
const firstSegment = (url) => {
  try {
    return decodeURIComponent(new URL(url).pathname.split("/")[1] ?? "").toLowerCase();
  } catch {
    return "";
  }
};
const distinct = (list) => [...new Set(list)].slice(0, 5);

/** The emails Gmail and the other Google apps put in their tab's title ("Inbox (3) - name@example.com - Gmail"). */
function googleAccounts({ pages }) {
  return distinct(pages.filter((p) => onHost(hostOf(p.url), "google.com")).map((p) => p.title.match(EMAIL)?.[0]?.toLowerCase()).filter(Boolean));
}

const LINEAR_RESERVED = new Set(["login", "logout", "signup", "join", "settings", "docs", "api", "oauth", "integrations", "invite", "download", "features", "pricing", "method", "changelog", "customers", "about", "contact", "security", "legal", "privacy", "terms", "careers", "now", "readme", "brand", "switch", "onboarding", "new", "auth", "static", "login-with-sso", "verify"]);
/** A workspace's slug is the first segment of its address on `linear.app`. */
function linearAccounts({ pages }) {
  return distinct(pages.filter((p) => onHost(hostOf(p.url), "linear.app")).map((p) => firstSegment(p.url)).filter((s) => SLUG.test(s) && !LINEAR_RESERVED.has(s)));
}

/** A Notion workspace that has a domain of its own is the first segment of its page addresses; a page id alone is not a workspace. */
function notionAccounts({ pages }) {
  return distinct(
    pages
      .filter((p) => onHost(hostOf(p.url), "notion.so"))
      .map((p) => firstSegment(p.url))
      .filter((s) => SLUG.test(s) && !HEX_TAIL.test(s) && !["login", "signup", "onboarding", "my-integrations", "profile", "help", "product", "templates", "api"].includes(s)),
  );
}

/** A Slack tab's title ends "... - <workspace> - Slack"; the workspace is the segment before it. */
function slackAccounts({ pages }) {
  const out = [];
  for (const p of pages) {
    if (!onHost(hostOf(p.url), "slack.com")) continue;
    const parts = p.title.replace(/^\*\s*/, "").split(" - ").map((t) => t.trim());
    if (parts.at(-1) !== "Slack") continue;
    parts.pop();
    while (parts.length > 1 && /^\d+ new items?$/.test(parts.at(-1))) parts.pop();
    if (parts.length >= 2 && parts.at(-1)) out.push(parts.at(-1).slice(0, 60));
  }
  return distinct(out);
}

/** An Atlassian cloud site is the first label of its host (`acme.atlassian.net`), seen on a tab or on the session cookie's domain. */
function atlassianAccounts({ pages, hosts }) {
  const sites = [...pages.map((p) => hostOf(p.url)), ...hosts].map((h) => h.match(/^([a-z0-9][a-z0-9-]*)\.atlassian\.net$/)?.[1]).filter((s) => s && s !== "id" && s !== "api" && s !== "auth");
  return distinct(sites);
}

/** @type {Array<{ key: string, name: string, site: string, hosts: string[], names?: string[], pattern?: boolean, accounts?: (input: { pages: Array<{ url: string, title: string }>, hosts: string[] }) => string[] }>} */
export const KNOWN_SERVICES = [
  { key: "google", name: "Google", site: "google.com", hosts: ["google.com"], names: ["SAPISID", "__Secure-1PSID", "__Secure-3PSID", "SID", "APISID"], accounts: googleAccounts },
  { key: "github", name: "GitHub", site: "github.com", hosts: ["github.com"], names: ["user_session", "__Host-user_session_same_site"] },
  { key: "gitlab", name: "GitLab", site: "gitlab.com", hosts: ["gitlab.com"], names: ["_gitlab_session"] },
  { key: "slack", name: "Slack", site: "slack.com", hosts: ["slack.com"], names: ["d"], accounts: slackAccounts },
  { key: "linear", name: "Linear", site: "linear.app", hosts: ["linear.app"], pattern: true, accounts: linearAccounts },
  { key: "notion", name: "Notion", site: "notion.so", hosts: ["notion.so", "notion.com"], names: ["token_v2"], accounts: notionAccounts },
  { key: "microsoft", name: "Microsoft", site: "microsoft.com", hosts: ["login.microsoftonline.com", "login.live.com", "microsoftonline.com", "live.com", "office.com", "microsoft.com"], names: ["ESTSAUTH", "ESTSAUTHPERSISTENT", "MSPAuth", "RPSSecAuth"] },
  { key: "atlassian", name: "Atlassian", site: "atlassian.com", hosts: ["atlassian.net", "atlassian.com", "jira.com"], names: ["cloud.session.token", "tenant.session.token"], accounts: atlassianAccounts },
  { key: "stripe", name: "Stripe", site: "stripe.com", hosts: ["stripe.com"], pattern: true },
  { key: "meta", name: "Meta", site: "facebook.com", hosts: ["facebook.com", "instagram.com"], names: ["xs", "sessionid"] },
  { key: "linkedin", name: "LinkedIn", site: "linkedin.com", hosts: ["linkedin.com"], names: ["li_at"] },
  { key: "cloudflare", name: "Cloudflare", site: "cloudflare.com", hosts: ["dash.cloudflare.com", "cloudflare.com"], names: ["vses2"] },
  { key: "x", name: "X", site: "x.com", hosts: ["x.com", "twitter.com"], names: ["auth_token"] },
  { key: "buffer", name: "Buffer", site: "buffer.com", hosts: ["buffer.com"], pattern: true },
  { key: "openai", name: "ChatGPT", site: "chatgpt.com", hosts: ["chatgpt.com", "openai.com"], names: ["__Secure-next-auth.session-token", "__Secure-next-auth.session-token.0"] },
];

/** The known service a cookie domain belongs to, or null. A longer match wins, so `login.live.com` is Microsoft's and not an unknown site. */
export function serviceOfHost(host) {
  let best = null;
  let bestLength = -1;
  for (const service of KNOWN_SERVICES) {
    for (const h of service.hosts) {
      if (onHost(host, h) && h.length > bestLength) {
        best = service;
        bestLength = h.length;
      }
    }
  }
  return best;
}

export const serviceByKey = (key) => KNOWN_SERVICES.find((s) => s.key === key) ?? null;
