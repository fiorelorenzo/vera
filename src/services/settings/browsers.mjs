// The browser profiles a tenant owns, and the two things a person does to one from the Settings area: make a new, empty one, and
// put a cookie export into it (the guided "sign in with an export" flow). The harness does the browser part
// (`loadHarness(tenant).browserProfiles`: `list`, `create`, `importCookies`); this file decides which profiles are the tenant's,
// who may see and manage which, records what was made and imported, and audits it.
//
// Which profiles are the tenant's, never anyone else's on the same machine: those a connector of the tenant mounts (a server
// `browser` or `browser-<x>` whose `--browserUrl` names the profile's debugging port; its owner is that server's `owner`, else
// `access.owner`, else nobody), and those this service created (`<state>/settings/browser-profiles.json`, 0600, one record per
// profile: who made it, for whom, when, and what was imported into it). A profile of the machine that is neither is not listed,
// not described and not reachable: asking for it is a 404, the same answer as for one that does not exist.
//
// Who may manage a profile (`mayManage`, the one rule): whoever holds `settings.write`, or its owner holding `browser.use` or
// `browsers.add` (whoever may make a browser of their own may put their accounts in it). Listing needs `settings.read` like the rest of
// /v1 and shows a caller without `settings.write` only the profiles they may manage. Who may MAKE one (`mayCreate`) is the `browsers.add`
// capability, which `settings.write` and `browser.use` hold (`capabilities.mjs`: it is the permission for a browser of one's own).
//
// A cookie's name and value pass through this file once, on their way to the harness: they are never written to the record, the
// audit trail, a log or an answer. What is kept is counts and domain names.
//
// What each profile is signed in to is worked out from what the browser shows of itself (`readSession`: cookie names, domains and
// expiry, never a value, and the open tabs' addresses and titles; `browser-signins.mjs`, `known-services.mjs`) and kept in the profile's record
// as `accounts: { checkedAt, items }`, where an item is a service or a site, an account where a tab showed it, when its session ends and when it was
// first seen. It is refreshed by `start` (every minute while a profile is running), by a person's `refresh`, and from the store an import reports.
// A profile that is not running keeps what it was last seen with: nothing is started to look.
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { canUseVoice, normalizeEmail, ownerEmail, voiceOwner } from "../../tenant/capabilities.mjs";
import { isBrowserMount } from "../../../guard/gated-tools.mjs";
import { planProfile } from "./browser-mounts.mjs";
import { profileLabel } from "../browser-live/live-history.mjs";
import { PROFILE_NAME } from "../../browsers/profiles.mjs";
import { shippedSiteLogo } from "../../render/shipped-logos.mjs";
import { MAX_ACCOUNT_NOTE, MAX_CONFIRMED, accountList, storedConfirmations, storedSignIns } from "./browser-accounts.mjs";
import { detectSignIns } from "./browser-signins.mjs";
import { ChangeError } from "./changes.mjs";
import { CAPABILITY } from "./fields.mjs";
import { assertBrowserRoom, createOwnChangeCount, isAdministrator } from "./member-limits.mjs";
import { domainsOf, parseCookies } from "./cookies.mjs";

const MAX_PURPOSE = 300;
const MAX_LABEL = 60;
const MAX_IMPORTS = 10;
const MAX_RECORDED_DOMAINS = 200;
const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const BROWSER_USE = "browser.use";
const SITE_HOST = /^[a-z0-9][a-z0-9.-]{0,251}$/;
const MAX_VOICES = 50;

/** One line of text: control characters become spaces, ends trimmed, cut at `max`. */
// eslint-disable-next-line no-control-regex
const oneLine = (value, max) => String(value ?? "").replace(/[\u0000-\u001f\u007f]+/g, " ").trim().slice(0, max);

/** The profiles of the tenant file that stay headed. */
const headedList = (tenant) => tenant?.containerBrowser?.headed ?? [];

/** The ids of the voices whose `servers` list names `server`, among the ones `email` may use (a voice of another person is not theirs to see). */
const voicesOf = (tenant, server, email) => (tenant?.voices ?? []).filter((voice) => (voice.servers ?? []).includes(server) && canUseVoice(tenant, email, voice.id)).map((voice) => String(voice.id));

/** The people of an installation, lowercase: its owner, the members of its roles and the owners of its servers. A profile belongs to one of them. */
export function peopleOf(tenant) {
  const everyone = new Set([ownerEmail(tenant), ...(tenant?.roles ?? []).flatMap((role) => role.members ?? []), ...(tenant?.servers ?? []).map((server) => server.owner)].map(normalizeEmail));
  everyone.delete("");
  return [...everyone].sort();
}

/**
 * Whether `email` may see and manage a profile whose owner is `owner` (null when nobody owns it).
 * @param {{ tenant: object, can: (tenant: object|null, email: string|null, capability: string) => boolean, email: string|null, owner: string|null }} input
 */
export function mayManage({ tenant, can, email, owner }) {
  if (!email) return false;
  if (can(tenant, email, CAPABILITY.write)) return true;
  return hasBrowser({ tenant, can, email }) && owner !== null && normalizeEmail(owner) === normalizeEmail(email);
}

/** Whether `email` has a browser of their own at all: using one (`browser.use`) or making one (`browsers.add`). */
const hasBrowser = ({ tenant, can, email }) => can(tenant, email, BROWSER_USE) || can(tenant, email, CAPABILITY.addBrowser);

/**
 * Whether `email` may make a profile: the `browsers.add` capability of their role. `settings.write` and `browser.use` hold it
 * (`IMPLIED` in `src/tenant/capabilities.mjs`), so nobody who could before cannot now.
 */
export function mayCreate({ tenant, can, email }) {
  if (!email) return false;
  return can(tenant, email, CAPABILITY.addBrowser);
}

