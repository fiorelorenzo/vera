/**
 * TENANT-ONLY. Never goes upstream: see docs/develop/fork.md.
 *
 * The signed identity of the signed-in person, the value the head sends the host services in
 * `x-vera-identity` so they know whose call it is. Byte for byte what `src/secrets/identity.mjs` signs and
 * verifies (a spec cross-checks the two):
 *
 *   v1.<base64url JSON {uid, email, iat, exp, aud?, voice?, project?, machine?}>.<base64url HMAC-SHA256(key, "v1." + the claims part)>
 *
 * The key is `VERA_IDENTITY_KEY` (secrets.env). Without it nothing is signed and the caller must not send the
 * call: a host service refuses an unidentified one anyway. A user id is only ever taken
 * from the verified session (`req.user`), never from a body, a query or a tool argument.
 */
const { createHmac } = require('node:crypto');
const { isGuest } = require('./guestRole');

/** The audience that erases a person (`src/erasure/route.mjs`). Only `signErasureIdentity` signs it: never `signIdentity`, so no header placeholder, tool or model reaches it. */
const ERASURE_AUDIENCE = 'erasure';

const IDENTITY_HEADER = 'x-vera-identity';
const VERSION = 'v1';
const DEFAULT_TTL_SEC = 60;
const MAX_TTL_SEC = 300;
const UID = /^[A-Za-z0-9._:-]{1,64}$/;
const EMAIL = /^[^\s@]{1,64}@[^\s@]{1,190}$/;
/** The placeholder a rendered MCP header carries for the head to fill per request: `{{VERA_IDENTITY:<aud>}}`. */
const IDENTITY_PLACEHOLDER = /\{\{VERA_IDENTITY:([a-z][a-z-]{0,31})\}\}/g;

const VOICE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
/**
 * The audiences whose calls depend on the voice: the signed identity names the voice the conversation runs on (the workspace and projects
 * services scope by it, web search takes the person's model for that voice's provider first).
 */
const VOICE_AUDIENCES = new Set(['workspace', 'projects', 'websearch', 'planning', 'code-read']);
/** The audiences whose calls also name the project of the chat that makes them. */
const PROJECT_AUDIENCES = new Set(['projects', 'planning', 'code-read']);
/** The audience a paired machine's agent reaches with no voice: the value names the machine instead. */
const MACHINE_AUDIENCES = new Set(['projects']);
const PROJECT = /^[0-9a-f]{24}$/;

const b64 = (value) => Buffer.from(value).toString('base64url');

const identityKey = () => {
  const key = process.env.VERA_IDENTITY_KEY ?? '';
  return key.length >= 32 ? key : null;
};

/**
 * The user a request is for, as the id and the email of the signed-in session, or null. A guest is none: the head signs nothing for
 * an account from outside the installation, so every host service, the voice gate, a connector and the memory refuse it
 * (`middleware/guestSession.js`, docs/administer/multi-user.md, "Guests").
 */
function personOf(user) {
  if (isGuest(user)) {
    return null;
  }
  const uid = String(user?.id ?? user?._id ?? '');
  const email = String(user?.email ?? '').trim();
  return UID.test(uid) && EMAIL.test(email) ? { uid, email } : null;
}

/**
 * The signed value for `user`, for the service named `aud`; null when there is no key or the session has no usable
 * id and email.
 * @param {{ id?: string, _id?: unknown, email?: string } | null | undefined} user
 * @param {{ aud?: string, voice?: string, project?: string, machine?: string, now?: number, ttlSec?: number, key?: string | null }} [opts] `now` in milliseconds; `voice`: the voice the call goes through, signed as the `voice` claim (a malformed one signs nothing); `project`: the project of the chat that makes it
 */
function signIdentity(
  user,
  {
    aud,
    voice,
    project,
    machine,
    now = Date.now(),
    ttlSec = DEFAULT_TTL_SEC,
    key = identityKey(),
  } = {},
) {
  const person = personOf(user);
  if (!person || !key || ttlSec < 1 || ttlSec > MAX_TTL_SEC || aud === ERASURE_AUDIENCE) {
    return null;
  }
  if (voice !== undefined && (typeof voice !== 'string' || !VOICE.test(voice))) {
    return null;
  }
  if (project !== undefined && (typeof project !== 'string' || !PROJECT.test(project))) {
    return null;
  }
  if (machine !== undefined && (typeof machine !== 'string' || !VOICE.test(machine))) {
    return null;
  }
  const iat = Math.floor(now / 1000);
  const claims = {
    uid: person.uid,
    email: person.email.toLowerCase(),
    iat,
    exp: iat + ttlSec,
    ...(aud ? { aud: String(aud) } : {}),
    ...(voice ? { voice } : {}),
    ...(project ? { project } : {}),
    ...(machine ? { machine } : {}),
  };
  return seal(claims, key);
}

