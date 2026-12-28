// A connector a person added for themselves. It is a server of the tenant file whose `owner` is that person's email, and
// `src/tenant/scope.mjs` (`canReachServer`) already says what that means at run time: only that person's chats reach it, whatever
// role anyone else holds. This file is the Settings service's half of the same rule: who may MAKE, CHANGE and REMOVE one, and what each
// other person (an administrator included) is shown of it.
//
//   - Its owner changes it from the Connections page (`connections.mjs`), and from nowhere else in a way that matters: the service stamps the
//     `owner`, mounts the connector on the voices the owner may use, and judges the change by what it did to the file (`personalVerdict`), not
//     by the paths the request names.
//   - Nobody else changes it, removes it, tests it, signs in to it or replaces its key: `foreignProblems` refuses every change that touches
//     another person's personal connector, and `foreignRefs` names the credentials such a change may not set or remove. An administrator
//     is "nobody else" here. (There is no path that removes a deleted person's connectors: the operator does it in the tenant file.)
//   - An administrator is shown a personal connector by its name and its owner, no more (`withoutPersonal`).
//
// A key in `secrets:` is personal the same way (`class: personal`, the default, and its `owner`): another person's is not shown to an administrator at
// all (`withoutPersonal` drops it), and nobody but its owner makes, changes or removes one (`foreignProblems`).
//
// Pure: no I/O.
import { isDeepStrictEqual } from "node:util";
import { normalizeEmail } from "../../tenant/capabilities.mjs";
import { isClientVoiceOf } from "../../tenant/memory-bank.mjs";
import { classOf } from "../../secrets/secret-schema.mjs";
import { accountKindOf, ownConnectorNeeds } from "./own-accounts.mjs";
import { isInstallServer, isMessagingServer, refsOfServer } from "./servers.mjs";

const array = (value) => (Array.isArray(value) ? value : []);
const isObject = (value) => value !== null && typeof value === "object" && !Array.isArray(value);

/** The email of the person a server belongs to, lowercase, or "" when it is shared. */
export const ownerOf = (server) => normalizeEmail(server?.owner);

/**
 * A connector a person added for themselves: a server with an owner that the installation does not run. (A browser mount has an owner
 * too, and is the operator's: `isInstallServer`.)
 */
export const isPersonal = (server) => isObject(server) && ownerOf(server) !== "" && !isInstallServer(server);

/** Whether `server` is a personal connector of `email`. */
export const isMine = (server, email) => isPersonal(server) && ownerOf(server) === normalizeEmail(email);

/** The credential names the personal connectors of `email` (or, with `others`, of everybody else) name. */
export function refsOfPersonal(config, email, { others = false } = {}) {
  const wanted = normalizeEmail(email);
  const refs = new Set();
  for (const server of array(config?.servers)) {
    if (!isPersonal(server) || (ownerOf(server) === wanted) === others) continue;
    for (const ref of refsOfServer(server)) refs.add(ref);
  }
  return refs;
}

/**
 * A voice that works for a client (`voices[].client`). A new personal connector is not put on one unless its owner picks it, so a person's own
 * tools sit beside a client's only by their choice. The second argument (the tenant's servers) is not read any more: what makes a voice a client's is its own field,
 * not which memory server it mounts; the callers' signature is unchanged.
 */
export function isClientVoice(voice, _servers) {
  return isClientVoiceOf(voice);
}

/**
 * What `config` looks like with the servers named in `names`, what they mount on voices (the mount, the eager tools `<tool>_mcp_<server>`, the deny and
 * keep lists) and the credentials named in `refs` taken out: the part of the file a person's own connectors are not allowed to move.
 */
function stripped(config, names, refs) {
  const copy = structuredClone(config ?? {});
  copy.servers = array(copy.servers).filter((server) => !names.has(server?.name));
  copy.voices = array(copy.voices).map((voice) => {
    if (!isObject(voice)) return voice;
    const next = { ...voice };
    const ofThem = (key) => names.has(key) || [...names].some((name) => typeof key === "string" && key.endsWith(`_mcp_${name}`));
    for (const field of ["servers", "eager"]) if (Array.isArray(next[field])) next[field] = next[field].filter((key) => !ofThem(key));
    for (const field of ["deny", "keep"]) if (isObject(next[field])) next[field] = Object.fromEntries(Object.entries(next[field]).filter(([name]) => !names.has(name)));
    return next;
  });
  if (isObject(copy.credentials)) copy.credentials = Object.fromEntries(Object.entries(copy.credentials).filter(([ref]) => !refs.has(ref)));
  return copy;
}