/** Whether `email` works with profiles at all: `settings.write` or a browser of their own. The first gate of a call on a profile that exists; which one is theirs is `mayManage`'s. */
const mayWork = ({ tenant, can, email }) => Boolean(email) && (can(tenant, email, CAPABILITY.write) || hasBrowser({ tenant, can, email }));

/** `{ <debugging port>: { server, owner } }` for every browser mount of the tenant, from the mount's own `--browserUrl`. */
export function mountsOf(tenant) {
  const mounts = new Map();
  for (const server of tenant?.servers ?? []) {
    if (!isBrowserMount(server.name) || server.transport?.kind !== "stdio") continue;
    const args = (server.transport.args ?? []).map(String);
    const at = args.indexOf("--browserUrl");
    let port = "";
    try {
      port = at === -1 ? "" : new URL(args[at + 1] ?? "").port;
    } catch {
      port = "";
    }
    if (!port) continue;
    // The panel's own name for the profile (`live-server.mjs`'s `profilesOf`, `profileLabel`): the connector's title without "Chrome", else the mount's name, so
    // a profile with no name of its own reads the same in Settings and in the panel.
    const fallback = server.name.replace(/^browser-?/, "") || "main";
    const label = { it: profileLabel(server.title?.it, fallback), en: profileLabel(server.title?.en, fallback) };
    // A mount with no owner is the installation's: the tenant file's owner manages it.
    mounts.set(port, { server: server.name, label, owner: normalizeEmail(server.owner) || normalizeEmail(tenant?.access?.owner) || null });
  }
  return mounts;
}

class Mutex {
  #tail = Promise.resolve();
  run(fn) {
    const result = this.#tail.then(fn, fn);
    this.#tail = result.catch(() => {});
    return result;
  }
}

const fail = (message, code, status, problems = []) => new ChangeError(message, { code, status, problems });
const portOf = (cdpUrl) => {
  try {
    return new URL(cdpUrl).port;
  } catch {
    return "";
  }
};

/**
 * @param {{
 *   file: string,
 *   audit: ReturnType<import("./audit.mjs").openAudit>,
 *   tenantNow: () => Promise<object|null>,
 *   can: (tenant: object|null, email: string|null, capability: string) => boolean,
 *   adapterFor: (tenant: object) => import("../../browsers/profiles.mjs").BrowserProfiles | Promise<import("../../browsers/profiles.mjs").BrowserProfiles>,
 *   now?: () => Date,
 *   challengeCounts?: () => Record<string, number>,
 *   logos?: { site: (host: string) => Promise<{ type: string, bytes: Buffer } | null> },
 *   log?: (entry: object) => void,
 * }} options `file` is where the records of what this service made and imported are kept (`browser-profiles.json`). `challengeCounts` answers how many bot challenges each profile met in the last 7 days (`{ <profile>: <n> }`, `../escalation/challenge-count.mjs`); without it every profile has none. `logos` is where a site's
 *   logo is fetched (`../../render/logos.mjs`); without it no profile has any.
 */
