// What a browser profile is signed in to, in plain words, for the Settings area.
//
// The only source is the profile listing's `services` field: the harness's positive list of verified sign-ins, one
// `<service>` or `<service>:<account>` string each (`google:name@example.com`, `github`, `linear:acme`). Nothing here reads the
// profile's `purpose`, the operator's free-text notes (credential paths, account numbers, endpoints, cookie names): those stay on the
// box for whoever looks after it, and no field of this service's answer carries them.
//
// An entry is shown only when it has the shape of a service name, and its account only when it is an email address. Anything else
// after the colon (a workspace id, a host name, a handle, a project id) is dropped, so an operator who puts a note in `services`
// by mistake never gets it shown: the entry does not parse as a service and is skipped, and a detail that is not an email never
// reaches a person.

const SERVICE = /^[a-z][a-z0-9-]{0,31}$/;
const EMAIL = /^[^\s@:]+@[^\s@:]+\.[^\s@:]+$/;
const MAX_ACCOUNT = 254;

/** Services whose name is not simply the key with a capital letter. */
const NAMES = new Map([
  ["aws", "AWS"],
  ["bancobpm", "Banco BPM"],
  ["bing-webmaster", "Bing Webmaster Tools"],
  ["chatgpt", "ChatGPT"],
  ["clarity", "Microsoft Clarity"],
  ["github", "GitHub"],
  ["gitlab", "GitLab"],
  ["google-ads", "Google Ads"],
  ["linkedin", "LinkedIn"],
  ["openai", "OpenAI"],
  ["search-console", "Google Search Console"],
  ["x", "X"],
]);

/**
 * The site a service's sign-in lives on, for its logo (LOR-785): only where the service IS one site. A service not listed has no logo of
 * its own to look up and is drawn as a letter mark; nothing here guesses a host from a name, and a bank is not listed.
 */
const HOSTS = new Map([
  ["aws", "aws.amazon.com"],
  ["bing-webmaster", "bing.com"],
  ["chatgpt", "chatgpt.com"],
  ["clarity", "clarity.microsoft.com"],
  ["github", "github.com"],
  ["gitlab", "gitlab.com"],
  ["google", "google.com"],
  ["google-ads", "ads.google.com"],
  ["linear", "linear.app"],
  ["linkedin", "linkedin.com"],
  ["openai", "openai.com"],
  ["search-console", "search.google.com"],
  ["x", "x.com"],
]);

const titled = (key) => NAMES.get(key) ?? key.split("-").map((w) => w.charAt(0).toUpperCase() + w.slice(1)).join(" ");

/** The service key of a `services` entry (`google:name@example.com` is `google`), or null when it is not a service entry. */
function serviceKey(entry) {
  if (typeof entry !== "string") return null;
  const at = entry.indexOf(":");
  const key = (at === -1 ? entry : entry.slice(0, at)).trim().toLowerCase();
  return SERVICE.test(key) ? key : null;
}

/**
 * One `services` entry as a short label ("Google (name@example.com)", "AWS"), or null when it is not a service entry.
 * @param {unknown} entry
 * @returns {string | null}
 */
export function accountLabel(entry) {
  if (typeof entry !== "string") return null;
  const at = entry.indexOf(":");
  const key = (at === -1 ? entry : entry.slice(0, at)).trim().toLowerCase();
  if (!SERVICE.test(key)) return null;
  const detail = at === -1 ? "" : entry.slice(at + 1).trim();
  if (detail.startsWith("//")) return null; // a URL is not a service entry
  return EMAIL.test(detail) && detail.length <= MAX_ACCOUNT ? `${titled(key)} (${detail})` : titled(key);
}

/**
 * The accounts a profile's own list names, in the order the listing gives them, without repeats: the label, the host of the site whose logo goes beside
 * it (`null` for a service that has no site of its own to look up) and the service's key.
 * @param {unknown} services the listing's `services` field
 * @returns {Array<{ label: string, host: string | null, key: string }>}
 */
export function listedAccounts(services) {
  if (!Array.isArray(services)) return [];
  const seen = new Set();
  const out = [];
  for (const entry of services) {
    const label = accountLabel(entry);
    if (label === null || seen.has(label)) continue;
    seen.add(label);
    const key = serviceKey(entry);
    out.push({ label, host: HOSTS.get(key) ?? null, key });
  }
  return out;
}

