// Whose memory bank is it. A memory server is declared by field, never by name: `memory: personal` is a mount of
// the signed-in person's own archive (`scope: user`), `memory: group` is the installation's one shared archive. A tenant has
// exactly one server per role, mounted by every voice that needs it. Every person has exactly one personal bank: the
// installation's owner keeps the personal server's `identity` (so the bank that exists today needs no migration) and anyone
// else gets `<identity>-<user key>`. What a write carries beyond that is the voice's: a voice that works for a client
// (`voices[].client`) has its memories tagged `client:<slug>` by the memory gate (`voiceTags`).
//
// The head resolves the same name per user: it substitutes `BANK_PLACEHOLDER` in the chat voice's memory mount URL and
// in the memory page's URL (`render-librechat.mjs`, `render-env.mjs`) with `bankFor` of the signed-in user, never with
// anything the browser or the model sends.

/** What the rendered files carry where the head puts the signed-in user's bank name. */
export const BANK_PLACEHOLDER = "{{VERA_USER_BANK}}";

/** A head user id (a 24-hex Mongo id) restricted to what is safe in a bank name and in a URL path. */
const USER_KEY = /^[a-z0-9-]{1,64}$/;

const serversOf = (tenant) => tenant?.servers ?? [];

/** The tenant's personal memory server (`memory: personal`), the one whose `identity` names the owner's bank. Null when it has none (`tenant.mjs` refuses a second one). */
export const personalServer = (tenant) => serversOf(tenant).find((server) => server.memory === "personal") ?? null;

/** The key of the tag a client voice's memories carry: `client:<slug>`. */
export const CLIENT_TAG_KEY = "client";

/** Whether `voice` works for a client (`voices[].client`). */
export const isClientVoiceOf = (voice) => typeof voice?.client === "string" && voice.client !== "";

/**
 * The tags the memory gate adds to every write of the voice `voiceId`, from the tenant file and nothing else: `client:<slug>` for a voice that works for a client, none
 * for any other. Null when the tenant has no such voice.
 */
export function voiceTags(tenant, voiceId) {
  const voice = (tenant?.voices ?? []).find((v) => v.id === voiceId);
  if (!voice) return null;
  return isClientVoiceOf(voice) ? [`${CLIENT_TAG_KEY}:${voice.client}`] : [];
}

/** The installation's group memory server (`memory: group`), or null. */
export const groupServer = (tenant) => serversOf(tenant).find((server) => server.memory === "group") ?? null;

/** The group archive's bank: the group server's `identity`, the same for everybody. Null without a group server. */
export const groupBank = (tenant) => groupServer(tenant)?.identity ?? null;

/** The user key of a head id, or a throw: an id that is not `[a-z0-9-]` never becomes part of a bank name. */
export function userKeyOf(userId) {
  const key = String(userId ?? "").toLowerCase();
  if (!USER_KEY.test(key)) throw new Error("memory bank: a user id is lowercase letters, digits and hyphens");
  return key;
}

/** The personal bank `caller` reads and writes (`caller` as `scope.mjs` builds it: `{ userId, isOwner }`). */
export function bankFor(tenant, caller) {
  const server = personalServer(tenant);
  if (!server) throw new Error("memory bank: this tenant has no personal memory server");
  if (caller?.isOwner === true) return server.identity;
  return `${server.identity}-${userKeyOf(caller?.userId)}`;
}

/**
 * The key of the person whose personal bank `bank` is (the key of their library, `userKeyOf` of their head id): the owner's bank is the personal server's `identity` as it is and belongs
 * to `access.ownerUserId`, anyone else's is `<identity>-<user key>`. Null for the group's bank, a bank of another shape, and the owner's when the tenant does not name them.
 */
export function personKeyOfBank(tenant, bank) {
  const identity = personalServer(tenant)?.identity;
  if (!identity || typeof bank !== "string") return null;
  if (bank === identity) {
    const owner = tenant.access?.ownerUserId;
    return owner && USER_KEY.test(String(owner).toLowerCase()) ? String(owner).toLowerCase() : null;
  }
  if (!bank.startsWith(`${identity}-`)) return null;
  const key = bank.slice(identity.length + 1);
  return USER_KEY.test(key) ? key : null;
}

/** The personal bank with the placeholder where the head puts the user's: the owner's is the bare identity, which the head decides. */
export function bankTemplate(tenant) {
  if (!personalServer(tenant)) throw new Error("memory bank: this tenant has no personal memory server");
  return BANK_PLACEHOLDER;
}