export function createBrowsers({ ownChanges = createOwnChangeCount(), file, audit, tenantNow, can, adapterFor, current, change, challengeCounts = () => ({}), logos = { site: async () => null }, now = () => new Date(), log = () => {} }) {
  const lock = new Mutex();
  let timer = null;

  // ---- the records ---------------------------------------------------------------------------------------------------

  function readRecords() {
    if (!existsSync(file)) return {};
    try {
      const data = JSON.parse(readFileSync(file, "utf8"));
      return data !== null && typeof data === "object" && !Array.isArray(data) ? data : {};
    } catch {
      return {};
    }
  }

  function writeRecords(records) {
    mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
    const tmp = `${file}.${process.pid}.tmp`;
    writeFileSync(tmp, `${JSON.stringify(records, null, 2)}\n`, { mode: 0o600 });
    chmodSync(tmp, 0o600);
    renameSync(tmp, file);
  }

  /**
   * Gives every record that `from` owns to `to`, for a person whose address changed (`settings.changeAddress`): the profile's owner is who may manage it and
   * whom its handoffs and questions reach. `createdBy` stays, since it says who made the profile and not whose it is. Returns the names moved and a function that
   * gives them back, for a change that was then refused. Synchronous, so no other write to the records falls between the read and the write.
   * @returns {{ moved: string[], undo: () => void }}
   */
  function reassignOwner(from, to) {
    const records = readRecords();
    const moved = Object.keys(records).filter((name) => normalizeEmail(records[name]?.owner) === from);
    if (moved.length === 0) return { moved, undo() {} };
    for (const name of moved) records[name] = { ...records[name], owner: to };
    writeRecords(records);
    return {
      moved,
      undo() {
        const back = readRecords();
        for (const name of moved) if (normalizeEmail(back[name]?.owner) === to) back[name] = { ...back[name], owner: from };
        writeRecords(back);
      },
    };
  }

  /**
   * The profiles that are the person's: their mounts', and the ones made here for them that no mount gives to somebody else. With no browsers on this
   * installation nothing lists them, so their mounts count by name: what they held may still be on the disk.
   */
  async function profilesOf(tenant, addresses) {
    const theirs = new Set(addresses);
    const records = readRecords();
    const adapter = await adapterFor(tenant);
    const listed = await adapter.list();
    const mounts = mountsOf(tenant);
    const names = new Set(Object.keys(records).filter((name) => theirs.has(normalizeEmail(records[name]?.owner))));
    for (const profile of listed?.profiles ?? []) {
      const mount = mounts.get(portOf(profile.cdpUrl));
      // A mounted profile is its mount's owner's, whatever an older record says.
      if (!mount) continue;
      if (theirs.has(mount.owner)) names.add(profile.name);
      else names.delete(profile.name);
    }
    const off = listed?.enabled === false;
    if (off) for (const mount of mounts.values()) if (theirs.has(mount.owner)) names.add(mount.server);
    return { names: [...names], off, adapter, records };
  }

  /**
   * Removes every profile of one person (their mounts', and the ones made here for them), logins and all, and its record; how many had anything. The
   * caller erases the person (`erase.mjs`): there is no capability to check. Throws `off` when browsers are switched off and a profile of theirs may
   * still be on the disk.
   */
  async function erasePerson(addresses) {
    return lock.run(async () => {
      const tenant = await tenantNow();
      if (tenant === null) throw new Error("the configuration does not load");
      const { names, off, adapter, records } = await profilesOf(tenant, addresses);
      if (off && names.length > 0) throw new Error("off");
      let removed = 0;
      for (const name of names) {
        const done = await adapter.erase({ name });
        if (done?.removed !== false || Object.hasOwn(records, name)) removed += 1;
        delete records[name];
        writeRecords(records);
      }
      return removed;
    });
  }

  /** How many profiles of theirs still hold anything: asked again of the docker side, and of the records. */
  async function countPerson(addresses) {
    return lock.run(async () => {
      const tenant = await tenantNow();
      if (tenant === null) throw new Error("the configuration does not load");
      const { names, off, adapter, records } = await profilesOf(tenant, addresses);
      if (off) return names.length;
      let count = 0;
      for (const name of names) if ((await adapter.erase({ name }))?.removed === true || Object.hasOwn(records, name)) count += 1;
      return count;
    });
  }

  // ---- who and what --------------------------------------------------------------------------------------------------

  async function tenantOrThrow(caller, action) {
    const tenant = await tenantNow();
    if (tenant === null) {
      audit.record({ actor: caller, action, outcome: "denied", detail: { reason: "the configuration does not load" } });
      throw fail("the current configuration does not load, so nobody can be checked against it; the operator can undo the last change with `veractl config undo`", "broken", 409);
    }
    return tenant;
  }

  function deny(caller, action, target, detail) {
    audit.record({ actor: caller, action, target, outcome: "denied", detail });
    return fail("this account may not do that", "forbidden", 403);
  }

  /** What the harness lists, restricted to the tenant's profiles and annotated: `{ enabled: false, reason }` when there is no harness for it. */
  async function snapshot(tenant, adapter) {
    let listed;
    try {
      listed = await adapter.list();
    } catch (err) {
      if (err?.code === "ENOENT") return { enabled: false, reason: "This machine has no browser profiles set up." };
      throw err;
    }
    if (listed?.enabled === false) return { enabled: false, reason: String(listed.reason ?? "Browser profiles are not available on this installation.") };
    const mounts = mountsOf(tenant);
    const records = readRecords();
    const owned = [];
    const all = new Set();
    for (const p of listed.profiles ?? []) {
      all.add(p.name);
      const mount = mounts.get(portOf(p.cdpUrl)) ?? null;
      const record = Object.hasOwn(records, p.name) ? records[p.name] : null;
      const createdHere = Boolean(record?.createdBy);
      if (mount === null && !createdHere) continue;
      owned.push({ info: p, mount, mounted: mount !== null, createdHere, owner: mount ? mount.owner : normalizeEmail(record.owner) || null, record });
    }
    return { enabled: true, owned, all };
  }

  function view(tenant, caller, entry, challenges = challengeCounts()) {
    const { info, mount, mounted, createdHere, owner, record } = entry;
    const last = Array.isArray(record?.imports) && record.imports.length > 0 ? record.imports.at(-1) : null;
    return {
      name: info.name,
      owner,
      mine: owner !== null && normalizeEmail(caller.email) === owner,
      state: info.pinned === true ? "signing-in" : info.up ? "up" : "down",
      mounted,
      // The ids of the voices that mount it: the Browsers area names them, a voice picks its profile in Voices.
      voices: mount ? voicesOf(tenant, mount.server, caller.email) : [],
      createdHere,
      kind: createdHere ? "made" : "operator",
      // Whether its Chrome stays headed (`containerBrowser.headed`), and how many bot challenges it met in the last 7 days: the reason to set it.
      headed: headedList(tenant).includes(info.name),
      challenges7d: Number(challenges?.[info.name]) || 0,
      purpose: typeof record?.purpose === "string" && record.purpose !== "" ? record.purpose : null,
      // The name a person gave it, or null; `mountLabel` is the panel's name for the connector that drives it, which the list falls back to. The id never changes.
      label: typeof record?.label === "string" && record.label !== "" ? record.label : null,
      mountLabel: mount?.label && (mount.label.it || mount.label.en) ? { it: mount.label.it ?? null, en: mount.label.en ?? null } : null,
      // Removable from Settings: made here and no mount names it. A voice of the tenant file is the operator's, and a mounted profile would leave its voice pointing at nothing.
      removable: createdHere && !mounted,
      // What it is signed in to: detected from the browser, then the listing's structured `services`. `purpose` is the line the person who has the profile wrote
      // (`update`); the operator's own notes in the browser registry never leave this service: nothing of them is in any answer.
      accounts: accountList(info.services, record),
      // The sites it is signed in to, as host names, where the service knows them.
      sites: [...new Set(accountList(info.services, record).map((account) => account.host).filter(Boolean))],
      accountsCheckedAt: typeof record?.accounts?.checkedAt === "string" ? record.accounts.checkedAt : null,
      imported: last ? { at: String(last.at), domains: Array.isArray(last.domains) ? last.domains.map(String) : [] } : null,
      canManage: mayManage({ tenant, can, email: caller.email, owner }),
    };
  }

  // ---- reading -------------------------------------------------------------------------------------------------------

  /**
   * The profiles the caller manages (`settings.read`). With `own` (the Connections page) the caller's own profiles only, an administrator's too, and no
   * `settings.read`: a person who works with profiles at all sees theirs.
   */
  async function list(caller, { own = false } = {}) {
    const tenant = await tenantOrThrow(caller, "read");
    const email = caller?.email ?? null;
    if (own) {
      if (!email) throw deny(caller, "read", null, { reason: "no identity" });
      if (!mayWork({ tenant, can, email }) && !mayCreate({ tenant, can, email })) return { enabled: true, canCreate: false, profiles: [] };
    } else if (!email || !can(tenant, email, CAPABILITY.read)) {
      audit.record({ actor: caller, action: "read", outcome: "denied", detail: { capability: CAPABILITY.read } });
      throw fail(`this account does not hold ${CAPABILITY.read}`, "forbidden", 403);
    }
    const snap = await snapshot(tenant, await adapterFor(tenant));
    if (!snap.enabled) return { enabled: false, reason: snap.reason, canCreate: false, profiles: [] };
    const challenges = challengeCounts();
    const profiles = snap.owned.map((entry) => view(tenant, caller, entry, challenges)).filter((p) => p.canManage && (!own || p.mine));
    return { enabled: true, canCreate: mayCreate({ tenant, can, email }), profiles };
  }

  // ---- a site's logo ------------------------------------------------------------------------------------------------------

  /**
   * The logo of one of the sites a profile is signed in to (`accounts[].host` of `list`): only for a person who may manage the profile, and only for
   * a host that profile's list shows, so this is never a way to have the installation fetch an address of the caller's choosing. The same
   * answer, nothing, for a profile that is not theirs, a host that is not one of its sites and a site with no logo.
   * @returns {Promise<{ type: string, bytes: Buffer } | null>}
   */
  async function logo(caller, name, host) {
    const tenant = await tenantOrThrow(caller, "read");
    if (!caller?.email || !(can(tenant, caller.email, CAPABILITY.read) || mayWork({ tenant, can, email: caller.email })) || !PROFILE_NAME.test(String(name))) return null;
    // A site the product ships a logo for (the wizard's usual sites) is answered from the product's own file, for any profile name, before anything is looked up or fetched.
    const shipped = shippedSiteLogo(host);
    if (shipped !== null) return shipped;
    const snap = await snapshot(tenant, await adapterFor(tenant));
    if (!snap.enabled) return null;
    const entry = snap.owned.find((e) => e.info.name === name);
    if (!entry || !mayManage({ tenant, can, email: caller.email, owner: entry.owner })) return null;
    return accountList(entry.info.services, entry.record).some((account) => account.host === host) ? logos.site(host) : null;
  }

  // ---- making one ----------------------------------------------------------------------------------------------------

  async function create(caller, body = {}) {
    const action = "browser.create";
    const name = typeof body.name === "string" ? body.name : "";
    return lock.run(async () => {
      const tenant = await tenantOrThrow(caller, action);
      if (!mayCreate({ tenant, can, email: caller?.email ?? null })) throw deny(caller, action, name || null, { capability: CAPABILITY.addBrowser });
      const refuse = (err) => {
        audit.record({ actor: caller, action, target: name || null, outcome: "refused", detail: { code: err.code } });
        return err;
      };
      if (!PROFILE_NAME.test(name)) throw refuse(fail("a profile name is lowercase letters, digits and dashes, starts with a letter and is 2 to 32 characters", "bad_name", 422));
      if (body.purpose !== undefined && typeof body.purpose !== "string") throw refuse(fail("the purpose is a line of text", "invalid", 422));
      const purpose = oneLine(body.purpose, MAX_PURPOSE);
      // Whoever holds `settings.write` may make one for somebody else (`owner`); anyone else makes their own.
      const writer = can(tenant, caller.email, CAPABILITY.write);
      let owner = normalizeEmail(caller.email);
      if (writer && body.owner !== undefined && body.owner !== null && body.owner !== "") {
        if (typeof body.owner !== "string" || !EMAIL.test(body.owner.trim())) throw refuse(fail("the owner is an email address", "invalid", 422));
        if (!peopleOf(tenant).includes(normalizeEmail(body.owner))) throw refuse(fail("the owner is a person of this installation: its owner or a member of one of its roles", "unknown_person", 422));
        owner = normalizeEmail(body.owner);
      }

      const adapter = await adapterFor(tenant);
      const snap = await snapshot(tenant, adapter);
      if (!snap.enabled) throw refuse(fail(snap.reason, "not_enabled", 409));
      if (snap.all.has(name)) throw refuse(fail("a browser profile with that name already exists on this machine; choose another name", "taken", 409));
      // A member makes three, and mounting one restarts the head: refused before anything is made. An administrator making one for somebody is not held.
      if (!isAdministrator(tenant, caller.email)) {
        assertBrowserRoom(tenant, caller.email, snap.owned.filter((each) => each.owner === owner).length);
        ownChanges.assertRoom(tenant, caller.email);
      }

      // The record first: a profile made and not recorded would be nobody's. A failed creation takes it back.
      if (!owner) throw new Error("a browser profile needs the person it belongs to");
      const records = readRecords();
      records[name] = { owner, createdBy: normalizeEmail(caller.email), createdAt: now().toISOString(), imports: [], ...(purpose ? { purpose } : {}) };
      writeRecords(records);
      let made;
      try {
        made = await adapter.create({ name, purpose });
      } catch (err) {
        delete records[name];
        writeRecords(records);
        if (err?.code === "profile_exists") throw refuse(fail("a browser profile with that name already exists on this machine; choose another name", "taken", 409));
        if (err?.code === "bad_name") throw refuse(fail("a profile name is lowercase letters, digits and dashes, starts with a letter and is 2 to 32 characters", "bad_name", 422));
        audit.record({ actor: caller, action, target: name, outcome: "failed", detail: { code: err?.code ?? "error" } });
        throw err;
      }
      if (made?.enabled === false) {
        delete records[name];
        writeRecords(records);
        throw refuse(fail(String(made.reason ?? "Browser profiles cannot be created on this installation."), "not_enabled", 409));
      }
      audit.record({ actor: caller, action, target: name, outcome: "ok", detail: { owner } });
      const after = await snapshot(tenant, adapter);
      const entry = after.enabled ? after.owned.find((e) => e.info.name === name) : undefined;
      // The harness answered `create` and no longer lists it: report what was made from what was asked.
      return view(tenant, caller, entry ?? { info: { name, up: false, cdpUrl: made?.cdpUrl ?? "", services: [] }, mounted: false, createdHere: true, owner, record: readRecords()[name] });
    });
  }

  // ---- cookies -------------------------------------------------------------------------------------------------------

  /** The caller's profile `name`, or a refusal that says no more than "not found". Runs the capability checks in the order that leaks least. */
  async function manageable(caller, name, action) {
    const tenant = await tenantOrThrow(caller, action);
    if (!mayWork({ tenant, can, email: caller?.email ?? null })) throw deny(caller, action, null, { capability: CAPABILITY.write });
    const notFound = () => {
      audit.record({ actor: caller, action, target: PROFILE_NAME.test(String(name)) ? name : null, outcome: "denied", detail: { reason: "not found or not theirs" } });
      return fail("there is no such browser profile", "not_found", 404);
    };
    if (!PROFILE_NAME.test(String(name))) throw notFound();
    const adapter = await adapterFor(tenant);
    const snap = await snapshot(tenant, adapter);
    if (!snap.enabled) throw fail(snap.reason, "not_enabled", 409);
    const entry = snap.owned.find((e) => e.info.name === name);
    if (!entry || !mayManage({ tenant, can, email: caller.email, owner: entry.owner })) throw notFound();
    return { tenant, adapter, entry };
  }

  const textOf = (body) => {
    if (typeof body?.text !== "string") throw fail("send the file's text as `text`", "bad_cookie_file", 422);
    return body.text;
  };

  /** What an import would do, without touching the browser: counts and domains, never a name or a value. */
  async function preview(caller, name, body = {}) {
    await manageable(caller, name, "browser.import");
    const parsed = parseCookies(textOf(body), { now: now().getTime() });
    return { format: parsed.format, total: parsed.total, usable: parsed.cookies.length, expired: parsed.expired, skipped: parsed.skipped, domains: domainsOf(parsed.cookies), problems: parsed.problems };
  }

  async function importCookies(caller, name, body = {}) {
    const action = "browser.import";
    return lock.run(async () => {
      const { adapter } = await manageable(caller, name, action);
      let parsed;
      try {
        parsed = parseCookies(textOf(body), { now: now().getTime() });
      } catch (err) {
        audit.record({ actor: caller, action, target: name, outcome: "refused", detail: { code: err.code ?? "error" } });
        throw err;
      }
      let result;
      try {
        result = await adapter.importCookies({ name, cookies: parsed.cookies });
      } catch (err) {
        if (err?.code === "profile_busy") {
          audit.record({ actor: caller, action, target: name, outcome: "refused", detail: { code: "profile_busy" } });
          throw fail("somebody is signed in to this profile right now; finish or end that first, then import", "profile_busy", 409);
        }
        audit.record({ actor: caller, action, target: name, outcome: "failed", detail: { code: err?.code ?? "error" } });
        throw err;
      }
      if (result?.enabled === false) {
        audit.record({ actor: caller, action, target: name, outcome: "refused", detail: { code: "not_enabled" } });
        throw fail(String(result.reason ?? "Importing cookies is not available on this installation."), "not_enabled", 409);
      }
      const summary = {
        total: Number(result.total) || 0,
        landed: Number(result.landed) || 0,
        rejectedDomains: (result.rejectedDomains ?? []).map(String),
        domains: (result.domains ?? []).map(({ domain, count }) => ({ domain: String(domain), count: Number(count) || 0 })),
      };
      const records = readRecords();
      const record = Object.hasOwn(records, name) ? records[name] : { owner: null, createdBy: null, createdAt: null, imports: [] };
      record.imports = [...(Array.isArray(record.imports) ? record.imports : []), { at: now().toISOString(), by: normalizeEmail(caller.email), domains: summary.domains.map((d) => d.domain).slice(0, MAX_RECORDED_DOMAINS) }].slice(-MAX_IMPORTS);
      records[name] = record;
      // The store the browser reported afterwards is what the profile is signed in to now, whether or not it is running: the import stops one it started.
      const signIns = Array.isArray(result.cookies) ? keep(records, name, { cookies: result.cookies, pages: [] }) : null;
      writeRecords(records);
      if (signIns && (signIns.added > 0 || signIns.removed > 0)) audit.record({ actor: null, action: "browser.accounts", target: name, outcome: "ok", detail: signIns });
      audit.record({ actor: caller, action, target: name, outcome: "ok", detail: { total: summary.total, landed: summary.landed, rejected: summary.rejectedDomains.length, domains: summary.domains.length } });
      return summary;
    });
  }

  // ---- what each profile is signed in to -----------------------------------------------------------------------

  const signInId = (i) => `${i.key}|${i.account ?? ""}`;

  /** Works out `name`'s sign-ins from what its browser showed and puts them in its record (in `records`, not yet on disk). Says what appeared and what went. */
  function keep(records, name, read) {
    const record = Object.hasOwn(records, name) ? records[name] : { owner: null, createdBy: null, createdAt: null, imports: [] };
    const before = storedSignIns(record);
    const items = detectSignIns({ cookies: read.cookies, pages: read.pages ?? [], now: now(), previous: before });
    record.accounts = { checkedAt: now().toISOString(), items };
    records[name] = record;
    const was = new Set(before.map(signInId));
    const is = new Set(items.map(signInId));
    return { signedIn: items.length, added: items.filter((i) => !was.has(signInId(i))).length, removed: before.filter((i) => !is.has(signInId(i))).length };
  }

  /** Records what was read for each profile in `reads` (`[name, read]`), one write, and audits each change. */
  function keepAll(reads) {
    if (reads.length === 0) return;
    const records = readRecords();
    const changes = reads.map(([name, read]) => [name, keep(records, name, read)]);
    writeRecords(records);
    for (const [name, c] of changes) if (c.added > 0 || c.removed > 0) audit.record({ actor: null, action: "browser.accounts", target: name, outcome: "ok", detail: c });
  }

  /**
   * Reads every running profile of the tenant and keeps what each is signed in to. A profile that is not running keeps what it was last seen with; one the
   * browser cannot be asked about is skipped and the next run tries again. Never throws: it is what the timer runs.
   */
  async function sweep() {
    try {
      const tenant = await tenantNow();
      if (tenant === null) return;
      const adapter = await adapterFor(tenant);
      const snap = await snapshot(tenant, adapter);
      if (!snap.enabled) return;
      const reads = [];
      for (const entry of snap.owned) {
        if (!entry.info.up) continue;
        try {
          const read = await adapter.readSession({ name: entry.info.name });
          if (read?.enabled === false) return;
          if (read?.up === true) reads.push([entry.info.name, read]);
        } catch (err) {
          log({ level: "warn", msg: "could not read what a browser profile is signed in to", profile: entry.info.name, error: String(err?.message ?? err).slice(0, 160) });
        }
      }
      await lock.run(async () => keepAll(reads));
    } catch (err) {
      log({ level: "warn", msg: "the check of the browser profiles' accounts failed", error: String(err?.message ?? err).slice(0, 160) });
    }
  }

  /**
   * Reads one profile now, for a person who may manage it (the Browsers area's "Check now", and after they sign in). A profile that is not running is not
   * started: `checked` is false and what it was last seen with stays.
   */
  async function refresh(caller, name) {
    const action = "browser.accounts";
    const { tenant, adapter } = await manageable(caller, name, action);
    let read;
    try {
      read = await adapter.readSession({ name });
    } catch (err) {
      audit.record({ actor: caller, action, target: name, outcome: "failed", detail: { code: err?.code ?? "error" } });
      throw fail("the browser did not answer, so what it is signed in to was not read", "browser_unreachable", 502);
    }
    if (read?.enabled === false) throw fail(String(read.reason ?? "Reading a browser profile is not available on this installation."), "not_enabled", 409);
    const checked = read?.up === true;
    if (checked) await lock.run(async () => keepAll([[name, read]]));
    const after = await snapshot(tenant, adapter);
    const entry = after.enabled ? after.owned.find((e) => e.info.name === name) : undefined;
    if (!entry) throw fail("there is no such browser profile", "not_found", 404);
    return { checked, profile: view(tenant, caller, entry) };
  }

  /**
   * A site the person says they are signed in to, which the browser could not show (the wizard's "That is me"): kept in the profile's record as a
   * note (`source: "confirmed"` in the list), with the account the person typed when they typed one. The person is never blocked from finishing for a site that
   * does not expose its account. It claims nothing about the site: the list draws it differently from a verified sign-in.
   */
  async function confirm(caller, name, body = {}) {
    const action = "browser.confirm";
    return lock.run(async () => {
      const { tenant, adapter, entry } = await manageable(caller, name, action);
      const refuse = (message, code) => {
        audit.record({ actor: caller, action, target: name, outcome: "refused", detail: { code } });
        return fail(message, code, 422);
      };
      const host = typeof body.host === "string" ? body.host.trim().toLowerCase() : "";
      if (!SITE_HOST.test(host) || !host.includes(".")) throw refuse("a site is a host name such as example.com", "bad_site");
      if (body.account !== undefined && body.account !== null && typeof body.account !== "string") throw refuse("the account is a line of text", "invalid");
      // eslint-disable-next-line no-control-regex
      const account = String(body.account ?? "").replace(/[\u0000-\u001f\u007f]+/g, " ").trim().slice(0, MAX_ACCOUNT_NOTE);
      const records = readRecords();
      const record = Object.hasOwn(records, name) ? records[name] : { owner: null, createdBy: null, createdAt: null, imports: [] };
      records[name] = record;
      const kept = storedConfirmations(record).filter((c) => c.host !== host);
      kept.push({ host, ...(account ? { account } : {}), at: now().toISOString() });
      record.confirmed = kept.slice(-MAX_CONFIRMED);
      writeRecords(records);
      audit.record({ actor: caller, action, target: name, outcome: "ok", detail: { named: account !== "" } });
      const after = await snapshot(tenant, adapter);
      const fresh = after.enabled ? after.owned.find((e) => e.info.name === name) : undefined;
      return { profile: view(tenant, caller, fresh ?? entry) };
    });
  }

  /**
   * Gives a profile a display name, or takes it back with an empty one. Only the record changes: the id, the container and the mounts do not, and
   * nothing restarts. Whoever may manage the profile may name it.
   */
  async function rename(caller, name, body = {}) {
    const action = "browser.rename";
    return lock.run(async () => {
      const { tenant, adapter, entry } = await manageable(caller, name, action);
      if (typeof body?.label !== "string") {
        audit.record({ actor: caller, action, target: name, outcome: "refused", detail: { code: "invalid" } });
        throw fail("the name is a line of text", "invalid", 422);
      }
      // eslint-disable-next-line no-control-regex
      const label = body.label.replace(/[\u0000-\u001f\u007f]+/g, "").trim().slice(0, MAX_LABEL);
      const records = readRecords();
      const record = Object.hasOwn(records, name) ? records[name] : { owner: null, createdBy: null, createdAt: null, imports: [] };
      if (label) {
        record.label = label;
        records[name] = record;
      } else {
        delete record.label;
        const empty = !record.createdBy && !record.owner && (record.imports ?? []).length === 0 && Object.keys(record).every((k) => ["owner", "createdBy", "createdAt", "imports"].includes(k));
        if (empty) delete records[name];
        else records[name] = record;
      }
      writeRecords(records);
      // Only how long the name is, as the other actions record counts and not text.
      audit.record({ actor: caller, action, target: name, outcome: "ok", detail: { length: label.length } });
      const after = await snapshot(tenant, adapter);
      const fresh = after.enabled ? after.owned.find((e) => e.info.name === name) : undefined;
      return { profile: view(tenant, caller, fresh ?? entry) };
    });
  }

  /**
   * Changes who a profile belongs to, which voices use it and what it is for: `{ owner?, voices?, purpose?, label? }`.
   *
   * Whoever may manage the profile may name it, describe it (`purpose`, a line of their own: never the operator's notes) and choose its `voices` among the voices they may
   * use (a voice they may not use keeps what it has). Giving it to somebody else (`owner`, a person of the installation) is `settings.write`'s. The mount and the voices
   * are the tenant file's, so that half is one change made through the Settings service's own path (`change`: the schema and the render in a scratch copy, the history with
   * an undo, the commit with the caller as author, the apply job, an audit entry `browser.mount`); the record of a profile made here (owner, purpose, name) is this
   * service's. A profile made here has a mount while it has voices: it is generated (`browser-mounts.mjs`) when the first one is given and goes with the last.
   * Answers `{ profile, change }` (`change` is the tenant change when there was one: `{ commit, job }`).
   */
  async function update(caller, name, body = {}) {
    const action = "browser.update";
    const keys = ["label", "purpose", "owner", "voices"].filter((key) => body !== null && typeof body === "object" && body[key] !== undefined);
    if (keys.length === 1 && keys[0] === "label") return rename(caller, name, body);
    return lock.run(async () => {
      const { tenant, adapter, entry } = await manageable(caller, name, action);
      const refuse = (message, code, status = 422) => {
        audit.record({ actor: caller, action, target: name, outcome: "refused", detail: { code } });
        return fail(message, code, status);
      };
      if (keys.length === 0) throw refuse("send what changes: `owner`, `voices`, `purpose` or `label`", "invalid");
      if (keys.includes("label") && typeof body.label !== "string") throw refuse("the name is a line of text", "invalid");
      if (keys.includes("purpose") && typeof body.purpose !== "string") throw refuse("the purpose is a line of text", "invalid");
      if (keys.includes("voices") && (!Array.isArray(body.voices) || body.voices.length > MAX_VOICES || body.voices.some((id) => typeof id !== "string"))) throw refuse("the voices are a list of voice ids", "invalid");
      if (keys.includes("owner") && (typeof body.owner !== "string" || !EMAIL.test(body.owner.trim()))) throw refuse("the owner is an email address", "invalid");
      const writer = can(tenant, caller.email, CAPABILITY.write);
      let owner = entry.owner;
      if (keys.includes("owner") && normalizeEmail(body.owner) !== entry.owner) {
        // A profile is given away by whoever may change settings, not by the person who has it.
        if (!writer) throw deny(caller, action, name, { capability: CAPABILITY.write, field: "owner" });
        if (!peopleOf(tenant).includes(normalizeEmail(body.owner))) throw refuse("the owner is a person of this installation: its owner or a member of one of its roles", "unknown_person");
        owner = normalizeEmail(body.owner);
      }
      const purpose = keys.includes("purpose") ? oneLine(body.purpose, MAX_PURPOSE) : null;
      // eslint-disable-next-line no-control-regex
      const label = keys.includes("label") ? body.label.replace(/[\u0000-\u001f\u007f]+/g, "").trim().slice(0, MAX_LABEL) : null;
      const oldMount = entry.mount?.server ?? null;
      const oldVoices = oldMount ? voicesOf(tenant, oldMount, caller.email) : [];

      // The tenant file's half.
      let made = null;
      let voices = null;
      if (keys.includes("voices") || (owner !== entry.owner && oldMount !== null)) {
        if (typeof change !== "function" || typeof current !== "function") throw fail("this service cannot change the configuration", "not_enabled", 409);
        if (owner === null) throw refuse("give the profile an owner before voices use it", "no_owner");
        const cur = await current();
        // An administrator may touch every shared voice, never one that belongs to another person.
        const mayTouch = (id) => canUseVoice(tenant, caller.email, id) || (writer && voiceOwner(tenant, id) === null);
        let token = null;
        if (oldMount === null && keys.includes("voices") && body.voices.length > 0 && typeof adapter.token === "function") {
          try {
            token = await adapter.token(name);
          } catch {
            token = null;
          }
        }
        const plan = planProfile({ config: cur.config, profile: name, cdpUrl: entry.info.cdpUrl, made: entry.createdHere, mount: oldMount, owner, voices: keys.includes("voices") ? body.voices : null, mayTouch, token });
        if (plan.problem) {
          if (plan.problem.code === "forbidden") throw deny(caller, action, name, { reason: "voice" });
          throw refuse(plan.problem.message, plan.problem.code, ["name_taken", "token_unavailable"].includes(plan.problem.code) ? 409 : 422);
        }
        voices = plan.voices;
        if (plan.ops.length > 0) {
          const planned = structuredClone(cur.config);
          const guard = (now, verdict) => {
            if (!isDeepStrictEqual(now.config, planned)) throw fail("the configuration changed while this was being worked out; try again", "conflict", 409);
            if (!verdict.paths.every((path) => ["servers", "voices", "credentials"].includes(path[0]))) throw fail("a browser's owner and voices change servers, voices and the bearer's name, and nothing else", "forbidden", 403);
          };
          const note = typeof body.note === "string" ? body.note : undefined;
          try {
            made = await change(caller, { ops: plan.ops, credentials: plan.credentials, ...(note ? { note } : {}) }, { internal: { action: "browser.mount", guard } });
          } catch (err) {
            if (err instanceof ChangeError) audit.record({ actor: caller, action, target: name, outcome: err.code === "forbidden" ? "denied" : "refused", detail: { code: err.code } });
            throw err;
          }
        }
      }

      // This service's half: the record.
      const records = readRecords();
      const record = Object.hasOwn(records, name) ? records[name] : { owner: null, createdBy: null, createdAt: null, imports: [] };
      if (purpose !== null) {
        if (purpose) record.purpose = purpose;
        else delete record.purpose;
      }
      if (label !== null) {
        if (label) record.label = label;
        else delete record.label;
      }
      // A profile of the tenant file is its mount's: its owner is not kept twice.
      if (entry.createdHere && owner !== entry.owner) record.owner = owner;
      const empty = !record.createdBy && !record.owner && (record.imports ?? []).length === 0 && Object.keys(record).every((k) => ["owner", "createdBy", "createdAt", "imports"].includes(k));
      if (empty) delete records[name];
      else records[name] = record;
      writeRecords(records);

      const detail = {
        fields: keys,
        ...(owner !== entry.owner ? { owner: { from: entry.owner, to: owner } } : {}),
        ...(voices !== null ? { voices: { added: voices.filter((id) => !oldVoices.includes(id)), removed: oldVoices.filter((id) => !voices.includes(id)) } } : {}),
        ...(made && !made.unchanged ? { commit: made.commit, job: made.job?.id } : {}),
        ...(purpose !== null ? { purposeLength: purpose.length } : {}),
        ...(label !== null ? { labelLength: label.length } : {}),
      };
      audit.record({ actor: caller, action, target: name, outcome: "ok", detail });
      const fresh = await tenantNow();
      const after = fresh ? await snapshot(fresh, adapter) : { enabled: false };
      const seen = after.enabled ? after.owned.find((e) => e.info.name === name) : undefined;
      return { profile: view(fresh ?? tenant, caller, seen ?? entry), change: made && !made.unchanged ? { commit: made.commit, job: made.job?.id ?? null } : null };
    });
  }

  /**
   * The schedule: a read of every running profile now and then every `tickMs` (a minute), so a sign-in or a sign-out shows within a minute or two.
   * @returns {() => void} stops it
   */
  function start({ tickMs = 60_000 } = {}) {
    let running = false;
    const tick = async () => {
      if (running) return;
      running = true;
      try {
        await sweep();
      } finally {
        running = false;
      }
    };
    tick();
    timer = setInterval(tick, tickMs);
    timer.unref?.();
    return stop;
  }
  function stop() {
    clearInterval(timer);
    timer = null;
  }


  // ---- removing one --------------------------------------------------------------------------------------------------

  /**
   * Deletes a profile this service made, with its data (the harness decides what that means on its machine). Refused, nothing touched, for a profile a
   * mount names (a voice would be left pointing at nothing: the connector goes first) and for one the tenant file's own voices use (the operator's,
   * never removable from here). A person in the profile right now is a 409 `profile_busy`.
   */
  async function remove(caller, name) {
    const action = "browser.remove";
    return lock.run(async () => {
      const { tenant, adapter, entry } = await manageable(caller, name, action);
      const refuse = (message, code, problems = []) => {
        audit.record({ actor: caller, action, target: name, outcome: "refused", detail: { code } });
        return fail(message, code, 409, problems);
      };
      if (!entry.createdHere) throw refuse("this profile is part of the installation's own configuration: the operator removes it, not Settings", "operators");
      const mount = mountsOf(tenant).get(portOf(entry.info.cdpUrl));
      if (mount) throw refuse(`the connector ${mount.server} uses this profile: remove or change that connector first, so no voice is left pointing at nothing`, "mounted", [{ path: "servers", message: mount.server }]);
      let result;
      try {
        result = await adapter.remove({ name });
      } catch (err) {
        if (err?.code === "profile_busy") throw refuse("somebody is signed in to this profile right now; finish or end that first, then remove it", "profile_busy");
        if (err?.code === "not_removable") throw refuse("this profile is part of the installation's own configuration: the operator removes it, not Settings", "operators");
        audit.record({ actor: caller, action, target: name, outcome: "failed", detail: { code: err?.code ?? "error" } });
        throw err;
      }
      if (result?.enabled === false) throw refuse(String(result.reason ?? "Removing a browser profile is not available on this installation."), "not_enabled");
      const records = readRecords();
      if (Object.hasOwn(records, name)) {
        delete records[name];
        writeRecords(records);
      }
      audit.record({ actor: caller, action, target: name, outcome: "ok", detail: { domains: accountList(entry.info.services, entry.record).length } });
      return { name, removed: true };
    });
  }

  /** The profiles of one person, by name and purpose, for their export (`export.mjs`): the caller is the person, and no login is read. */
  async function listPerson(addresses) {
    const tenant = await tenantNow();
    if (tenant === null) throw new Error("the configuration does not load");
    const { names, records } = await profilesOf(tenant, addresses);
    return names.map((name) => ({ name, purpose: records[name]?.purpose ?? null }));
  }

  /**
   * By browser mount, the profile it drives and the sign-ins last seen in it, for Vera's daily visits (`initiative-sources.mjs`).
   * A profile never looked at says nothing, so no sign-in of it is taken for lost.
   * @returns {Promise<Record<string, { profile: string, items: object[] }>>}
   */
  async function signInsByMount() {
    const tenant = await tenantNow();
    if (tenant === null) return {};
    const taken = await snapshot(tenant, await adapterFor(tenant));
    if (!taken.enabled) return {};
    return Object.fromEntries(
      taken.owned
        .filter((entry) => entry.mount !== null && entry.record?.accounts?.checkedAt)
        .map((entry) => [entry.mount.server, { profile: entry.info.name, items: entry.record.accounts.items ?? [] }]),
    );
  }

  return { signInsByMount, list, create, update, preview, importCookies, remove, logo, refresh, confirm, rename, sweep, start, stop, reassignOwner, erasePerson, countPerson, listPerson };
}
