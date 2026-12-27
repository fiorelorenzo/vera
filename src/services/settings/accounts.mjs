// The Accounts API (docs/develop/servers/settings.md, "Accounts"): the Claude and ChatGPT plan accounts of an installation, the pool. A
// person signs in to their own account from the head's Settings area; an administrator connects any number and gives each to one or more
// people (a person may hold several per service); a turn on a `subscription` provider is routed only across the accounts given to the person
// whose turn it is. The accounts live in the subscription proxy (`src/providers/subscription-proxy.mjs`); this file is the one place that
// decides whose an account is, who may sign one in, give or remove one, which accounts a turn may try and what a person is shown. It holds no
// token: the proxy keeps them, and the usage windows are asked of the provider by the proxy itself.
//
// Ownership is stored in the proxy's credential, not in a file of ours: `prefix` is the account's own routing prefix (HMAC of its credential
// name under the installation's identity key, `accountPrefix`) and `note` is `{"o":"<head user id>","e":"<email>","v":3,"n":"<name>","g":[...]}`:
// who connected it, the name the administrator gave it, and who it is given to with which models (`g` holds an email, `role:<name>` or
// `service:<id>` for every model and `{"w","m"}` for a subset of model ids; the notes of the pool before grants, `v: 2` with emails only, read
// as "these people, every model"). An account with no note, or a note that is not a pool note, is unassigned: administrators see it and may remove it, nobody
// else sees it, and no turn is routed to it.
//
// The same rule serves the model picker (`choices`: one group per account the person may use, the models granted, the pick of
// a model naming the account) and its preview for an administrator (`choices` of a named person): `modelChoicesFor`, which also
// reads the API keys' grants from the tenant file. `route` is asked for the model of the turn and returns only accounts that grant it.
// `model` answers which model a job of the caller's runs on (`resolveModel`): the same accounts and grants, never another person's.
// `jobs` is the person's own list of those answers, and `setJobModel` the one choice a person makes in it: stored here beside the switch
// preference and read at every `model`, so the head and the host services honour it with no rule of their own, and a choice the person may
// no longer use is left aside, with the reason said in the list.
//
// Background work (`background`) is held while every account that would pay has a window above `BACKGROUND_WINDOW_LIMIT`: `route` then names
// no account and says when to ask again, and `model` answers `window`. The windows are the ones `route` already reads; a chat is never held.
//
// Routing (`route`, `next`). The proxy serves an account only for its own prefix, and a model name carries one prefix, so the head asks
// this service for the caller's accounts before every request, from the signed identity alone, and tries them in the order given (most
// headroom first), the next one when a limit error answers. Taking an account away is a note change: the next request does not see it.
// A person may turn that switch off per service (`preferences`): `route` then names exactly one account, the one they chose (else the
// earliest-added usable one they hold), even when it is at its limit, so the turn fails with that account's own limit message; `[]` when it is
// not usable or no longer theirs. The preference is stored here, in `preferencesFile`, keyed by the signed identity's user id.
//
// Sign-in. The proxy's sign-in is a session of five minutes whose provider page redirects the person's browser to a loopback address
// that does not load on their phone; the person pastes that whole address back (`complete`). At most ONE sign-in per service is open on
// the installation at a time, because the proxy cannot say whose a new account is: the service itself (not the browser) polls the proxy
// until the sign-in ends, then stamps the account(s) that appeared with the signer's note and prefix, and only then answers `ok`. A person
// who signs in to an account that already exists upstream overwrites its credential file in the proxy, which loses its prefix and note:
// the service puts them back as they were, and when the account is held by someone else it answers `confirm` (who holds it) instead of
// `ok`; only `confirmSignIn` moves it (or, for an administrator, shares it). The signer's own account signed in again just keeps working.
//
// Every mutation, refused or done, is an entry in the audit trail (never an address a person pasted: it carries a one-time code).
import { ALL, modelsOf, canUseVoice, normalizeEmail, ownerEmail, roleOf } from "../../tenant/capabilities.mjs";
import { ALL_MODELS, MAX_ACCOUNT_NAME, normalizeGrants, normalizeModels, normalizeWho, roleNameOf, whoKind } from "../../providers/model-grants.mjs";
import { allowsModel, modelChoicesFor, modelsGranted, modelsHeld, splitChoiceRef } from "../../providers/model-access.mjs";
import { modelJobs, modelTier, resolveModel, talkingJob } from "../../providers/model-jobs.mjs";
import { ACCOUNT_SERVICE_IDS, RETIRED_HOLDERS, SERVICE_HOLDER_PREFIX, serviceHolder, serviceOfHolder, splitModelRef, subscriptionProviders } from "../../providers/model-providers.mjs";
import { backgroundHold } from "../../providers/usage-windows.mjs";
import { PROXY_SERVICES, accountPrefix, createProxyClient, ownerOfNote, poolNote, poolOfNote, readManagementKey, createRenewalCheck, sweepRefreshReceipts } from "../../providers/subscription-proxy.mjs";
import { ChangeError } from "./changes.mjs";
import { accountAccess } from "../../tenant/capabilities.mjs";
import { refusedMessage } from "./own-accounts.mjs";
import { chmodSync, existsSync, mkdirSync, readFileSync, readdirSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

const MANAGE = "users.manage";
const SERVICE_NAME = { claude: "Claude", codex: "ChatGPT" };
const MAX_REDIRECT = 4096;
const MAX_ID = 300;
const MAX_PEOPLE = 200;
/** A turn asks for its voice, its summaries and its title. */
const MAX_TURN_JOBS = 8;
/** The roles an administrator can give an account to: every declared role and the built-in member role. */
const rolesOfTenant = (tenant) => [...new Set([...(tenant.roles ?? []).map((role) => String(role.name)), "member"])];
/** How long a finished or failed sign-in is still answered by `GET sign-in`, so a page that was away still learns how it ended. */
const KEEP_MS = 15 * 60_000;

class Mutex {
  #tail = Promise.resolve();
  run(fn) {
    const result = this.#tail.then(fn, fn);
    this.#tail = result.catch(() => {});
    return result;
  }
}

const fail = (message, code, status) => new ChangeError(message, { code, status });
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const isoOf = (value) => (typeof value === "string" && !Number.isNaN(Date.parse(value)) ? new Date(value).toISOString() : null);

/** What tells a credential file from its earlier self: it moves when the file is written again. */
const signatureOf = (account) => `${account.addedAt ?? ""}|${account.modifiedAt ?? ""}`;

/**
 * Whether `email` may sign in to `service`: an administrator always, else a role that reaches a model of a `subscription` provider of that
 * service (`modelsOf`, or a voice the role may talk to whose own model is one: the voice's model is reached without being picked).
 */
export function reachesService(tenant, email, service, { admin }) {
  if (admin) return true;
  const providers = subscriptionProviders(tenant).filter((provider) => provider.service === service);
  if (providers.length === 0) return false;
  const on = (ref) => typeof ref === "string" && providers.some((provider) => ref.startsWith(`${provider.id}/`));
  const models = modelsOf(tenant, email);
  if (models.includes(ALL) || models.some(on)) return true;
  return (tenant.voices ?? []).some((voice) => on(voice.model) && canUseVoice(tenant, email, voice.id));
}

/** The people an administrator can give an account to without typing: the installation's owner and every role's members, lowercase. */
function peopleOfTenant(tenant) {
  const everyone = new Set([ownerEmail(tenant), ...(tenant.roles ?? []).flatMap((role) => role.members ?? []).map(normalizeEmail)]);
  everyone.delete(null);
  everyone.delete("");
  return [...everyone].sort();
}

/**
 * @param {{
 *   audit: ReturnType<import("./audit.mjs").openAudit>,
 *   tenantNow: () => Promise<object|null>,
 *   docNow: () => Promise<object>,
 *   can: (tenant: object|null, email: string|null, capability: string) => boolean,
 *   credentialRoot: (tenant: object) => string,
 *   identityKey: () => string|null,
 *   preferencesFile: string,
 *   port: number,
 *   proxyAuthDir: (tenant: object) => string,
 *   fetch?: typeof fetch,
 *   now?: () => number,
 *   pollMs?: number, ttlMs?: number, windowsTtlMs?: number, windowsRetryMs?: number,
 *   log?: (line: object) => void,
 *   ownKeys?: ReturnType<typeof import("./own-keys.mjs").createOwnKeys> | null,
 * }} options `docNow` is the tenant file as written, without the loader's defaults; `credentialRoot` is where the proxy's management key file
 *   lives (the tenant's credential root); `identityKey` is read at the
 *   moment it is needed. Timings are the test seams: the proxy's sign-in lasts five minutes (`ttlMs`) and is asked every two seconds
 *   (`pollMs`); an account's windows are asked of the provider at most once per `windowsTtlMs` (the usage endpoints rate limit hard).
 */
export function createAccounts({ audit, tenantNow, docNow, can, credentialRoot, identityKey, preferencesFile, port, proxyAuthDir, fetch: fetchImpl = fetch, now = () => Date.now(), pollMs = 2000, ttlMs = 300_000, windowsTtlMs = 5 * 60_000, windowsRetryMs = 60_000, log = () => {}, ownKeys = null }) {
  const startLock = new Mutex();
  /** `state` -> the open or recently ended sign-in. Process memory only: a restart ends every open sign-in (the proxy's sessions are process-local too). */
  const sessions = new Map();
  /** `<name>|<auth index>` -> `{ at, windows, ok }`: the last answer and when it was asked. */
  const cache = new Map();
  const preferencesLock = new Mutex();
  let closed = false;

  // ---- the person's preference ---------------------------------------------------------------------------------------

  /** `{ [userId]: { [service]: { autoSwitch, account } } }` as stored; a missing or unreadable file is nobody's preference. */
  function readPreferences() {
    if (!existsSync(preferencesFile)) return {};
    try {
      const data = JSON.parse(readFileSync(preferencesFile, "utf8"));
      return data !== null && typeof data === "object" && !Array.isArray(data) ? data : {};
    } catch {
      return {};
    }
  }

  function writePreferences(all) {
    mkdirSync(dirname(preferencesFile), { recursive: true, mode: 0o700 });
    const tmp = `${preferencesFile}.${process.pid}.tmp`;
    writeFileSync(tmp, `${JSON.stringify(all, null, 2)}\n`, { mode: 0o600 });
    chmodSync(tmp, 0o600);
    renameSync(tmp, preferencesFile);
  }

  /** The caller's preference for one service: the switch on and no account chosen when nothing is stored. */
  function preferenceOf(all, userId, service) {
    const stored = Object.hasOwn(all, userId) ? all[userId]?.[service] : undefined;
    return { autoSwitch: stored?.autoSwitch !== false, account: typeof stored?.account === "string" ? stored.account : null };
  }

  /** `{ <job id>: "<provider>/<model>" }`: the models the person chose, as stored, whether or not they may still use them. */
  function jobChoicesOf(userId) {
    const all = readPreferences();
    const stored = userId !== undefined && Object.hasOwn(all, userId) ? all[userId]?.jobs : undefined;
    return stored !== null && typeof stored === "object" ? stored : {};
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

  const isAdmin = (tenant, caller) => Boolean(caller?.email) && can(tenant, caller.email, MANAGE);
  const isMine = (account, caller) => Boolean(caller?.userId) && ownerOfNote(account.note)?.id === caller.userId;
  /**
   * What the caller may use of this account: `{ all, ids }` (the models granted by the grants that are theirs, by their email or their role), or
   * `null`.
   */
  function grantedTo(tenant, account, caller) {
    const pool = poolOfNote(account.note);
    if (pool === null || !caller?.userId) return null;
    return modelsGranted(tenant, caller.email, pool.grants);
  }
  /** Whether the account is given to the caller at all, for any model. */
  const holds = (tenant, account, caller) => grantedTo(tenant, account, caller) !== null;
  /** The accounts of `service` (working ones) the caller holds, at all: `signInAllowed` reads it. */
  async function holdsAccountOf(tenant, caller, service) {
    const proxy = await proxyOf(tenant);
    return proxy.state === "up" && proxy.accounts.some((account) => account.service === service && holds(tenant, account, caller));
  }
  /** Whether the caller signed an account of `service` in themselves. */
  async function ownsAccountOf(tenant, caller, service) {
    const proxy = await proxyOf(tenant);
    return proxy.state === "up" && proxy.accounts.some((account) => account.service === service && isMine(account, caller));
  }
  /** An account whose renewal is refused reads as expired in the list, hours before it stops answering; nothing that picks an account for a turn reads this. */
  const renewalRefused = createRenewalCheck();
  /** The prefix a turn on this account carries: its own. */
  const prefixOf = (key, account) => accountPrefix(key, account.name);

  /** `{ state: "off" }`, `{ state: "down" }` or `{ state: "up", client, accounts }`: whether the proxy is set up here, answers, and what it holds. */
  async function proxyOf(tenant) {
    if (!tenant.features?.subscriptionProxy) return { state: "off" };
    const managementKey = readManagementKey(credentialRoot(tenant));
    if (!managementKey) return { state: "off" };
    const client = createProxyClient({ port, managementKey, fetch: fetchImpl });
    try {
      return { state: "up", client, accounts: await client.accounts() };
    } catch (err) {
      log({ level: "warn", msg: "the subscription proxy did not answer", error: String(err?.message ?? err).slice(0, 200) });
      return { state: "down" };
    }
  }

  async function needProxy(tenant, caller, action) {
    const proxy = await proxyOf(tenant);
    if (proxy.state === "up") return proxy;
    audit.record({ actor: caller, action, outcome: "refused", detail: { proxy: proxy.state } });
    throw proxy.state === "off"
      ? fail("The subscription proxy is not set up on this installation.", "proxy_off", 409)
      : fail("The subscription proxy does not answer right now. Try again in a moment.", "proxy_down", 503);
  }

  // ---- windows -------------------------------------------------------------------------------------------------------

  /** An account's windows, from the cache when asked within `windowsTtlMs`; the last good answer when a refresh fails; `[]` when there never was one. */
  function windowsOf(client, account) {
    const key = `${account.name}|${account.authIndex}`;
    const hit = cache.get(key);
    if (hit?.pending) return hit.pending;
    if (hit && now() - hit.at < (hit.ok ? windowsTtlMs : windowsRetryMs)) return Promise.resolve(hit.windows);
    const pending = client.windows(account).then(
      (windows) => {
        cache.set(key, { at: now(), windows, ok: true });
        return windows;
      },
      (err) => {
        log({ level: "warn", msg: "an account's windows could not be read", account: account.name, error: String(err?.message ?? err).slice(0, 200) });
        const windows = hit?.windows ?? [];
        cache.set(key, { at: now(), windows, ok: false });
        return windows;
      },
    );
    cache.set(key, { ...(hit ?? { at: 0, windows: [], ok: false }), pending });
    return pending;
  }

  // ---- reading -------------------------------------------------------------------------------------------------------

  /** The providers the person's own key is on. */
  const ownKeysOf = (tenant, person) => ownKeys?.active(tenant, person) ?? new Set();

  /**
   * `{ proxy: { state }, services, accounts, keys }`: the caller's own accounts, or everyone's for an administrator. `services` are the services
   * the caller has an account of that works. `keys` are the caller's own API keys (`own-keys.mjs`, `view`), and for an administrator who else has one.
   */
  async function list(caller) {
    const tenant = await tenantOrThrow(caller, "account.list");
    const proxy = await proxyOf(tenant);
    const admin = isAdmin(tenant, caller);
    // An administrator is told whose memory waits, also where there is no proxy (every plan is then keys'); a proxy that does not answer says nothing either way.
    const waiting = admin && proxy.state !== "down" ? await memoryWaiting(tenant, proxy.state === "up" ? proxy.accounts : []) : null;
    const extra = { ...(waiting === null ? {} : { memoryWaiting: waiting }), ...(ownKeys === null ? {} : { keys: ownKeys.view(tenant, caller, { admin }) }) };
    if (proxy.state !== "up") return { proxy: { state: proxy.state }, services: [], accounts: [], ...extra };
    const visible = proxy.accounts.filter((account) => admin || isMine(account, caller) || holds(tenant, account, caller));
    const accounts = await Promise.all(
      visible.map(async (account) => {
        const pool = poolOfNote(account.note);
        return {
          id: account.name,
          service: account.service,
          label: account.label ?? account.email ?? account.name,
          email: account.email,
          name: pool?.name ?? null,
          state: (await renewalRefused(proxy.client, account)) ? "expired" : account.state,
          addedAt: isoOf(account.addedAt),
          mine: isMine(account, caller),
          given: holds(tenant, account, caller),
          owner: pool === null || !(admin || isMine(account, caller)) ? null : { id: pool.owner.id, name: pool.owner.email },
          ...(admin ? { grants: pool?.grants ?? [] } : {}),
          windows: await windowsOf(proxy.client, account),
        };
      }),
    );
    accounts.sort((a, b) => a.service.localeCompare(b.service) || String(a.addedAt).localeCompare(String(b.addedAt)) || a.id.localeCompare(b.id));
    const services = PROXY_SERVICES.filter((service) => visible.some((account) => account.service === service && account.state === "ok" && holds(tenant, account, caller)));
    return { proxy: { state: "up" }, services, accounts, ...(admin ? { people: peopleOfTenant(tenant), roles: rolesOfTenant(tenant), serviceHolders: ACCOUNT_SERVICE_IDS.map((id) => serviceHolder(id)) } : {}), ...extra };
  }

  /**
   * The people whose own memory archive waits because nothing of theirs can run the memory job (docs/develop/servers/hindsight.md, "Who pays for memory work"): no account
   * or key given, or none that can do it and works. A plan near its window is not listed, since it only waits for the reset. Null without memory.
   */
  async function memoryWaiting(tenant, proxyAccounts) {
    if (!tenant.features.memory) return null;
    const usable = proxyAccounts.filter((account) => account.state === "ok").map((account) => ({ ...choiceAccount(account), state: account.state }));
    const doc = await docNow();
    return peopleOfTenant(tenant).filter((email) => resolveModel(doc, "memory", { held: modelsHeld(tenant, email, { accounts: usable, job: "memory", ownKeys: ownKeysOf(tenant, { email }) }) })?.ref === null);
  }

  // ---- the picker ----------------------------------------------------------------------------------------------------

  /** An account as `modelChoicesFor` reads it: its name and address, and who it is given to. */
  function choiceAccount(account) {
    const pool = poolOfNote(account.note);
    const grants = [...(pool?.grants ?? [])];
    return { id: account.name, service: account.service, name: pool?.name ?? null, detail: account.email ?? account.label ?? null, grants: normalizeGrants(grants) };
  }

  /**
   * `{ person, role, proxy: { state }, groups, voices }`: the model picker of the caller: one group per account, plan or key, they may use, each
   * with the models granted and a `ref` that names the account when it is a plan's. With `{ person }` (an email), an administrator reads
   * the picker of that person exactly as they get it; their own switch between accounts is theirs alone, so it is read as on.
   * A plan account that does not work (signed out, an error) is not offered; `proxy.state` says when the proxy cannot be asked at all, and
   * then no plan is offered, while the keys still are.
   * `voices` is `{ <voice id>: reference }`, the model each voice on a plan, or one the person chose a model for, answers with, which the
   * composer names before the first message; `chosen` names those of them the person chose, which go before the model a chat is already on.
   * A voice on an API key with no choice answers on its own model, so it is not there, and one with nothing usable is not either; an
   * administrator's preview of another person has none.
   */
  async function choices(caller, { person } = {}) {
    const action = "account.choices";
    const tenant = await tenantOrThrow(caller, action);
    let email = normalizeEmail(caller?.email);
    let userId = caller?.userId;
    if (person !== undefined && person !== null && person !== "") {
      if (!isAdmin(tenant, caller)) {
        audit.record({ actor: caller, action, outcome: "denied", detail: { reason: "not an administrator" } });
        throw fail("Only an administrator reads what another person is offered.", "forbidden", 403);
      }
      const named = normalizeWho(person);
      if (named === null || whoKind(named) !== "person") throw fail("Name the person by their email address.", "invalid", 400);
      email = named;
      userId = undefined;
    }
    if (email === "") throw fail("This request does not say whose it is.", "invalid", 400);
    const holdings = await holdingsOf(tenant, email, userId);
    const stored = userId === undefined ? null : readPreferences();
    const autoSwitch = Object.fromEntries(PROXY_SERVICES.map((service) => [service, stored === null ? true : preferenceOf(stored, userId, service).autoSwitch]));
    const groups = modelChoicesFor(tenant, email, { accounts: holdings.working, autoSwitch, ownKeys: holdings.ownKeys });
    const mine = jobChoicesOf(userId);
    const voices = userId === undefined ? {} : await voiceModels(tenant, email, holdings, mine);
    const chosen = Object.keys(voices).filter((voice) => mine[`voice:${voice}`] === voices[voice]);
    return { person: email, role: roleOf(tenant, email).name, proxy: { state: holdings.proxy.state }, groups, voices, chosen };
  }

  // ---- the model of a job --------------------------------------------------------------------------------------------

  /**
   * The plan accounts a job of `email`'s may count: every one the proxy holds (`accounts`), those that work (`working`), and of those the ones
   * a turn spends (`paying`): for a plan whose account was picked with the chat's model (`account`), or whose switch is off and has a chosen
   * one, that account alone, as `route` will.
   */
  async function holdingsOf(tenant, email, userId, account) {
    // An administrator reading somebody else's picker (no `userId`) is not told which keys of their own they have.
    const own = userId === undefined ? new Set() : ownKeysOf(tenant, { userId, email });
    const proxy = await proxyOf(tenant);
    const accounts = proxy.state === "up" ? proxy.accounts.map((entry) => ({ ...choiceAccount(entry), state: entry.state })) : [];
    const working = accounts.filter((entry) => entry.state === "ok");
    const stored = userId === undefined ? {} : readPreferences();
    let paying = working;
    for (const service of PROXY_SERVICES) {
      const preference = preferenceOf(stored, userId, service);
      const only =
        paying.find((entry) => entry.id === account && entry.service === service && modelsGranted(tenant, email, entry.grants) !== null)?.id ??
        (preference.autoSwitch ? null : preference.account);
      if (only !== null) paying = paying.filter((entry) => entry.service !== service || entry.id === only);
    }
    return { proxy, accounts, working, paying, ownKeys: own };
  }

  /**
   * The model the person chose for the chat a job belongs to, when they may use it, so that the job follows their chat to that provider:
   * the voice named by the model the conversation's voice runs on (`own`), else the one a new chat opens on.
   */
  function spokenChoice(tenant, doc, email, choices, own, paying, held) {
    const talks = talkingJob(doc);
    const voices = tenant.voices ?? [];
    const voice = own === undefined || voices.find((entry) => `voice:${entry.id}` === talks)?.model === own ? talks : `voice:${voices.find((entry) => entry.model === own)?.id}`;
    const ref = choices[voice];
    return ref !== undefined && modelsHeld(tenant, email, { accounts: paying, job: voice, ownKeys: held }).has(ref) ? ref : undefined;
  }

  /**
   * `resolveModel` for one job of `email`'s over `holdings`, with the model they chose for it (`choices`) and with `reason` widened by what
   * only the service knows. `talking` is a chat with a voice: what is theirs counts whether or not it works, so a signed-out account is named
   * by the turn and not silently left. While the proxy does not answer, a model on a key they hold is answered as usual, and a chat that the
   * file or Vera's own pick puts on a plan's model is picked no other, so the turn waits for the proxy. A plan model the person chose cannot
   * be checked then and is left aside, so a voice the file puts on a key answers them on that key.
   */
  function resolveFor(tenant, doc, email, job, { proxy, accounts, paying, ownKeys: mine }, { own, chat, choices, talking = false, ...options }) {
    const held = (usable) => modelsHeld(tenant, email, { accounts: usable, job, own, ownKeys: mine });
    const granted = talking ? held(accounts) : undefined;
    const near = chat ?? spokenChoice(tenant, doc, email, choices, own, paying, mine) ?? own;
    const answerFor = (usable) => resolveModel(doc, job, { ...options, choice: choices[job], chat: near, held: held(usable), granted, talking });
    const answer = answerFor(paying);
    if (answer === null || answer.source === "follows") return answer;
    if (answer.ref !== null && !talking) return answer;
    // A chat's model is picked from what is theirs; where no account that works holds it, the refusal of the turn says why.
    if (answer.ref !== null && proxy.state !== "down") return held(paying).has(answer.ref) ? answer : { ...answer, reason: "account_unavailable" };
    if (proxy.state === "down") {
      // With no plan readable, what was answered is a key's. It stands where they chose that key model, or where the file and Vera's pick have the chat on no plan's.
      const meant = options.kept ?? (tenant.voices ?? []).find((voice) => `voice:${voice.id}` === job)?.model;
      const onPlan = subscriptionProviders(tenant).some((provider) => provider.id === splitModelRef(meant?.split("#")[0])?.providerId);
      return answer.ref !== null && (answer.source === "person" || !onPlan) ? answer : { job: answer.job, ref: null, reason: "proxy_unreachable" };
    }
    const theirs = answerFor(accounts);
    // Summaries and scheduled chats follow whatever answers, so an account that does not work stops the chat, not them.
    if (theirs.source === "follows") return theirs;
    return theirs.ref === null ? answer : { job: answer.job, ref: null, reason: "account_unavailable" };
  }

  /**
   * `{ <voice id>: reference }` for each voice the person may talk to and has a model for whose model is not simply its own: on a plan,
   * or chosen by them (`choices`).
   */
  async function voiceModels(tenant, email, holdings, choices) {
    const plans = new Set(subscriptionProviders(tenant).map((provider) => provider.id));
    const onPlan = (tenant.voices ?? []).filter((voice) => (plans.has(splitModelRef(voice.model)?.providerId) || choices[`voice:${voice.id}`] !== undefined) && canUseVoice(tenant, email, voice.id));
    if (onPlan.length === 0) return {};
    const doc = await docNow();
    return Object.fromEntries(
      onPlan.flatMap((voice) => {
        const ref = resolveFor(tenant, doc, email, `voice:${voice.id}`, holdings, { choices, talking: true })?.ref;
        return ref ? [[voice.id, ref]] : [];
      }),
    );
  }

  /**
   * `{ job, ref, source }` or `{ job, ref: null, reason }`: the model a job of the caller's runs on (`resolveModel`, which says what
   * `chat`, `kept`, `exclude` and `talking` are; its `choice` is the one the person stored; `own` is `modelsHeld`'s, the model of the
   * conversation's voice; `account` is the one picked with the chat's model). Besides `resolveModel`'s reasons, a job that stopped says
   * `account_unavailable` (what could do it is theirs
   * and does not work now) or `proxy_unreachable` (their plans cannot be read). With `withRoute`, an answer on a plan carries `route`, what
   * `route` answers for its first call, so that asking for the model and for its accounts is one request. With `background`, a job whose plan
   * accounts are all above the window limit says `window` and, when known, `resetsAt`.
   */
  async function model(caller, job, { account, withRoute = false, background = false, ...options } = {}, read = new Map()) {
    const tenant = await tenantOrThrow(caller, "account.model");
    const email = normalizeEmail(caller?.email);
    if (email === "") throw fail("This request does not say whose it is.", "invalid", 400);
    if (!read.has(account)) read.set(account, await holdingsOf(tenant, email, caller.userId, account));
    const holdings = read.get(account);
    const answer = resolveFor(tenant, await docNow(), email, job, holdings, { ...options, choices: jobChoicesOf(caller.userId) });
    if (answer === null) throw fail("There is no such job.", "invalid", 400);
    if (answer.ref === null) return answer;
    const waiting = background ? await heldFor(tenant, caller, answer.ref, account) : null;
    if (waiting) return { job: answer.job, ref: null, reason: "window", resetsAt: waiting.resetsAt };
    const parts = withRoute ? splitModelRef(answer.ref.split("#")[0]) : null;
    const plan = parts === null ? undefined : subscriptionProviders(tenant).find((provider) => provider.id === parts.providerId);
    return plan === undefined ? answer : { ...answer, route: await route(caller, plan.service, { model: parts.modelId, account, background }) };
  }

  /**
   * `{ answers }`: `model` for each of `jobs`, in their order, so that what one turn needs is one question. A job that names no `chat` after
   * a chat with a voice (`talking`) takes the model that voice was answered.
   */
  async function turnModels(caller, { jobs: asked } = {}) {
    if (!Array.isArray(asked) || asked.length === 0 || asked.length > MAX_TURN_JOBS) throw fail("Name the jobs of the turn.", "invalid", 400);
    const text = (value) => (typeof value === "string" && value !== "" ? value : undefined);
    const read = new Map();
    const answers = [];
    let spoken;
    for (const entry of asked) {
      const talking = entry?.talking === true;
      const answer = await model(caller, text(entry?.job), { chat: text(entry?.chat) ?? spoken, own: text(entry?.own), kept: text(entry?.kept), account: text(entry?.account), talking, withRoute: entry?.route === true }, read);
      if (talking && answer.ref !== null) spoken = answer.ref;
      answers.push(answer);
    }
    return { answers };
  }

  /** Why background work on `ref` waits (`{ resetsAt }`), or null: a model on an API key has no window. */
  async function heldFor(tenant, caller, ref, account) {
    const parts = splitChoiceRef(ref);
    const provider = subscriptionProviders(tenant).find((entry) => entry.id === parts.providerId);
    if (provider === undefined) return null;
    const { waiting } = await candidates(tenant, caller, provider.service, "account.model", { model: parts.modelId, account: parts.accountId ?? account, background: true });
    return waiting ?? null;
  }

  // ---- the person's list ---------------------------------------------------------------------------------------------

  /**
   * The jobs on the person's list: every job the installation runs (`modelJobs` of the file as written, the same entries `resolveModel`
   * answers for) of no voice, of a voice they may talk to, or of a delegated voice such a voice hands work to.
   */
  function listedJobs(tenant, doc, email) {
    const idle = (id) => (id === "quickPrompts" && tenant.features.quickPrompts !== true) || (id === "memory" && tenant.features.memory !== true);
    const talked = (tenant.voices ?? []).filter((voice) => canUseVoice(tenant, email, voice.id));
    const theirs = (job) => job.voice === undefined || talked.some((voice) => voice.id === job.voice || (job.kind === "delegated" && voice.subagents?.childVoices?.includes(job.voice)));
    return modelJobs(doc).filter((job) => job.inactive === undefined && !idle(job.id) && theirs(job));
  }

  /** The model that answers the person's chat, which a job never made by the calling model (`another`) is neither run on nor offered. */
  function answeringModel(tenant, doc, email, holdings, choices) {
    const talks = talkingJob(doc);
    return talks === undefined ? undefined : (resolveFor(tenant, doc, email, talks, holdings, { choices, talking: true })?.ref ?? undefined);
  }

  /** Whether two references name one model, whichever provider serves each. */
  const sameModel = (a, b) => a !== undefined && b !== undefined && splitModelRef(a.split("#")[0])?.modelId === splitModelRef(b.split("#")[0])?.modelId;

  /** The `<provider>/<model>` references the person may choose for `job`: theirs, on an account that works or a key, and able to do it. */
  function offeredFor(tenant, doc, email, job, working, answering) {
    if (job.choosable === false) return [];
    const offered = new Set();
    for (const group of modelChoicesFor(tenant, email, { accounts: working })) {
      const provider = (doc.models?.providers ?? []).find((entry) => entry.id === group.providerId);
      for (const { id } of group.models) {
        const model = provider?.models?.find((entry) => entry.id === id);
        const ref = `${group.providerId}/${id}`;
        if (model !== undefined && job.fits(provider, model) && !(job.another && sameModel(ref, answering))) offered.add(ref);
      }
    }
    return [...offered];
  }

  /** Why the model the person chose for `job` is not the one it runs on. */
  function refusalOf(tenant, email, job, ref, { proxy, accounts, paying }, own) {
    const parts = splitModelRef(ref);
    const provider = tenant.models.providers.find((entry) => entry.id === parts?.providerId);
    if (!provider?.models?.some((model) => model.id === parts.modelId)) return "gone";
    const holds = (usable) => modelsHeld(tenant, email, { accounts: usable, job, own }).has(ref);
    if (!holds(accounts) && !(provider.kind === "subscription" && proxy.state === "down")) return "not_held";
    if (proxy.state === "down") return "proxy_unreachable";
    return holds(paying) ? "cannot" : "account_unavailable";
  }

  /**
   * `{ proxy: { state }, models, chatProvider, jobs }`: the caller's own list. Each job carries what `model` answers for it (`ref`, `source`),
   * or why it stopped (`stopped`), or until when its background work is paused (`paused`); the model they chose (`chosen`) and, when it is
   * not the one that runs, why (`refused`); what it would run on without that choice (`automatic`) and what they may choose (`options`).
   * `models` describes every reference named, `chatProvider` is the provider their chat runs on. Nobody reads another person's.
   */
  async function jobs(caller) {
    const tenant = await tenantOrThrow(caller, "account.jobs");
    const email = normalizeEmail(caller?.email);
    if (email === "" || !caller?.userId) throw fail("This request does not say whose it is.", "invalid", 400);
    const holdings = await holdingsOf(tenant, email, caller.userId);
    const doc = await docNow();
    const choices = jobChoicesOf(caller.userId);
    const talks = talkingJob(doc);
    const own = (tenant.voices ?? []).find((voice) => `voice:${voice.id}` === talks)?.model;
    const answering = answeringModel(tenant, doc, email, holdings, choices);
    const providers = new Map((doc.models?.providers ?? []).map((provider) => [provider.id, provider]));
    const models = {};
    const described = (ref) => {
      const parts = splitModelRef(ref.split("#")[0]);
      const provider = providers.get(parts.providerId);
      const plain = `${parts.providerId}/${parts.modelId}`;
      const label = provider.models.find((model) => model.id === parts.modelId)?.label;
      models[plain] ??= { id: parts.modelId, label: label ?? parts.modelId, tier: modelTier(parts.modelId), providerId: provider.id, providerLabel: provider.label ?? provider.id, ...(provider.service ? { service: provider.service } : {}) };
      return plain;
    };

    let chatProvider = null;
    const listed = [];
    for (const job of listedJobs(tenant, doc, email)) {
      const talking = job.kind === "chat";
      const context = { own: job.voice === undefined ? own : undefined, talking, exclude: job.another && answering !== undefined ? [answering] : [] };
      const answer = resolveFor(tenant, doc, email, job.id, holdings, { ...context, choices });
      const chosen = job.choosable === false ? undefined : choices[job.id];
      const without = chosen === undefined ? answer : resolveFor(tenant, doc, email, job.id, holdings, { ...context, choices: { ...choices, [job.id]: undefined } });
      // A choice that does not run is still named, while the file lists it.
      if (chosen !== undefined && providers.get(splitModelRef(chosen)?.providerId)?.models.some((model) => model.id === splitModelRef(chosen).modelId)) described(chosen);
      const stopped = answer.source !== "follows" && (answer.ref === null || answer.reason !== undefined);
      const ref = answer.ref === null ? null : described(answer.ref);
      if (job.id === talks && ref !== null) chatProvider = models[ref].providerId;
      let service;
      if (stopped && answer.reason === "account_unavailable") {
        const theirs = answer.ref ?? resolveModel(doc, job, { held: modelsHeld(tenant, email, { accounts: holdings.accounts, job: job.id, own: context.own }), choice: choices[job.id], talking }).ref;
        service = theirs === null ? undefined : providers.get(splitModelRef(theirs.split("#")[0]).providerId)?.service;
      }
      const waiting = !stopped && job.background && ref !== null && holdings.proxy.state === "up" ? await heldFor(tenant, caller, answer.ref) : null;
      listed.push({
        id: job.id,
        group: job.group,
        ...(job.voice === undefined ? { name: job.name } : { voice: job.voice, label: tenant.voices.find((voice) => voice.id === job.voice).label }),
        help: job.help,
        ref,
        source: answer.source ?? null,
        ...(answer.source === "follows" ? { follows: job.follows } : {}),
        ...(stopped ? { stopped: { reason: answer.reason ?? "no_capable_model", ...(service ? { service } : {}) } } : {}),
        ...(waiting ? { paused: { resetsAt: waiting.resetsAt } } : {}),
        choosable: job.choosable !== false,
        chosen: chosen === undefined ? null : chosen,
        ...(chosen !== undefined && answer.source !== "person" ? { refused: job.another && sameModel(chosen, answering) ? "same_model" : refusalOf(tenant, email, job.id, chosen, holdings, context.own) } : {}),
        automatic: without.ref === null ? null : described(without.ref),
        options: offeredFor(tenant, doc, email, job, holdings.working, answering).map(described),
      });
    }
    return { proxy: { state: holdings.proxy.state }, models, chatProvider, jobs: listed };
  }

  /** Sets the model of one job of the caller's, `{ job, ref }`; `ref: null` goes back to automatic. Answers the list. */
  async function setJobModel(caller, body = {}) {
    const action = "account.job.set";
    const tenant = await tenantOrThrow(caller, action);
    const email = normalizeEmail(caller?.email);
    if (email === "" || !caller?.userId) throw fail("This request does not say whose it is.", "invalid", 400);
    const doc = await docNow();
    const job = listedJobs(tenant, doc, email).find((entry) => entry.id === body?.job);
    if (job === undefined || job.choosable === false) throw fail("There is no such job to choose a model for.", "not_found", 404);
    const ref = body.ref;
    if (ref !== null) {
      const holdings = await holdingsOf(tenant, email, caller.userId);
      const answering = answeringModel(tenant, doc, email, holdings, jobChoicesOf(caller.userId));
      if (typeof ref !== "string" || !offeredFor(tenant, doc, email, job, holdings.working, answering).includes(ref)) {
        audit.record({ actor: caller, action, target: job.id, outcome: "denied", detail: { model: String(ref).slice(0, 200) } });
        throw fail("That model is not one you may use for this job.", "forbidden", 403);
      }
    }
    await preferencesLock.run(() => {
      const all = readPreferences();
      const mine = Object.hasOwn(all, caller.userId) && all[caller.userId] !== null && typeof all[caller.userId] === "object" ? all[caller.userId] : {};
      const next = { ...jobChoicesOf(caller.userId) };
      if (ref === null) delete next[job.id];
      else next[job.id] = ref;
      writePreferences({ ...all, [caller.userId]: { ...mine, jobs: next } });
      audit.record({ actor: caller, action, target: job.id, outcome: "ok", detail: { model: ref } });
    });
    return jobs(caller);
  }

  // ---- signing in ----------------------------------------------------------------------------------------------------

  const open = (session) => session.status === "wait";
  const answerOf = (session) => ({
    status: session.status,
    ...(session.error === undefined ? {} : { error: session.error }),
    ...(session.code === undefined ? {} : { code: session.code }),
    ...(session.accountId === undefined ? {} : { accountId: session.accountId }),
    ...(session.status === "confirm" ? { account: { label: session.pending.label, holders: session.pending.holders }, canShare: session.canShare === true } : {}),
  });

  function purge() {
    for (const [state, session] of sessions) if (!open(session) && now() - session.endedAt > KEEP_MS) sessions.delete(state);
  }

  function end(session, status, extra = {}) {
    Object.assign(session, { status, endedAt: now(), ...extra });
  }

  /**
   * Makes the account(s) of the service that appeared or changed since the sign-in began the signer's, and says how it ended: `{ accountId }`,
   * or `{ pending }` when the sign-in reached an account someone else holds. That account's file was written again by the sign-in and lost
   * its prefix and note: it is put back exactly as the snapshot had it, at once, so its holders lose nothing while the person decides, and
   * the choice (`confirmSignIn`) is the only thing that moves it. Throws a sentence for the person.
   */
  async function assign(session) {
    const key = identityKey();
    if (!key) throw new Error("this service has no identity key to name the account's owner with");
    let changed = [];
    for (let attempt = 0; attempt < 4 && changed.length === 0; attempt += 1) {
      if (attempt > 0) await sleep(pollMs);
      const held = await session.client.accounts();
      // New, or written again with its owner lost (a person signing in to an account that exists upstream overwrites its file). A file that
      // moved but still names an owner was only refreshed by the proxy: never touched by whoever happens to be signing in.
      changed = held.filter((account) => account.service === session.service && (!session.snapshot.has(account.name) || (session.snapshot.get(account.name).signature !== signatureOf(account) && ownerOfNote(account.note) === null)));
    }
    if (changed.length === 0) throw new Error("the sign-in finished but no account appeared in the proxy");
    const mine = { uid: session.uid, email: session.email, grants: [{ who: normalizeEmail(session.email), models: [ALL_MODELS] }] };
    let accountId = null;
    let pending = null;
    let refused = false;
    for (const account of changed) {
      const before = session.snapshot.get(account.name)?.note ?? "";
      const prior = poolOfNote(before);
      // Signing in again only: an account that was not the signer's is neither made theirs nor offered to them. One the sign-in added is taken out again,
      // one that was there is put back as it was.
      if (session.againOnly && prior?.owner.id !== session.uid) {
        refused = true;
        if (!session.snapshot.has(account.name)) await session.client.remove(account.name);
        else await session.client.stamp(account.name, { prefix: prefixOf(key, account), note: before });
        cache.delete(`${account.name}|${account.authIndex}`);
        continue;
      }
      let stamp;
      if (prior === null) {
        stamp = { prefix: accountPrefix(key, account.name), note: poolNote(mine) };
      } else if (prior.owner.id === session.uid) {
        // The signer's own account, signed in again: it keeps working as it did, and whoever it is given to keeps it.
        stamp = { prefix: accountPrefix(key, account.name), note: poolNote({ uid: prior.owner.id, email: prior.owner.email ?? session.email, name: prior.name, grants: prior.grants }) };
      } else {
        stamp = { prefix: prefixOf(key, account), note: before };
        pending ??= { id: account.name, label: account.label ?? account.email ?? account.name, note: before, holders: prior.holders };
      }
      try {
        await session.client.stamp(account.name, stamp);
      } catch {
        await session.client.stamp(account.name, stamp);
      }
      cache.delete(`${account.name}|${account.authIndex}`);
      await makeUsable(session.client, account.name);
      accountId ??= account.name;
    }
    if (accountId === null && refused) return { refused: true };
    return pending !== null ? { pending } : { accountId };
  }

  /**
   * The proxy keeps the error of the earlier sign-in on its record of an account signed in again (v8.0.40: a re-read file carries the old state over), and no turn goes to an account in
   * error. Turning it off and on clears it; the sign-in is not done until the proxy reports the account usable.
   */
  async function makeUsable(client, name) {
    const read = async () => (await client.accounts()).find((account) => account.name === name);
    let held = await read();
    // An account somebody turned off stays off.
    if (!held || held.state === "ok" || held.state === "disabled") return;
    try {
      await client.setDisabled(name, true);
    } finally {
      // Never left off, whatever happened to the first call.
      await client.setDisabled(name, false).catch(() => client.setDisabled(name, false));
    }
    for (let attempt = 0; attempt < 4; attempt += 1) {
      if (attempt > 0) await sleep(pollMs);
      held = await read();
      if (held?.state === "ok") return;
    }
    throw Object.assign(new Error("The account was signed in, but the subscription proxy still reports it as broken, so nothing can use it yet. An administrator can restart the proxy."), { code: "still_broken" });
  }

  /** Asks the proxy about the sign-in every `pollMs` until it ends, the five minutes pass or the service stops. */
  async function watch(session) {
    const actor = { email: session.email, userId: session.uid };
    while (open(session) && !closed) {
      await sleep(pollMs);
      if (!open(session) || closed) return;
      if (now() >= session.expiresAt) {
        await session.client.cancelSignIn(session.state).catch(() => {});
        end(session, "error", { code: "expired", error: "The sign-in took too long and was closed. Start again." });
        audit.record({ actor, action: "account.signin.done", target: session.service, outcome: "failed", detail: { reason: "expired" } });
        return;
      }
      let answer;
      try {
        answer = await session.client.signInStatus(session.state);
      } catch (err) {
        log({ level: "warn", msg: "the sign-in status could not be read", error: String(err?.message ?? err).slice(0, 200) });
        continue;
      }
      if (answer.status === "wait") continue;
      if (answer.status === "error") {
        const proxyTimedOut = /timeout waiting for oauth callback/i.test(String(answer.error ?? ""));
        end(session, "error", { error: String(answer.error ?? "The sign-in failed.").slice(0, 300), ...(proxyTimedOut ? { code: "expired" } : {}) });
        audit.record({ actor, action: "account.signin.done", target: session.service, outcome: "failed", detail: { reason: "proxy" } });
        return;
      }
      try {
        const outcome = await assign(session);
        if (outcome.refused) {
          const tenant = await tenantNow();
          end(session, "error", { error: refusedMessage(tenant, "plan") });
          audit.record({ actor, action: "account.signin.done", target: session.service, outcome: "denied", detail: { reason: "not allowed here" } });
        } else if (outcome.pending) {
          const tenant = await tenantNow();
          end(session, "confirm", { pending: outcome.pending, accountId: outcome.pending.id, canShare: tenant !== null && isAdmin(tenant, actor) });
          audit.record({ actor, action: "account.signin.done", target: outcome.pending.id, outcome: "refused", detail: { service: session.service, reason: "held by someone else" } });
        } else {
          end(session, "ok", { accountId: outcome.accountId });
          audit.record({ actor, action: "account.signin.done", target: outcome.accountId, outcome: "ok", detail: { service: session.service } });
        }
      } catch (err) {
        end(session, "error", { error: err?.code === "still_broken" ? err.message : `The account was signed in but could not be made yours: ${String(err?.message ?? err).slice(0, 200)}. An administrator can remove it.` });
        audit.record({ actor, action: "account.signin.done", target: session.service, outcome: "failed", detail: { reason: "stamp" } });
      }
      return;
    }
  }

  const ownSession = (caller, state) => {
    purge();
    const session = typeof state === "string" ? sessions.get(state) : undefined;
    return session !== undefined && Boolean(caller?.userId) && session.uid === caller.userId ? session : null;
  };
  const notFound = () => fail("There is no such sign-in.", "not_found", 404);

  /** Starts the caller's sign-in to `service`: `{ state, url, expiresIn }`. */
  async function startSignIn(caller, body = {}) {
    const action = "account.signin.start";
    const tenant = await tenantOrThrow(caller, action);
    const service = body.service;
    if (!PROXY_SERVICES.includes(service)) throw fail(`Name the service to sign in to: ${PROXY_SERVICES.join(" or ")}.`, "invalid", 400);
    if (!caller?.userId) throw fail("This request does not say whose it is, so an account cannot be made yours.", "invalid", 400);
    // Signing in again to an account one already has is not connecting a new one: without the permission the sign-in may end on no other (`assign`).
    const againOnly = accountAccess(tenant, caller.email, "plan") === null;
    if (againOnly && !(await ownsAccountOf(tenant, caller, service))) {
      audit.record({ actor: caller, action, target: service, outcome: "denied", detail: { reason: "not allowed here" } });
      throw fail(refusedMessage(tenant, "plan"), "forbidden", 403);
    }
    if (!reachesService(tenant, caller.email, service, { admin: isAdmin(tenant, caller) }) && !(await holdsAccountOf(tenant, caller, service))) {
      audit.record({ actor: caller, action, target: service, outcome: "denied", detail: { reason: "no model on this service" } });
      throw fail(`Your role does not reach a ${SERVICE_NAME[service]} model.`, "forbidden", 403);
    }
    return startLock.run(async () => {
      purge();
      const prior = [...sessions.values()].find((session) => session.service === service && open(session));
      if (prior && prior.uid !== caller.userId) {
        audit.record({ actor: caller, action, target: service, outcome: "refused", detail: { reason: "someone else is signing in" } });
        throw fail(`Someone is signing in to ${SERVICE_NAME[service]} right now. Try again in a few minutes.`, "sign_in_busy", 409);
      }
      if (!identityKey()) throw fail("This installation has no identity key to name an account's owner with.", "not_configured", 409);
      const proxy = await needProxy(tenant, caller, action);
      // Starting again while one's own sign-in is still open replaces it (a closed tab is not a reason to wait five minutes).
      if (prior) {
        end(prior, "cancelled");
        await proxy.client.cancelSignIn(prior.state).catch(() => {});
      }
      const started = await proxy.client.startSignIn(service);
      const session = {
        state: started.state,
        uid: caller.userId,
        email: caller.email,
        service,
        againOnly,
        client: proxy.client,
        startedAt: now(),
        expiresAt: now() + ttlMs,
        snapshot: new Map(proxy.accounts.filter((account) => account.service === service).map((account) => [account.name, { signature: signatureOf(account), note: account.note }])),
        status: "wait",
      };
      sessions.set(session.state, session);
      watch(session).catch((err) => {
        log({ level: "error", msg: "the sign-in watcher failed", error: String(err?.message ?? err).slice(0, 200) });
        if (open(session)) end(session, "error", { error: "The sign-in could not be followed. Start again." });
      });
      audit.record({ actor: caller, action, target: service, outcome: "ok", detail: {} });
      return { state: started.state, url: started.url, expiresIn: Math.round(ttlMs / 1000) };
    });
  }

  /** Hands the address the person pasted back to the proxy. A wrong address is `{ status: "error", error }` and the sign-in stays open for another try. */
  async function completeSignIn(caller, body = {}) {
    const action = "account.signin.complete";
    await tenantOrThrow(caller, action);
    const session = ownSession(caller, body.state);
    if (session === null) throw notFound();
    if (!open(session)) return answerOf(session);
    const address = body.redirectUrl;
    let parsed = null;
    try {
      parsed = typeof address === "string" && address.length <= MAX_REDIRECT ? new URL(address) : null;
    } catch {
      parsed = null;
    }
    if (parsed === null) return { status: "error", error: "That is not the address the browser ended up on. Copy the whole address from the address bar." };
    const answer = await session.client.completeSignIn(session.state, address);
    audit.record({ actor: caller, action, target: session.service, outcome: answer.status === "error" ? "failed" : "ok", detail: {} });
    return answer.status === "error" ? { status: "error", error: String(answer.error ?? "The address was not accepted.").slice(0, 300) } : { status: "wait" };
  }

  /** `{ status, error?, accountId? }` of the caller's sign-in; another person's is not found. */
  async function signInStatus(caller, state) {
    await tenantOrThrow(caller, "account.signin.status");
    const session = ownSession(caller, state);
    if (session === null) throw notFound();
    return answerOf(session);
  }

  async function cancelSignIn(caller, state) {
    const action = "account.signin.cancel";
    await tenantOrThrow(caller, action);
    const session = ownSession(caller, state);
    if (session === null) throw notFound();
    if (open(session)) {
      end(session, "cancelled");
      await session.client.cancelSignIn(session.state).catch(() => {});
      audit.record({ actor: caller, action, target: session.service, outcome: "ok", detail: {} });
    }
    return { status: "cancelled" };
  }

  /**
   * Answers a sign-in that ended in `confirm`: the account it reached is held by someone else (it was put back as it was, so nobody lost it
   * while the person decided). `move` takes it over, `share` (an administrator only) adds the person to the people it is given to, `keep`
   * leaves it as it was. Nothing else is read from the request: the account is the one the sign-in named, found again in the proxy.
   */
  async function confirmSignIn(caller, body = {}) {
    const action = "account.signin.confirm";
    const tenant = await tenantOrThrow(caller, action);
    const session = ownSession(caller, body.state);
    if (session === null) throw notFound();
    if (session.status !== "confirm") return answerOf(session);
    const choice = body.choice;
    if (!["move", "share", "keep"].includes(choice)) throw fail("Say whether to move the account, share it or keep it as it was.", "invalid", 400);
    const { pending } = session;
    if (choice === "keep") {
      end(session, "cancelled");
      audit.record({ actor: caller, action, target: pending.id, outcome: "ok", detail: { choice } });
      return { status: "cancelled" };
    }
    if (choice === "share" && !isAdmin(tenant, caller)) {
      audit.record({ actor: caller, action, target: pending.id, outcome: "denied", detail: { choice } });
      throw fail("Only an administrator shares an account with its holders.", "forbidden", 403);
    }
    const key = identityKey();
    if (!key) throw fail("This installation has no identity key to name an account with.", "not_configured", 409);
    const proxy = await needProxy(tenant, caller, action);
    const account = proxy.accounts.find((entry) => entry.name === pending.id);
    if (!account || account.note !== pending.note) {
      end(session, "error", { error: "The account changed while you were deciding. Sign in again." });
      audit.record({ actor: caller, action, target: pending.id, outcome: "refused", detail: { choice, reason: "changed" } });
      return answerOf(session);
    }
    const held = poolOfNote(pending.note);
    const me = normalizeEmail(caller.email);
    const stamped = choice === "move" ? { uid: caller.userId, email: caller.email, grants: [{ who: me, models: [ALL_MODELS] }] } : { uid: held.owner.id, email: held.owner.email, name: held.name, grants: [...held.grants, { who: me, models: [ALL_MODELS] }] };
    await proxy.client.stamp(account.name, { prefix: accountPrefix(key, account.name), note: poolNote(stamped) });
    cache.delete(`${account.name}|${account.authIndex}`);
    end(session, "ok", { accountId: account.name });
    audit.record({ actor: caller, action, target: account.name, outcome: "ok", detail: { choice, from: held.owner.id } });
    return answerOf(session);
  }

  // ---- erasing a person ----------------------------------------------------------------------------------------------

  /** The addresses a grant names them by: those only they held, and the one they have now, whoever held it before them. */
  const grantedAs = ({ email, addresses }) => new Set([...addresses, email].filter(Boolean).map(normalizeEmail));

  /** Whether a note names the person: as its owner by account id, or as one it is given to by an address of theirs. */
  const notes = (note, person) => {
    const mine = grantedAs(person);
    return { owns: ownerOfNote(note)?.id === person.userId, granted: (poolOfNote(note)?.grants ?? []).some((grant) => mine.has(normalizeEmail(grant.who))) };
  };

  /** The notes of the accounts whose files are on the disk, for when the proxy that lists them is switched off. */
  function storedNotes(tenant) {
    const dir = proxyAuthDir(tenant);
    let names;
    try {
      names = readdirSync(dir);
    } catch (error) {
      if (error.code === "ENOENT") return [];
      throw error;
    }
    return names
      .filter((name) => name.endsWith(".json"))
      .flatMap((name) => {
        try {
          return [String(JSON.parse(readFileSync(join(dir, name), "utf8"))?.note ?? "")];
        } catch {
          return [];
        }
      });
  }

  /**
   * The plan accounts of a person being erased, and their preference. An account only they use is removed from the proxy (its token goes with it).
   * One other people, roles or services use stays theirs and passes to the installation's owner, without the person's grant. An account is theirs
   * by the account id in its note, never by the address alone. Throws when the proxy does not answer, so the caller tries again, and `off` when the
   * proxy is switched off with an account file of theirs on the disk.
   * @returns {Promise<{ removed: number, passedOn: number, ungranted: number }>}
   */
  async function erasePerson(person) {
    const { userId, addresses } = person;
    const done = { removed: 0, passedOn: 0, ungranted: 0 };
    // Their own API keys go first: nothing below them needs the proxy.
    done.removed += (await ownKeys?.erase(userId)) ?? 0;
    const preferences = readPreferences();
    if (Object.hasOwn(preferences, userId)) {
      delete preferences[userId];
      writePreferences(preferences);
    }
    const tenant = await tenantNow();
    if (tenant === null) throw new Error("the configuration does not load");
    const proxy = await proxyOf(tenant);
    if (proxy.state === "off") {
      if (storedNotes(tenant).some((note) => Object.values(notes(note, person)).some(Boolean))) throw new Error("off");
      return done;
    }
    if (proxy.state === "down") throw new Error("the subscription proxy does not answer");
    for (const account of proxy.accounts) {
      const { owns, granted } = notes(account.note, person);
      if (!owns && !granted) continue;
      const pool = poolOfNote(account.note);
      const theirs = grantedAs(person);
      const grants = (pool?.grants ?? []).filter((grant) => !theirs.has(normalizeEmail(grant.who)));
      if (owns && grants.length === 0) {
        await proxy.client.remove(account.name);
        cache.delete(`${account.name}|${account.authIndex}`);
        done.removed += 1;
        continue;
      }
      const key = identityKey();
      if (!key) throw new Error("this service has no identity key to write the account's note with");
      let owner = { uid: pool.owner.id, email: pool.owner.email };
      if (owns) {
        const heir = tenant.access?.ownerUserId;
        if (!heir || heir === userId) throw new Error("there is no owner account to pass a shared plan account to: set access.ownerUserId");
        owner = { uid: String(heir), email: ownerEmail(tenant) };
      }
      const name = addresses.includes(normalizeEmail(pool.name)) ? "" : pool.name;
      await proxy.client.stamp(account.name, { prefix: accountPrefix(key, account.name), note: poolNote({ ...owner, name, grants }) });
      cache.delete(`${account.name}|${account.authIndex}`);
      if (owns) done.passedOn += 1;
      else done.ungranted += 1;
    }
    if (done.removed > 0) sweepRefreshReceipts(proxyAuthDir(tenant));
    return done;
  }

  /** How many accounts still name the person, and their preference. */
  async function countPerson(person) {
    const tenant = await tenantNow();
    if (tenant === null) throw new Error("the configuration does not load");
    const proxy = await proxyOf(tenant);
    if (proxy.state === "down") throw new Error("the subscription proxy does not answer");
    const listed = proxy.state === "off" ? storedNotes(tenant) : proxy.accounts.map((account) => account.note);
    return listed.filter((note) => Object.values(notes(note, person)).some(Boolean)).length + (Object.hasOwn(readPreferences(), person.userId) ? 1 : 0) + ((await ownKeys?.count(person.userId)) ?? 0);
  }

  /**
   * What a person's export says of their own plans and keys (`export.mjs`): each by its name and how many people they lend it to, never a token. A plan is
   * theirs by the account id in its note.
   */
  async function exportPerson(person) {
    const tenant = await tenantNow();
    if (tenant === null) throw new Error("the configuration does not load");
    const proxy = await proxyOf(tenant);
    if (proxy.state === "down") throw new Error("the subscription proxy does not answer");
    const listed = proxy.state === "off" ? storedNotes(tenant) : proxy.accounts.map((account) => account.note);
    return {
      plans: listed.filter((note) => notes(note, person).owns).map((note) => ({ name: poolOfNote(note)?.name ?? null, lentTo: poolOfNote(note)?.grants.length ?? 0 })),
      keys: ownKeys ? ownKeys.view(tenant, person, { admin: false }).mine.map(({ label, kind, addedAt }) => ({ provider: label, kind, addedAt })) : [],
      preference: readPreferences()[person.userId] ?? null,
    };
  }

  // ---- removing ------------------------------------------------------------------------------------------------------

  /** Removes one account: the caller's own, or anyone's for an administrator. The name that reaches the proxy is the proxy's own, never the request's. */
  async function remove(caller, id) {
    const action = "account.remove";
    const tenant = await tenantOrThrow(caller, action);
    if (typeof id !== "string" || id === "" || id.length > MAX_ID) throw fail("That is not an account.", "invalid", 400);
    const proxy = await needProxy(tenant, caller, action);
    const account = proxy.accounts.find((entry) => entry.name === id);
    // Not yours is "not found": nobody learns that another person's account exists.
    if (!account || !(isAdmin(tenant, caller) || isMine(account, caller))) {
      audit.record({ actor: caller, action, target: id.slice(0, 80), outcome: "denied", detail: {} });
      throw fail("There is no such account.", "not_found", 404);
    }
    await proxy.client.remove(account.name);
    cache.delete(`${account.name}|${account.authIndex}`);
    try {
      sweepRefreshReceipts(proxyAuthDir(tenant));
    } catch (error) {
      // The account is removed; the next render sweeps again.
      log({ event: "accounts.receipts_not_swept", code: error.code ?? error.name });
    }
    audit.record({ actor: caller, action, target: account.name, outcome: "ok", detail: { service: account.service, owner: ownerOfNote(account.note)?.id ?? null } });
    return { removed: true, id: account.name };
  }

  // ---- giving and routing --------------------------------------------------------------------------------------------

  /**
   * The grants of a request, `[{ who, models }]`, checked against what an account of `service` can be given: a person's email, a role the tenant
   * declares (or `member`) or an internal service that holds accounts (which gets every model: it runs on the model it is set to, not on a pick),
   * and, for a subset, ids the providers of that plan list. Throws a sentence.
   */
  function grantsOf(tenant, service, value) {
    if (!Array.isArray(value) || value.length > MAX_PEOPLE) throw fail(`Name who uses the account as a list of at most ${MAX_PEOPLE} people or roles.`, "invalid", 400);
    const roles = rolesOfTenant(tenant);
    const known = new Set(subscriptionProviders(tenant).filter((provider) => provider.service === service).flatMap((provider) => (provider.models ?? []).map((model) => model.id)));
    const entries = [];
    for (const item of value) {
      const object = item !== null && typeof item === "object" && !Array.isArray(item);
      const who = normalizeWho(object ? item.who : item);
      if (who === null) throw fail("Every entry is a person's email address, \"role:<role name>\" or \"service:<id>\".", "invalid", 400);
      // The page sends back the holders an account already has, one an earlier release wrote included.
      if (RETIRED_HOLDERS.includes(who)) continue;
      const kind = whoKind(who);
      if (kind === "service" && serviceOfHolder(who) === null) throw fail(`That is not a service that can hold an account (${ACCOUNT_SERVICE_IDS.join(", ")}).`, "invalid", 400);
      if (kind === "role" && !roles.includes(roleNameOf(who))) throw fail(`There is no role called "${roleNameOf(who)}".`, "invalid", 400);
      const models = normalizeModels(object ? item.models : undefined);
      if (models.length === 0) throw fail(`Choose at least one model for ${who}, or take them off the list.`, "invalid", 400);
      if (kind === "service" && !models.includes(ALL_MODELS)) throw fail("A service uses an account for the model it is set to, so it is given every model.", "invalid", 400);
      const unknown = models.find((id) => id !== ALL_MODELS && !known.has(id));
      if (unknown !== undefined) throw fail(`The ${SERVICE_NAME[service]} plan does not list the model "${unknown}".`, "invalid", 400);
      entries.push({ who, models });
    }
    return normalizeGrants(entries);
  }

  /**
   * Sets who uses the account and with which models, and its name: `{ name?, grants }`. The previous holders who are not named lose it on the
   * very next turn, because the head asks `route` for every request. An administrator only. `name` left out keeps the account's name, `null` or
   * an empty text clears it. The account takes its own prefix (an earlier one carried its connector's) and a note that keeps who connected it.
   */
  async function give(caller, id, body = {}) {
    const action = "account.give";
    const tenant = await tenantOrThrow(caller, action);
    if (!isAdmin(tenant, caller)) {
      audit.record({ actor: caller, action, target: String(id).slice(0, 80), outcome: "denied", detail: {} });
      throw fail("Only an administrator decides who uses an account.", "forbidden", 403);
    }
    if (typeof id !== "string" || id === "" || id.length > MAX_ID) throw fail("That is not an account.", "invalid", 400);
    if (body.name !== undefined && body.name !== null && (typeof body.name !== "string" || body.name.trim().length > MAX_ACCOUNT_NAME)) throw fail(`The name is a text of at most ${MAX_ACCOUNT_NAME} characters.`, "invalid", 400);
    const key = identityKey();
    if (!key) throw fail("This installation has no identity key to name an account with.", "not_configured", 409);
    const proxy = await needProxy(tenant, caller, action);
    const account = proxy.accounts.find((entry) => entry.name === id);
    if (!account) {
      audit.record({ actor: caller, action, target: id.slice(0, 80), outcome: "denied", detail: {} });
      throw fail("There is no such account.", "not_found", 404);
    }
    const grants = grantsOf(tenant, account.service, body.grants);
    const pool = poolOfNote(account.note);
    const owner = pool?.owner ?? { id: caller.userId, email: caller.email };
    const name = body.name === undefined ? (pool?.name ?? null) : (body.name?.trim() || null);
    await proxy.client.stamp(account.name, { prefix: accountPrefix(key, account.name), note: poolNote({ uid: owner.id, email: owner.email, name, grants }) });
    cache.delete(`${account.name}|${account.authIndex}`);
    audit.record({ actor: caller, action, target: account.name, outcome: "ok", detail: { service: account.service, grants, name } });
    return { id: account.name, name, grants };
  }

  /** An account's windows without waiting for the provider: the cached answer, and a refresh begun when it is stale. */
  function peekWindows(client, account) {
    const hit = cache.get(`${account.name}|${account.authIndex}`);
    windowsOf(client, account).catch(() => {});
    return hit?.windows ?? [];
  }

  /** How full an account is for choosing between a person's accounts: 2 when a window is used up and has not reset, else the fullest window (0 when unknown). */
  function fullness(windows) {
    let worst = 0;
    for (const window of windows) {
      if (window.utilization >= 1 && (window.resetsAt === null || Date.parse(window.resetsAt) > now())) return 2;
      worst = Math.max(worst, window.utilization);
    }
    return worst;
  }

  /**
   * The accounts of `service` the caller may spend, usable ones only, the one with the most headroom first. Everything the head or a
   * reader needs is read from the proxy's own note on the account: nothing the request says picks an account.
   */
  async function usableFor(tenant, caller, service, action, { wait, model }) {
    if (!PROXY_SERVICES.includes(service)) throw fail(`Name the service: ${PROXY_SERVICES.join(" or ")}.`, "invalid", 400);
    if (!caller?.userId) throw fail("This request does not say whose it is.", "invalid", 400);
    const proxy = await needProxy(tenant, caller, action);
    const mine = proxy.accounts.filter((account) => account.service === service && account.state === "ok" && allowsModel(grantedTo(tenant, account, caller), model));
    const windows = await Promise.all(mine.map((account) => (wait ? windowsOf(proxy.client, account) : peekWindows(proxy.client, account))));
    return mine
      .map((account, index) => ({ account, windows: windows[index], score: fullness(windows[index]) }))
      .sort((a, b) => a.score - b.score || String(a.account.addedAt).localeCompare(String(b.account.addedAt)) || a.account.name.localeCompare(b.account.name));
  }

  /**
   * What the caller's turn on `service` may spend, in order, and whether the switch is on. With the switch on, every usable account, most
   * headroom first. With it off, exactly one: the chosen account (else the earliest-added usable one), even at its limit; none when the
   * chosen account is not usable or not the caller's.
   */
  async function chosen(tenant, caller, service, action, { wait, model, account, only }) {
    const usable = await usableFor(tenant, caller, service, action, { wait, model });
    const preference = preferenceOf(readPreferences(), caller.userId, service);
    // An account the person picked with the model (`<provider>/<model>#<account>`) goes first; with the switch off it is the only one. One that does not grant the model is not there to be picked.
    const picked = typeof account === "string" ? usable.find((entry) => entry.account.name === account) : undefined;
    // `only`: the caller spends the named account or nothing (a Vera Code project that says who pays), whatever the person's switch says.
    if (only) return { autoSwitch: false, pinned: true, usable: picked === undefined ? [] : [picked] };
    if (picked !== undefined) return preference.autoSwitch ? { autoSwitch: true, pinned: false, usable: [picked, ...usable.filter((entry) => entry !== picked)] } : { autoSwitch: false, pinned: true, usable: [picked] };
    if (preference.autoSwitch) return { autoSwitch: true, pinned: false, usable };
    if (preference.account !== null) return { autoSwitch: false, pinned: true, usable: usable.filter(({ account: held }) => held.name === preference.account) };
    const earliest = [...usable].sort((a, b) => String(a.account.addedAt).localeCompare(String(b.account.addedAt)) || a.account.name.localeCompare(b.account.name));
    return { autoSwitch: false, pinned: true, usable: earliest.slice(0, 1) };
  }

  /**
   * `chosen`'s accounts, without the ones background work may not spend now. When that leaves none of them, `waiting` is `{ resetsAt }`, the
   * first moment one is free again (null when no window names a time).
   */
  async function candidates(tenant, caller, service, action, { background, ...options }) {
    const picked = await chosen(tenant, caller, service, action, { ...options, wait: background || options.wait });
    if (!background) return picked;
    const holds = picked.usable.map((entry) => backgroundHold(entry.windows, now()));
    const usable = picked.usable.filter((_, index) => holds[index] === null);
    if (usable.length > 0 || picked.usable.length === 0) return { ...picked, usable };
    return { ...picked, usable, waiting: { resetsAt: holds.map((hold) => hold.resetsAt).filter(Boolean).sort()[0] ?? null } };
  }

  /**
   * `{ service, autoSwitch, accounts: [{ id, prefix }] }`: what the head asks before every request of the caller's turn on a service, in the order to try
   * them (a limit error on one makes it try the next). The caller is the signed identity of the session, never a field of the request; the
   * prefixes go to the head alone (the head's own read, not a route a browser reaches).
   */
  async function route(caller, service, { model, account, only, background } = {}) {
    const tenant = await tenantOrThrow(caller, "account.route");
    const key = identityKey();
    if (!key) throw fail("This installation has no identity key to name an account with.", "not_configured", 409);
    const { autoSwitch, usable, waiting } = await candidates(tenant, caller, service, "account.route", { wait: false, model, account, only, background });
    const answer = { service, autoSwitch, accounts: usable.map((entry) => ({ id: entry.account.name, prefix: prefixOf(key, entry.account) })) };
    if (waiting) return { ...answer, waiting };
    // Nothing usable: say whether the caller holds an account that is not working right now, so a refusal can name it instead of saying none is given.
    if (answer.accounts.length === 0) answer.unavailable = await unavailableFor(tenant, caller, service, model);
    return answer;
  }

  /**
   * `[{ id, label, state, resetsAt }]`: the accounts of `service` given to the caller for `model` that the proxy does not report as working (`expired`, `disabled`, `error`), with the
   * moment a used-up window of the account resets when one is cached (else null). No prefix: the list names accounts to a person, it routes nothing.
   */
  async function unavailableFor(tenant, caller, service, model) {
    const proxy = await needProxy(tenant, caller, "account.route");
    return proxy.accounts
      .filter((account) => account.service === service && account.state !== "ok" && allowsModel(grantedTo(tenant, account, caller), model))
      .map((account) => {
        const reset = (cache.get(`${account.name}|${account.authIndex}`)?.windows ?? [])
          .filter((window) => window.utilization >= 1 && window.resetsAt !== null && Date.parse(window.resetsAt) > now())
          .map((window) => window.resetsAt)
          .sort()[0];
        return { id: account.name, label: account.label ?? account.email ?? account.name, state: account.state, resetsAt: reset ?? null };
      });
  }

  /**
   * `{ service, autoSwitch, accountId, accountLabel, reason, windows }`: the account the caller's next turn on `service` tries first, and its windows.
   * `reason` is `only` (one usable account is given to the caller), `least-used` (several: the one with the most headroom), `pinned` (the
   * caller turned the switch off and this is the account they stay on), `none`.
   */
  async function next(caller, service, { model } = {}) {
    const tenant = await tenantOrThrow(caller, "account.next");
    const { autoSwitch, pinned, usable } = await candidates(tenant, caller, service, "account.next", { wait: true, model });
    if (usable.length === 0) return { service, autoSwitch, accountId: null, accountLabel: null, reason: "none", windows: [] };
    const first = usable[0];
    const reason = pinned ? "pinned" : usable.length === 1 ? "only" : "least-used";
    return { service, autoSwitch, accountId: first.account.name, accountLabel: first.account.label ?? first.account.email ?? first.account.name, reason, windows: first.windows };
  }

  /** `{ claude: { autoSwitch, account }, codex: { ... } }`: the caller's own preference for every service. Nobody reads another person's. */
  async function preferences(caller) {
    await tenantOrThrow(caller, "account.preferences.read");
    if (!caller?.userId) throw fail("This request does not say whose it is.", "invalid", 400);
    const all = readPreferences();
    return { preferences: Object.fromEntries(PROXY_SERVICES.map((service) => [service, preferenceOf(all, caller.userId, service)])) };
  }

  /**
   * Sets the caller's preference for one service: `{ service, autoSwitch?: boolean, account?: string|null }`. An account is one the caller
   * holds of that service (anything else is "not found", like a removal); `null` goes back to the earliest-added one. The person is the
   * signed identity, never a field.
   */
  async function setPreferences(caller, body = {}) {
    const action = "account.preferences.set";
    const tenant = await tenantOrThrow(caller, action);
    if (!caller?.userId) throw fail("This request does not say whose it is.", "invalid", 400);
    const service = body?.service;
    if (!PROXY_SERVICES.includes(service)) throw fail(`Name the service: ${PROXY_SERVICES.join(" or ")}.`, "invalid", 400);
    if (body.autoSwitch !== undefined && typeof body.autoSwitch !== "boolean") throw fail("The switch is on or off.", "invalid", 400);
    if (body.account !== undefined && body.account !== null && (typeof body.account !== "string" || body.account === "" || body.account.length > MAX_ID)) throw fail("That is not an account.", "invalid", 400);
    if (body.autoSwitch === undefined && body.account === undefined) throw fail("Say what to change: the switch or the account.", "invalid", 400);
    if (typeof body.account === "string") {
      const proxy = await needProxy(tenant, caller, action);
      const account = proxy.accounts.find((entry) => entry.name === body.account);
      if (!account || account.service !== service || !holds(tenant, account, caller)) {
        audit.record({ actor: caller, action, target: body.account.slice(0, 80), outcome: "denied", detail: { service } });
        throw fail("There is no such account.", "not_found", 404);
      }
    }
    return preferencesLock.run(() => {
      const all = readPreferences();
      const before = preferenceOf(all, caller.userId, service);
      const after = { autoSwitch: body.autoSwitch ?? before.autoSwitch, account: body.account === undefined ? before.account : body.account };
      const mine = Object.hasOwn(all, caller.userId) && all[caller.userId] !== null && typeof all[caller.userId] === "object" ? all[caller.userId] : {};
      writePreferences({ ...all, [caller.userId]: { ...mine, [service]: after } });
      audit.record({ actor: caller, action, target: service, outcome: "ok", detail: { autoSwitch: after.autoSwitch, account: after.account } });
      return { service, ...after };
    });
  }

  /** Stops every watcher; the open sign-ins are left to the proxy's own five minutes. */
  function close() {
    closed = true;
  }

  return { list, choices, model, turnModels, jobs, setJobModel, startSignIn, completeSignIn, confirmSignIn, signInStatus, cancelSignIn, remove, erasePerson, countPerson, exportPerson, give, route, next, preferences, setPreferences, close, keys: ownKeys };
}
