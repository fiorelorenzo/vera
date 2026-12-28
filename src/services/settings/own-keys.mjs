// A person's own API key of a model provider of the installation (docs/develop/servers/settings.md, "A person's own API keys"): Anthropic, OpenAI, Google or an
// OpenAI-compatible service, at the address the tenant file gives that provider and nowhere else. It takes the `accounts.key` permission, and only the person
// spends it: on that provider it stands in for the installation's key in their chats and in the jobs on their data.
//
// A person account (`outside: true`, in a team and not in the installation) brings a key for the product's own vendors instead (`own-vendors.mjs`):
// Anthropic, OpenAI and Google at their own addresses, never a provider of the tenant file, and no permission of the file's is asked or could be.
//
// Where it is kept. `<credential root>/own-keys/`: one sealed file per person and provider (the vault, bound to `<tenant>/own-keys/<user id>.<provider id>`) and
// `own-keys.json`, which names who has one (user id and address), for which provider, when, and the address and kind it was tried against. No key is ever in the
// index, an audit entry, a log or an answer to a browser.
//
// What turns it off, at the next request: removing it, erasing the person, taking the permission away, and the provider's kind or address changing since it was
// added (a key tried against one address is never sent to another). A key that is off is still the person's choice not to spend anybody else's: their turns on
// that provider are refused with the reason until they remove it.
import { readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { accountAccess, canUseVoice, normalizeEmail } from "../../tenant/capabilities.mjs";
import { createProviderClient, keyRefusalOf, ProviderCallError } from "../../providers/provider-client.mjs";
import { allowsModel, keyModelsFor } from "../../providers/model-access.mjs";
import { OWN_KEY_KINDS, splitModelRef } from "../../providers/model-providers.mjs";
import { OWN_VENDORS, VENDOR_PREFIX } from "../../providers/own-vendors.mjs";
import { credentialAad, readCredential, writeFileAtomic, writeVaultCredential } from "../../secrets/vault.mjs";
import { ChangeError } from "./changes.mjs";
import { TEST_TOKENS } from "./model-test.mjs";
import { refusedMessage } from "./own-accounts.mjs";

/** The folder of the credential root they are kept in, and its index. */
export const OWN_KEYS_DIR = "own-keys";
export const OWN_KEYS_INDEX = "own-keys.json";
const TRY_TIMEOUT_MS = 15_000;
const MAX_KEY = 4096;
/** How many keys one person may have tried in a minute: each try is a real call to the provider. */
const TRIES_A_MINUTE = 5;
const USER_ID = /^[A-Za-z0-9_-]{1,64}$/;
// eslint-disable-next-line no-control-regex
const UNUSABLE_KEY = /[\s\u0000-\u001f\u007f]/;

/** The sealed file of one person's key for one provider, relative to the credential root. */
export const ownKeyFile = (userId, providerId) => `${OWN_KEYS_DIR}/${userId}.${providerId}.secret`;
export const ownKeyAad = (tenantId, userId, providerId) => credentialAad(tenantId, `${OWN_KEYS_DIR}/${userId}.${providerId}`);

/** `{ [userId]: { email, keys: { [providerId]: { addedAt, kind, address } } } }`, as stored under `root`; no file is nobody's key. */
export function readOwnKeyIndex(root) {
  let text;
  try {
    text = readFileSync(join(root, OWN_KEYS_DIR, OWN_KEYS_INDEX), "utf8");
  } catch (error) {
    if (error.code === "ENOENT") return {};
    throw error;
  }
  const data = JSON.parse(text);
  return data !== null && typeof data === "object" && !Array.isArray(data) ? data : {};
}

const fail = (message, code, status) => new ChangeError(message, { code, status });

/** What a refused try says, by code: never a word the provider wrote. */
const REFUSED = {
  auth: "The provider refused this key. Check that you copied the whole of it and that it is still active.",
  no_credit: "The provider says this key has no credit or quota left. Add credit with the provider, then try again.",
  rate_limited: "The provider says there are too many requests on this key right now. Try again in a moment.",
  not_found: "The provider does not offer the model this key was tried with. Ask an administrator to check the provider's models.",
  server: "The provider had an error of its own. Try again in a moment.",
  refused: "The provider refused the request made with this key.",
  unreachable: "The provider did not answer. Try again in a moment.",
};

/** The code of a failed try (`ProviderCallError`). */
function codeOf(error) {
  // `0` is no answer at all.
  const status = error instanceof ProviderCallError ? error.status : 0;
  if (!status) return "unreachable";
  const refusal = keyRefusalOf(error);
  if (refusal !== null) return refusal;
  if (status === 429) return "rate_limited";
  if (status === 404) return "not_found";
  return status >= 500 ? "server" : "refused";
}

/** One small real call with `key` to the provider's own address: null when it answered, else the code of the refusal. */
export function createKeyTry({ fetchImpl } = {}) {
  return async function tryKey({ provider, model, key }) {
    const client = createProviderClient({
      provider: { id: provider.id, kind: provider.kind, baseURL: provider.baseURL, credential: "key" },
      readCredential: () => key,
      // The address is the installation's own: a redirect away from it is not followed with somebody's key.
      fetchImpl: (url, init) => (fetchImpl ?? globalThis.fetch)(url, { ...init, redirect: "error" }),
    });
    try {
      await client.call({ model: provider.kind === "google" ? model.replace(/^models\//, "") : model, messages: [{ role: "user", content: "ping" }], maxTokens: TEST_TOKENS[provider.kind], timeoutMs: TRY_TIMEOUT_MS });
      return null;
    } catch (error) {
      return codeOf(error);
    }
  };
}

/**
 * @param {{ audit: { record: Function }, tenantNow: () => Promise<object|null>, credentialRoot: (tenant: object) => string, env?: NodeJS.ProcessEnv,
 *   tryKey?: ReturnType<typeof createKeyTry>, now?: () => number }} options
 */
export function createOwnKeys({ audit, tenantNow, credentialRoot, env = process.env, tryKey = createKeyTry(), now = () => Date.now() }) {
  // Every change of the index reads it, edits it and writes it with no `await` in between, so two never overwrite one another.
  async function tenantOrThrow() {
    const tenant = await tenantNow();
    if (tenant === null) throw fail("the current configuration does not load, so nobody can be checked against it; the operator can undo the last change with `veractl config undo`", "broken", 409);
    return tenant;
  }

  /** The providers somebody may have a key of: the product's vendors for a person account, else the installation's. */
  const providersOf = (tenant, outside = false) => (outside ? OWN_VENDORS : (tenant.models?.providers ?? []).filter((provider) => OWN_KEY_KINDS.includes(provider.kind) && (provider.models?.length ?? 0) > 0));
  /** The address a key is filed under: a person account has `address` and no `email`, which nothing of the installation matches. */
  const addressNamed = (caller) => normalizeEmail(caller?.outside === true ? caller.address : caller?.email);
  const addressOf = (provider) => provider.baseURL ?? "";
  /** When each person's last tries were, to stop a form that tries keys one after another. */
  const tried = new Map();
  function countTry(userId) {
    const since = now() - 60_000;
    const recent = (tried.get(userId) ?? []).filter((at) => at > since);
    if (recent.length >= TRIES_A_MINUTE) throw fail("Too many keys tried in a minute. Wait a moment, then try again.", "own_key_rate_limited", 429);
    tried.set(userId, [...recent, now()]);
  }
  const permitted = (tenant, email, outside = false) => outside || accountAccess(tenant, email, "key") !== null;

  /** The providers `email` may bring a key for: those whose models they reach, on the picker or as a voice's own. */
  function offered(tenant, email, outside = false) {
    if (outside) return providersOf(tenant, true);
    if (!permitted(tenant, email)) return [];
    const reached = (provider) =>
      keyModelsFor(tenant, email, provider) !== null || (tenant.voices ?? []).some((voice) => splitModelRef(voice.model)?.providerId === provider.id && canUseVoice(tenant, email, voice.id));
    return providersOf(tenant).filter(reached);
  }

  /** Why a stored key may not be spent now: `permission`, `changed` (the provider is gone, another, or elsewhere, than when it was tried), or null. */
  function offReason(tenant, email, provider, entry, outside = false) {
    if (!permitted(tenant, email, outside)) return "permission";
    return provider !== undefined && entry.kind === provider.kind && entry.address === addressOf(provider) ? null : "changed";
  }

  /** The stored entry of `userId`, or of the address when there is no account id to go by. */
  function entryOf(index, { userId, email }) {
    if (userId !== undefined && userId !== null) return Object.hasOwn(index, userId) ? index[userId] : undefined;
    const address = normalizeEmail(email);
    return Object.values(index).find((entry) => entry.email === address);
  }

  const write = (tenant, index) => writeFileAtomic(join(credentialRoot(tenant), OWN_KEYS_DIR, OWN_KEYS_INDEX), `${JSON.stringify(index, null, 2)}\n`);

  /** The index as it is, with the caller's address brought up to date: an account keeps its keys through a change of address, and nothing keeps the old one. */
  function indexFor(tenant, caller) {
    const { userId } = caller;
    const index = readOwnKeyIndex(credentialRoot(tenant));
    const address = addressNamed(caller);
    if (userId && address && Object.hasOwn(index, userId) && index[userId].email !== address) {
      index[userId].email = address;
      write(tenant, index);
    }
    return index;
  }

  /** The ids of the providers whose key of this person's is on: on them, the person's own key is what a call spends, and every model is theirs. */
  function active(tenant, { userId, email }) {
    const entry = entryOf(readOwnKeyIndex(credentialRoot(tenant)), { userId, email });
    if (entry === undefined) return new Set();
    return new Set(providersOf(tenant).filter((provider) => Object.hasOwn(entry.keys, provider.id) && offReason(tenant, email, provider, entry.keys[provider.id]) === null).map((provider) => provider.id));
  }

  /**
   * What the caller's Accounts area shows: `offered` (the providers they may bring a key for), `mine` (the keys they have, `state: "ok" | "off"` with the
   * `reason`), and for an administrator `holders`, the addresses of everybody else who has one: that they have it, and nothing more.
   */
  function view(tenant, caller, { admin }) {
    const index = indexFor(tenant, caller);
    const email = addressNamed(caller);
    const outside = caller.outside === true;
    const entry = entryOf(index, { userId: caller.userId, email });
    // Every key they have, one of a provider the installation no longer lists included: it is theirs to see and remove.
    const mine = Object.entries(entry?.keys ?? {}).map(([providerId, key]) => {
      const provider = providersOf(tenant, outside).find((each) => each.id === providerId);
      const reason = offReason(tenant, email, provider, key, outside);
      return { provider: providerId, label: provider?.label ?? providerId, kind: provider?.kind ?? key.kind, state: reason === null ? "ok" : "off", ...(reason === null ? {} : { reason }), addedAt: key.addedAt };
    });
    const holders = admin ? { holders: Object.entries(index).filter(([userId]) => userId !== caller.userId).map(([, other]) => other.email).sort() } : {};
    return { offered: offered(tenant, email, outside).map((provider) => ({ provider: provider.id, label: provider.label, kind: provider.kind })), mine, ...holders };
  }

  /** `{ provider, key }`: tries the key with one small call and keeps it sealed, or refuses with the reason. It replaces the one the caller had for that provider. */
  async function add(caller, body = {}) {
    const action = "account.key.add";
    const tenant = await tenantOrThrow();
    const email = addressNamed(caller);
    const outside = caller?.outside === true;
    // The audit's actor is named by an address whoever they are.
    const actor = outside ? { userId: caller.userId, email } : caller;
    if (!USER_ID.test(caller?.userId ?? "") || email === "") throw fail("This request does not say whose it is, so a key cannot be made yours.", "invalid", 400);
    // The audit trail is the administrators' to read: it says that the person has a key, not of which provider.
    if (!permitted(tenant, email, outside)) {
      audit.record({ actor, action, outcome: "denied", detail: { reason: "not allowed here" } });
      throw fail(refusedMessage(tenant, "key"), "forbidden", 403);
    }
    const provider = offered(tenant, email, outside).find((entry) => entry.id === body.provider);
    if (!provider) {
      audit.record({ actor, action, outcome: "denied", detail: { reason: "no model on this provider" } });
      throw fail("Your role reaches no model of that provider.", "forbidden", 403);
    }
    const key = typeof body.key === "string" ? body.key.trim() : "";
    if (key === "" || key.length > MAX_KEY || UNUSABLE_KEY.test(key)) throw fail("Paste the key on its own: it has no spaces or line breaks.", "invalid", 400);
    // A vendor's last listed model is its smallest; a provider of the installation is tried with one they reach.
    const granted = outside ? null : keyModelsFor(tenant, email, provider);
    const model = outside ? provider.models.at(-1) : (provider.models.find((entry) => allowsModel(granted, entry.id)) ?? provider.models[0]);
    countTry(caller.userId);
    const refused = await tryKey({ provider, model: model.id, key });
    if (refused !== null) {
      audit.record({ actor, action, outcome: "failed", detail: { code: refused } });
      throw fail(REFUSED[refused], `own_key_${refused}`, 422);
    }
    // The permission may have gone while the provider was answering.
    const current = await tenantOrThrow();
    if (!permitted(current, email, outside)) throw fail(refusedMessage(current, "key"), "forbidden", 403);
    const root = credentialRoot(current);
    writeVaultCredential(join(root, ownKeyFile(caller.userId, provider.id)), key, { aad: ownKeyAad(current.id, caller.userId, provider.id), env, also: { email } });
    const index = readOwnKeyIndex(root);
    const added = { addedAt: new Date(now()).toISOString(), kind: provider.kind, address: addressOf(provider) };
    index[caller.userId] = { email, keys: { ...index[caller.userId]?.keys, [provider.id]: added } };
    write(current, index);
    audit.record({ actor, action, outcome: "ok", detail: {} });
    return { provider: provider.id };
  }

  /** Takes a person's key of `providerId` away from the files and the index; false when they had none. */
  function drop(tenant, index, userId, providerId) {
    const entry = Object.hasOwn(index, userId) ? index[userId] : undefined;
    if (entry === undefined || !Object.hasOwn(entry.keys, providerId)) return false;
    rmSync(join(credentialRoot(tenant), ownKeyFile(userId, providerId)), { force: true });
    delete entry.keys[providerId];
    if (Object.keys(entry.keys).length === 0) delete index[userId];
    return true;
  }

  /** Removes the caller's own key: no permission is asked, and nobody removes another person's. */
  async function remove(caller, providerId) {
    const action = "account.key.remove";
    const tenant = await tenantOrThrow();
    const index = readOwnKeyIndex(credentialRoot(tenant));
    if (!USER_ID.test(caller?.userId ?? "") || !drop(tenant, index, caller.userId, String(providerId))) throw fail("There is no such key.", "not_found", 404);
    write(tenant, index);
    audit.record({ actor: caller.outside === true ? { userId: caller.userId, email: addressNamed(caller) } : caller, action, outcome: "ok", detail: {} });
    return { removed: true, provider: providerId };
  }

  /**
   * What a call of the caller's on `providerId` spends, asked by the head and the host services at the moment of the call: `{ provider, own: false }` (the
   * installation's key, as before), `{ provider, own: true, key }`, or `{ provider, own: true, off: true, reason }` (they have one that may not be spent:
   * nothing else is spent either).
   */
  async function read(caller, providerId) {
    const tenant = await tenantOrThrow();
    const email = addressNamed(caller);
    const outside = caller?.outside === true;
    const none = { provider: providerId, own: false };
    if (!USER_ID.test(caller?.userId ?? "")) return none;
    const root = credentialRoot(tenant);
    const entry = entryOf(indexFor(tenant, caller), { userId: caller.userId, email });
    if (entry === undefined) return none;
    const provider = providersOf(tenant, outside).find((each) => each.id === providerId);
    if (!Object.hasOwn(entry.keys, providerId)) {
      // A key kept under an id the installation no longer lists, of the same kind at the same address: the provider was renamed, and the
      // key is theirs still, so nothing else pays in its place until they remove it.
      const renamed = provider !== undefined && Object.entries(entry.keys).some(([id, kept]) => !id.startsWith(VENDOR_PREFIX) && kept.kind === provider.kind && kept.address === addressOf(provider) && !providersOf(tenant).some((each) => each.id === id));
      return renamed ? { provider: providerId, own: true, off: true, reason: "changed" } : none;
    }
    const reason = offReason(tenant, email, provider, entry.keys[providerId], outside);
    if (reason !== null) return { provider: providerId, own: true, off: true, reason };
    let key = "";
    try {
      key = readCredential(join(root, ownKeyFile(caller.userId, provider.id)), { aad: ownKeyAad(tenant.id, caller.userId, provider.id), env });
    } catch {
      // A file that does not open is a key that cannot be spent, said as such below.
    }
    return key === "" ? { provider: provider.id, own: true, off: true, reason: "unreadable" } : { provider: provider.id, own: true, key };
  }

  /** Erases every key of the account `userId`; how many there were. */
  async function erase(userId) {
    const tenant = await tenantOrThrow();
    const index = readOwnKeyIndex(credentialRoot(tenant));
    const held = Object.keys(index[userId]?.keys ?? {});
    for (const providerId of held) drop(tenant, index, userId, providerId);
    if (held.length > 0) write(tenant, index);
    return held.length;
  }

  /** How many keys the account `userId` still has. */
  async function count(userId) {
    const tenant = await tenantOrThrow();
    return Object.keys(readOwnKeyIndex(credentialRoot(tenant))[userId]?.keys ?? {}).length;
  }

  /** Who keeps a key, of which providers: ids alone, for the head's own notes (`ownKey.ts`). No key, address or date. */
  async function holders() {
    const tenant = await tenantOrThrow();
    return Object.entries(readOwnKeyIndex(credentialRoot(tenant))).map(([userId, entry]) => ({ userId, providers: Object.keys(entry.keys) }));
  }

  /** What a person account's own Accounts area shows: their keys and the vendors they may bring one for. */
  async function own(caller) {
    return view(await tenantOrThrow(), caller, { admin: false });
  }

  return { active, view, own, add, remove, read, erase, count, holders };
}