/**
 * What a change by `email` does, judged as a change of THEIR OWN connectors: the servers it adds (every one is theirs), changes or removes
 * must be theirs, and the rest of the file (every other server, every voice but for the mounts of those servers, every role, every
 * credential no one of them names) must be exactly as it was. Returns the problems found, the capabilities the change needs for each
 * connector it adds or changes (`ownConnectorNeeds`: none for an account that is everybody's; a removal needs none), and `ownKeys`:
 * whether the keys it sets are all of accounts that are everybody's, which take no `credentials.write`.
 * A WhatsApp or Telegram account is added by linking it (`linked-accounts.mjs`), which names the session: never by this change.
 * @param {object} before parsed configuration before
 * @param {object} after parsed configuration after
 * @param {string} email
 * @param {{ match: (server: object) => unknown }} catalog
 * @param {Set<string>} [replaced] the credential names whose value the change sets
 * @returns {{ problems: Array<{ path?: string, message: string }>, capabilities: Set<string>, ownKeys: boolean }}
 */
export function personalVerdict(before, after, email, catalog, replaced = new Set()) {
  const wanted = normalizeEmail(email);
  const problems = [];
  const capabilities = new Set();
  const was = new Map(array(before?.servers).map((server) => [server?.name, server]));
  const now = new Map(array(after?.servers).map((server) => [server?.name, server]));
  const mine = new Set();
  for (const [name, server] of was) if (isMine(server, wanted)) mine.add(name);
  for (const name of now.keys()) if (!was.has(name)) mine.add(name);
  const refs = new Set();
  for (const name of mine) for (const server of [was.get(name), now.get(name)]) if (server) for (const ref of refsOfServer(server)) refs.add(ref);
  // The names of keys that were theirs before this change.
  const held = refsOfPersonal(before, wanted);
  let ownKeys = true;
  for (const name of mine) {
    const server = now.get(name);
    if (server === undefined) continue;
    if (ownerOf(server) !== wanted) problems.push({ path: "servers", message: `"${name}" is made for you alone: its owner is you, and nobody else's` });
    const prior = was.get(name);
    const changed = !isDeepStrictEqual(prior, server);
    if (!changed && !refsOfServer(server).some((ref) => replaced.has(ref))) continue;
    const needs = ownConnectorNeeds(before, wanted, accountKindOf(server, catalog));
    // A refused one is refused below, in its own words, not for a key it would have needed.
    if (needs.open !== true && needs.refused === undefined) ownKeys = false;
    if (!changed) continue;
    if (needs.refused) problems.push({ path: "servers", message: needs.refused });
    else if (needs.capability) capabilities.add(needs.capability);
    if (isMessagingServer(server) && (prior === undefined || !isDeepStrictEqual([prior.hosted, prior.auth], [server.hosted, server.auth]))) {
      problems.push({ path: "servers", message: `"${name}": a WhatsApp or Telegram account is added by linking it, from the Connections page` });
    }
    // A key that is already in the file and was not theirs is somebody else's account.
    for (const ref of refsOfServer(server)) {
      if (!held.has(ref) && Object.hasOwn(before?.credentials ?? {}, ref)) problems.push({ path: "servers", message: `"${name}": the credential ${ref} is not yours: a connector of yours has a key of its own` });
    }
  }
  if (problems.length === 0 && !isDeepStrictEqual(stripped(before, mine, refs), stripped(after, mine, refs))) {
    problems.push({ message: "this page changes your own connectors and nothing else" });
  }
  return { problems, capabilities, ownKeys };
}

/**
 * What a change by `email` (not made as the owner of a personal connector, so any change from Settings) does to the personal connectors of
 * other people: nothing may. A server with an owner that the change adds or changes must be the caller's own.
 * @returns {Array<{ path?: string, message: string }>}
 */
export function foreignProblems(before, after, email) {
  const wanted = normalizeEmail(email);
  const problems = [];
  // A voice with an owner is that person's alone. A change leaves another person's voice exactly as it was, and may not make a voice someone else's.
  const voicesWas = new Map(array(before?.voices).map((voice) => [voice?.id, voice]));
  const voicesNow = new Map(array(after?.voices).map((voice) => [voice?.id, voice]));
  for (const [id, voice] of voicesWas) {
    const owner = voiceOwnerOf(voice);
    if (owner === "" || owner === wanted) continue;
    if (!isDeepStrictEqual(voicesNow.get(id), voice)) problems.push({ path: "voices", message: `"${id}" is another person's own agent: only its owner changes or removes it` });
  }
  for (const [id, voice] of voicesNow) {
    const owner = voiceOwnerOf(voice);
    const had = voiceOwnerOf(voicesWas.get(id));
    // A voice that was another person's is dealt with above.
    if (owner === "" || owner === wanted || isDeepStrictEqual(voicesWas.get(id), voice) || (had !== "" && had !== wanted)) continue;
    problems.push({ path: "voices", message: `"${id}" would belong to someone else: an agent is made for its owner by that person` });
  }
  const was = new Map(array(before?.servers).map((server) => [server?.name, server]));
  const now = new Map(array(after?.servers).map((server) => [server?.name, server]));
  for (const [name, server] of was) {
    if (!isPersonal(server) || ownerOf(server) === wanted) continue;
    if (!isDeepStrictEqual(now.get(name), server)) problems.push({ path: "servers", message: `"${name}" is another person's own connector: only its owner changes or removes it` });
  }
  for (const [name, server] of now) {
    const owner = ownerOf(server);
    if (owner === "" || owner === wanted || isInstallServer(server) || isDeepStrictEqual(was.get(name), server)) continue;
    problems.push({ path: "servers", message: `"${name}" would belong to someone else: a connector is made for its owner on the Connections page, by that person` });
  }
  // The same for a personal key. Another person's is left exactly as it was (it is not even named in the refusal), and a key is made for its owner by that person.
  for (const [name, secret] of foreignSecrets(before, wanted)) {
    if (!isDeepStrictEqual(after?.secrets?.[name], secret)) problems.push({ path: "secrets", message: "that is another person's own key: only its owner changes or removes it" });
  }
  for (const [name, secret] of foreignSecrets(after, wanted)) {
    const had = secretOwnerOf(before?.secrets?.[name]);
    // An entry that was already another person's is dealt with above.
    if (isDeepStrictEqual(before?.secrets?.[name], secret) || (had !== "" && had !== wanted)) continue;
    problems.push({ path: `secrets.${name}`, message: `"${name}" would belong to someone else: a key is made for its owner, by that person` });
  }
  return problems;
}