function seal(claims, key) {
  const body = `${VERSION}.${b64(JSON.stringify(claims))}`;
  return `${body}.${b64(createHmac('sha256', key).update(body).digest())}`;
}

/**
 * The headers of one call that erases a person, or null when nothing can be signed. It takes the id and address of the account being
 * erased, not a session: an administrator erases a member, and a guest's account is erased like any other. `addresses` are the ones
 * a service may match: theirs alone.
 */
function erasureHeaders(
  { userId, email, addresses },
  { now = Date.now(), key = identityKey() } = {},
) {
  const uid = String(userId ?? '');
  const normal = (value) =>
    String(value ?? '')
      .trim()
      .toLowerCase();
  const address = normal(email);
  const matched = (addresses ?? [address]).map(normal);
  if (
    !key ||
    !UID.test(uid) ||
    !EMAIL.test(address) ||
    !matched.every((each) => EMAIL.test(each))
  ) {
    return null;
  }
  const iat = Math.floor(now / 1000);
  const claims = {
    uid,
    email: address,
    addresses: matched,
    iat,
    exp: iat + DEFAULT_TTL_SEC,
    aud: ERASURE_AUDIENCE,
  };
  return { [IDENTITY_HEADER]: seal(claims, key) };
}

/** What stands for an erased account everywhere a record stays: the same value `opaqueIdOf` gives the services (`src/erasure/forget.mjs`). */
function erasedIdOf(userId, key = identityKey()) {
  if (!key) {
    return null;
  }
  return `erased-${createHmac('sha256', key).update(`erasure\0${userId}`).digest('hex').slice(0, 12)}`;
}

/** `{ 'x-vera-identity': value }` for `user`, or `{}` when it cannot be signed (the caller then does not send). */
function identityHeaders(user, opts = {}) {
  const value = signIdentity(user, opts);
  return value ? { [IDENTITY_HEADER]: value } : {};
}

/** The voice an agent of the head is (`TENANT_VOICE_AGENTS`, the map the render writes), or undefined for an agent that is no voice. */
function voiceOfAgent(agentId, env = process.env) {
  if (typeof agentId !== 'string' || agentId === '') {
    return undefined;
  }
  try {
    const voice = JSON.parse(env.TENANT_VOICE_AGENTS || '{}')[agentId];
    return typeof voice === 'string' && VOICE.test(voice) ? voice : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Replaces every `{{VERA_IDENTITY:<aud>}}` in `text` with `user`'s value for that audience; unsignable leaves it out (empty).
 * For an audience scoped to a voice the value carries the voice of `agentId` (the agent whose tool makes the call, set by the
 * head, never read from a tool argument); an agent that is no voice gets none, and the service refuses the call.
 */
function fillIdentity(text, user, opts = {}) {
  const { agentId, projectId, machineId, ...rest } = opts;
  return String(text).replace(IDENTITY_PLACEHOLDER, (_m, aud) => {
    const voice = VOICE_AUDIENCES.has(aud) ? voiceOfAgent(agentId) : undefined;
    const project =
      PROJECT_AUDIENCES.has(aud) && PROJECT.test(projectId ?? '') ? projectId : undefined;
    return (
      signIdentity(user, {
        ...rest,
        aud,
        ...(voice ? { voice } : {}),
        ...(project ? { project } : {}),
        ...(machineId && MACHINE_AUDIENCES.has(aud) ? { machine: machineId } : {}),
      }) ?? ''
    );
  });
}

module.exports = {
  IDENTITY_HEADER,
  IDENTITY_PLACEHOLDER,
  signIdentity,
  identityHeaders,
  erasureHeaders,
  erasedIdOf,
  fillIdentity,
  voiceOfAgent,
  personOf,
};