/**
 * The same, as `{ label, host }`.
 * @param {unknown} services the listing's `services` field
 * @returns {Array<{ label: string, host: string | null }>}
 */
export function accountsOf(services) {
  return listedAccounts(services).map(({ label, host }) => ({ label, host }));
}

const MAX_SIGNINS = 60;
export const MAX_CONFIRMED = 40;
export const MAX_ACCOUNT_NOTE = 80;
const SIGNIN_KEY = /^(?:[a-z][a-z0-9-]{0,31}|site:[a-z0-9][a-z0-9.-]{0,251})$/;
const SITE_HOST = /^[a-z0-9][a-z0-9.-]{0,251}$/;

/**
 * The sign-ins a profile's record holds (`record.accounts.items`, written by the accounts refresh), checked for shape: a record somebody edited by hand
 * shows nothing wrong, only less.
 * @param {unknown} record the profile's entry in `browser-profiles.json`
 * @returns {Array<{ key: string, name: string, site: string, account: string | null, known: boolean, expiresAt: string | null, since: string }>}
 */
export function storedSignIns(record) {
  const items = Array.isArray(record?.accounts?.items) ? record.accounts.items : [];
  const out = [];
  for (const i of items) {
    if (i === null || typeof i !== "object" || typeof i.key !== "string" || !SIGNIN_KEY.test(i.key) || typeof i.name !== "string" || typeof i.site !== "string" || !SITE_HOST.test(i.site)) continue;
    out.push({
      key: i.key,
      name: i.name.slice(0, 80),
      site: i.site,
      account: typeof i.account === "string" && i.account !== "" ? i.account.slice(0, 80) : null,
      known: i.known === true,
      expiresAt: typeof i.expiresAt === "string" ? i.expiresAt : null,
      since: typeof i.since === "string" ? i.since : "",
    });
    if (out.length >= MAX_SIGNINS) break;
  }
  return out;
}

/**
 * The sites a person confirmed by hand (LOR-774, `record.confirmed`), checked for shape.
 * @param {unknown} record the profile's entry in `browser-profiles.json`
 * @returns {Array<{ host: string, account: string | null, at: string }>}
 */
export function storedConfirmations(record) {
  const items = Array.isArray(record?.confirmed) ? record.confirmed : [];
  const out = [];
  for (const c of items) {
    if (c === null || typeof c !== "object" || typeof c.host !== "string" || !SITE_HOST.test(c.host)) continue;
    out.push({ host: c.host, account: typeof c.account === "string" && c.account !== "" ? c.account.slice(0, MAX_ACCOUNT_NOTE) : null, at: typeof c.at === "string" ? c.at : "" });
    if (out.length >= MAX_CONFIRMED) break;
  }
  return out;
}

/**
 * What a profile is signed in to, for a person: what was detected from the browser (a service or a site, with the account where a tab showed it), then what the
 * profile's own list names that detection did not find. A listed service the browser shows no session for is still listed: that list is somebody's, not a proof.
 * @param {unknown} services the registry listing's `services` field
 * @param {unknown} record the profile's entry in `browser-profiles.json`
 * @returns {Array<{ label: string, host: string | null, source?: "detected" | "confirmed", unknown?: true }>}
 */
export function accountList(services, record) {
  const stored = storedSignIns(record);
  const detected = stored.map((i) =>
    i.known
      ? { label: i.account ? `${i.name} (${i.account})` : i.name, host: i.site, source: "detected" }
      : { label: i.name, host: i.site, source: "detected", unknown: true },
  );
  const covered = new Set(stored.filter((i) => i.known).map((i) => i.key));
  const listed = listedAccounts(services).filter((a) => !covered.has(a.key)).map(({ label, host }) => ({ label, host }));
  // A site the person confirmed by hand because the browser could not show its account: a note, never a verified sign-in. A site whose account was detected is not repeated.
  const verified = new Set(stored.filter((i) => i.known && i.account !== null).map((i) => i.site));
  const confirmed = storedConfirmations(record)
    .filter((c) => !verified.has(c.host))
    .map((c) => ({ label: c.account ? `${c.host} (${c.account})` : c.host, host: c.host, source: "confirmed" }));
  return [...detected, ...confirmed, ...listed];
}