/** The email of the person a key of `secrets:` belongs to, lowercase, or "" when it is shared (or names no one). */
export const secretOwnerOf = (secret) => (isObject(secret) && classOf(secret) === "personal" ? normalizeEmail(secret.owner) : "");

/** The entries of `config.secrets` that belong to somebody other than `email`: `[name, entry]`. */
const foreignSecrets = (config, email) => Object.entries(isObject(config?.secrets) ? config.secrets : {}).filter(([, secret]) => secretOwnerOf(secret) !== "" && secretOwnerOf(secret) !== normalizeEmail(email));

/** The email of the person a voice belongs to (`voices[].owner`), lowercase, or "" when it is shared. */
export const voiceOwnerOf = (voice) => normalizeEmail(voice?.owner);

/** Whether a change from `before` to `after` made or changed a voice that has an owner, or a personal key: its history entry is read by its author alone. */
export function touchesOwned(before, after) {
  const was = new Map(array(before?.voices).map((voice) => [voice?.id, voice]));
  const now = new Map(array(after?.voices).map((voice) => [voice?.id, voice]));
  const changed = (id) => !isDeepStrictEqual(was.get(id), now.get(id));
  const voices = [...new Set([...was.keys(), ...now.keys()])].some((id) => (voiceOwnerOf(was.get(id)) !== "" || voiceOwnerOf(now.get(id)) !== "") && changed(id));
  // So is the history entry of a change to a personal key.
  const secrets = [...new Set([...Object.keys(before?.secrets ?? {}), ...Object.keys(after?.secrets ?? {})])].some((name) => (secretOwnerOf(before?.secrets?.[name]) !== "" || secretOwnerOf(after?.secrets?.[name]) !== "") && !isDeepStrictEqual(before?.secrets?.[name], after?.secrets?.[name]));
  return voices || secrets;
}

/** Whether the file `rel` (a voice's prompt or logo) is one of a voice that belongs to somebody other than `email`. */
export const isForeignVoiceFile = (config, rel, email) =>
  array(config?.voices).some((voice) => voiceOwnerOf(voice) !== "" && voiceOwnerOf(voice) !== normalizeEmail(email) && (voice.prompt === rel || voice.avatar?.logo === rel));

/**
 * The configuration an administrator reads: every personal connector replaced, at its place, by `{ name, owner, personal: true }` (so
 * what an edit addresses by index stays where it was), and the list of them by name and owner. A voice that belongs to another
 * person than `email` is replaced the same way by `{ id, foreign: true }`, with nothing of it, not even its owner.
 */
export function withoutPersonal(config, email = "") {
  const personal = [];
  const servers = array(config?.servers).map((server) => {
    if (!isPersonal(server)) return server;
    personal.push({ name: server.name, owner: ownerOf(server) });
    return { name: server.name, owner: ownerOf(server), personal: true };
  });
  let out = config?.servers === undefined ? config : { ...config, servers };
  if (Array.isArray(out?.voices)) {
    const wanted = normalizeEmail(email);
    out = { ...out, voices: out.voices.map((voice) => (voiceOwnerOf(voice) !== "" && voiceOwnerOf(voice) !== wanted ? { id: voice.id, foreign: true } : voice)) };
  }
  // another person's personal key is not in what an administrator reads, name included.
  const foreign = foreignSecrets(out, email);
  if (foreign.length > 0) out = { ...out, secrets: Object.fromEntries(Object.entries(out.secrets).filter(([name]) => !foreign.some(([hidden]) => hidden === name))) };
  return { config: out, personal };
}
