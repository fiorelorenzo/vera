/**
 * TENANT-ONLY. Never goes upstream: see docs/develop/fork.md.
 *
 * The signed identity of the signed-in person, the value the head sends the host services in
 * `x-vera-identity` so they know whose call it is and in which tenant. What `src/secrets/identity.mjs`
 * verifies (a spec cross-checks the two):
 *
 *   v2.<base64url JSON {kid, tid, uid, email, iat, exp, aud?, voice?, project?, machine?, connectors?}>.<base64url Ed25519(private key, "v2." + the claims part)>
 *
 * A person account (role `PERSON`) is signed as `v3`, `{kid, tid, uid, address, iat, exp, aud}`, which only a door that serves
 * people outside the installation takes: for the audiences of `OUTSIDE_AUDIENCES`, and to be erased or exported.
 *
 * The private key is mounted into the head alone (`VERA_IDENTITY_SIGNING_KEY_FILE`); the services check with the public
 * one. The tenant is the account's (`user.tenantId`, its membership, set when the account is made), else the one this
 * installation serves (`VERA_TENANT_ID`): never a header, an address or an argument. Without a key or a tenant nothing is
 * signed and the caller must not send the call: a host service refuses an unidentified one anyway. A user id is only ever
 * taken from the verified session (`req.user`), never from a body, a query or a tool argument.
 *
 * For the release of the update to these keys the value travels inside one of before, signed with the old shared secret
 * (`VERA_IDENTITY_KEY`), so a rollback in between finds services that still read it (the keyring says until when).
 *
 * A call of an agent of a person's own carries its voice, `own-<record id>`, and only for the person whose turn of it was
 * compiled here (`noteOwnTurn`, called by `ownAgents.js` once it read their record): for anybody else nothing is signed, so
 * no service is ever told of an agent that is not the person's.
 */
const { createHash, createHmac, createPrivateKey, createPublicKey, sign } = require('node:crypto');
const { readFileSync } = require('node:fs');
const { isOutsider, isPerson } = require('./guestRole');
const { isOwnVoice, ownVoiceOfAgent } = require('./ownVoiceIds');
const { teamConnectorsOf } = require('./teamConnectors');

/** The audience that erases a person (`src/erasure/route.mjs`). Only `signErasureIdentity` signs it: never `signIdentity`, so no header placeholder, tool or model reaches it. */
const ERASURE_AUDIENCE = 'erasure';
/** The audience of a person's export (`tenantExport.js`), signed by `exportHeaders` alone. */
const EXPORT_AUDIENCE = 'export';
/** The audience of the connect service (`docs/develop/servers/connect.md`). The head's own connector sign-in asks for it with `signIdentity`: no placeholder is filled with it, so no server's header carries it. */
const CONNECT_AUDIENCE = 'connect';

const IDENTITY_HEADER = 'x-vera-identity';
const DEFAULT_TTL_SEC = 60;
const MAX_TTL_SEC = 300;
/** The code reader's research uses the identity of its call to its end, at most ten minutes (`CODE_READ_TTL_SEC` of `identity.mjs`). */
const CODE_READ_TTL_SEC = 600;
/** The longest header the services of before take. */
const OLD_HEADER_BYTES = 2048;
const UID = /^[A-Za-z0-9._:-]{1,64}$/;
const TENANT = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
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
/**
 * The audiences a person account is signed for: a service joins when its door serves somebody outside the installation. The skills service
 * does for the rules files of their own library, the workspace service for the Files page. Their own API keys: `own-keys` for their
 * browser's list, add and remove, `own-key` for the model client reading the key.
 */
const OUTSIDE_AUDIENCES = new Set(['skills', 'workspace-files', 'own-keys', 'own-key']);

const b64 = (value) => Buffer.from(value).toString('base64url');

/** The own voices whose turns were compiled here, by person: a few ids a person, for the life of the process. */
const ownTurns = new Map();
/** The draft of a saved agent on trial reads that agent's folder: its voice to the saved one's, by person. */
const readFolders = new Map();
/** The agent of the voice that lends own agents, as the last compiled turn read it. */
let lendingAgentId;

/**
 * Records that a turn of the agent `voice` of `userId`'s own was compiled from their record, on the base of `lender`.
 * @param {string} userId
 * @param {string} voice
 * @param {string} lender the id of the agent of the voice that lends own agents
 * @param {string} [folderOf] on a trial of a saved agent's draft, that agent's voice, whose workspace folder it reads
 */
function noteOwnTurn(userId, voice, lender, folderOf) {
  const held = ownTurns.get(String(userId)) ?? new Set();
  ownTurns.set(String(userId), held.add(voice));
  lendingAgentId = lender;
  if (folderOf) {
    /* The saved agent is theirs as much as its draft: its voice may be signed for them. */
    held.add(folderOf);
    readFolders.set(`${userId} ${voice}`, folderOf);
  }
}

/** Whether `userId` had a turn of their own agent `voice` compiled here. */
const ranOwnTurn = (userId, voice) => ownTurns.get(userId)?.has(voice) === true;

/** The shared secret of before: the opaque id of an erased account, and the old value around the new one. */
const sharedSecret = (env = process.env) => {
  const key = env.VERA_IDENTITY_KEY ?? '';
  return key.length >= 32 ? key : null;
};

/** Each file parsed once for the life of the head: a key is never rotated under a running one. */
const read = new Map();
function readOnce(file, parse) {
  if (!file) {
    return null;
  }
  if (!read.has(file)) {
    try {
      read.set(file, parse(readFileSync(file, 'utf8')));
    } catch {
      return null;
    }
  }
  return read.get(file);
}

/** The head's private key with the id its public half has in the keyring, or null. */
const headKey = (env) =>
  readOnce(env.VERA_IDENTITY_SIGNING_KEY_FILE, (pem) => {
    const key = createPrivateKey(pem);
    const spki = createPublicKey(key).export({ type: 'spki', format: 'der' });
    return { key, kid: createHash('sha256').update(spki).digest('hex').slice(0, 16) };
  });

/**
 * Whether services of before may still have to read what the head signs: on every installation that signed with the shared secret,
 * since a rollback to them can come at any time, also after a newer release failed its own update. How long the new services take
 * the old secret is shorter (`until`) and is theirs to judge.
 */
const oldReaders = (env) =>
  readOnce(env.VERA_IDENTITY_KEYRING_FILE, (text) => Boolean(JSON.parse(text).shared)) ?? false;

/** The tenant the head signs `user` into: their membership, else the installation's one. */
const tenantOf = (user, env = process.env) => String(user?.tenantId || env.VERA_TENANT_ID || '');

/** Whether the head can sign at all. */
const canSign = (env = process.env) => headKey(env) !== null && TENANT.test(tenantOf(null, env));

/** The id and the email of the signed-in session's user, or null when either is unusable. */
function accountOf(user) {
  const uid = String(user?.id ?? user?._id ?? '');
  const email = String(user?.email ?? '').trim();
  return UID.test(uid) && EMAIL.test(email) ? { uid, email } : null;
}

/**
 * The person of the installation a request is for, or null. A guest and a person account are none: every host service, the voice
 * gate, a connector and the memory refuse them (`middleware/guestSession.js`, docs/administer/multi-user.md, "Guests").
 */
function personOf(user) {
  return isOutsider(user) ? null : accountOf(user);
}

/**
 * The signed value for `user`, for the service named `aud`; null when there is no key or tenant, or the session has no
 * usable id and email.
 * @param {{ id?: string, _id?: unknown, email?: string, tenantId?: string } | null | undefined} user
 * @param {{ aud?: string, voice?: string, project?: string, machine?: string, now?: number, ttlSec?: number, env?: NodeJS.ProcessEnv }} [opts] `now` in milliseconds; `voice`: the voice the call goes through, signed as the `voice` claim (a malformed one signs nothing); `project`: the project of the chat that makes it
 */
function signIdentity(
  user,
  {
    aud,
    voice,
    project,
    machine,
    now = Date.now(),
    ttlSec = aud === 'code-read' ? CODE_READ_TTL_SEC : DEFAULT_TTL_SEC,
    env = process.env,
  } = {},
) {
  const outside = isPerson(user) && OUTSIDE_AUDIENCES.has(aud);
  const person = outside ? accountOf(user) : personOf(user);
  const maxTtl = aud === 'code-read' ? CODE_READ_TTL_SEC : MAX_TTL_SEC;
  if (
    !person ||
    ttlSec < 1 ||
    ttlSec > maxTtl ||
    aud === ERASURE_AUDIENCE ||
    aud === EXPORT_AUDIENCE
  ) {
    return null;
  }
  if (voice !== undefined && (typeof voice !== 'string' || !VOICE.test(voice))) {
    return null;
  }
  if (isOwnVoice(voice) && !ranOwnTurn(person.uid, voice)) {
    return null;
  }
  if (project !== undefined && (typeof project !== 'string' || !PROJECT.test(project))) {
    return null;
  }
  if (machine !== undefined && (typeof machine !== 'string' || !VOICE.test(machine))) {
    return null;
  }
  const iat = Math.floor(now / 1000);
  const email = person.email.toLowerCase();
  if (outside) {
    /* No voice, project or machine: nothing of the installation's to scope by. */
    const claims = { uid: person.uid, address: email, iat, exp: iat + ttlSec, aud: String(aud) };
    return seal(claims, tenantOf(user, env), env);
  }
  const claims = {
    uid: person.uid,
    email,
    iat,
    exp: iat + ttlSec,
    ...(aud ? { aud: String(aud) } : {}),
    ...(voice ? { voice } : {}),
    ...(project ? { project } : {}),
    ...(machine ? { machine } : {}),
    /* What their teams give them, told to the Settings service alone, which judges who reaches a connector. */
    ...(aud === 'settings' && teamConnectorsOf(user).size > 0
      ? { connectors: [...teamConnectorsOf(user)].sort() }
      : {}),
  };
  return seal(claims, tenantOf(user, env), env);
}

/**
 * `claims` signed for `tenant`; null without a key or tenant. A member's goes inside a value of before while services of before may
 * read it. One of somebody outside (an `address` and no `email`) never does: such a service would read them as a member.
 */
function seal(claims, tenant, env) {
  const signer = headKey(env);
  if (!signer || !TENANT.test(tenant)) {
    return null;
  }
  const outside = claims.address !== undefined;
  const body = `${outside ? 'v3' : 'v2'}.${b64(JSON.stringify({ kid: signer.kid, tid: tenant, ...claims }))}`;
  const value = `${body}.${b64(sign(null, Buffer.from(body), signer.key))}`;
  const secret = !outside && oldReaders(env) ? sharedSecret(env) : null;
  if (!secret) {
    return value;
  }
  const exp = Math.min(claims.exp, claims.iat + MAX_TTL_SEC);
  // The browsers' raw door has an audience of its own now; the broker of before knows the escalation service's.
  const aud = claims.aud === 'browser-broker' ? 'escalation' : claims.aud;
  const old = `v1.${b64(JSON.stringify({ ...claims, ...(aud ? { aud } : {}), exp, v2: value }))}`;
  const both = `${old}.${b64(createHmac('sha256', secret).update(old).digest())}`;
  return both.length <= OLD_HEADER_BYTES ? both : value;
}

/**
 * The headers of one call about everything a person has, or null when nothing can be signed. It takes the id and address of the
 * account, not a session: the job that asks runs with nobody signed in. `addresses` are the ones a service may match: theirs alone.
 * `outside`: the account is a person account, in no role of the installation.
 */
function wholeHeaders(
  aud,
  { userId, email, addresses, tenantId, outside },
  { now = Date.now(), env = process.env } = {},
) {
  const uid = String(userId ?? '');
  const normal = (value) =>
    String(value ?? '')
      .trim()
      .toLowerCase();
  const address = normal(email);
  const matched = (addresses ?? [address]).map(normal);
  if (!UID.test(uid) || !EMAIL.test(address) || !matched.every((each) => EMAIL.test(each))) {
    return null;
  }
  const iat = Math.floor(now / 1000);
  const claims = {
    uid,
    ...(outside ? { address } : { email: address }),
    addresses: matched,
    iat,
    exp: iat + DEFAULT_TTL_SEC,
    aud,
  };
  const value = seal(claims, tenantOf({ tenantId }, env), env);
  return value ? { [IDENTITY_HEADER]: value } : null;
}

/** One call that erases a person: an administrator erases a member, and a guest's account is erased like any other. */
const erasureHeaders = (person, opts) => wholeHeaders(ERASURE_AUDIENCE, person, opts);

/** One call that gives a person their own data (`tenantExport.js`): it erases nothing, and the erasure's opens no export. */
const exportHeaders = (person, opts) => wholeHeaders(EXPORT_AUDIENCE, person, opts);

/** What stands for an erased account everywhere a record stays: the same value `opaqueIdOf` gives the services (`src/erasure/forget.mjs`). */
function erasedIdOf(userId, key = sharedSecret()) {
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

/** The voice an agent of the head is (an agent of a person's own, or `TENANT_VOICE_AGENTS`, the map the render writes), or undefined for an agent that is no voice. */
function voiceOfAgent(agentId, env = process.env) {
  if (typeof agentId !== 'string' || agentId === '') {
    return undefined;
  }
  const own = ownVoiceOfAgent(agentId);
  if (own) {
    return own;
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
    if (aud === CONNECT_AUDIENCE) {
      return '';
    }
    let voice = VOICE_AUDIENCES.has(aud) ? voiceOfAgent(agentId) : undefined;
    /* A search is priced and granted per voice: an own agent's is asked as the voice that lends it its model. */
    if (aud === 'websearch' && isOwnVoice(voice) && ranOwnTurn(personOf(user)?.uid, voice)) {
      voice = voiceOfAgent(lendingAgentId);
    }
    /* Only the workspace: a trial writes nothing there (`ownAgentTrial.js`), so it reads the folder the agent has. */
    if (aud === 'workspace' && isOwnVoice(voice)) {
      voice = readFolders.get(`${personOf(user)?.uid} ${voice}`) ?? voice;
    }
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
  OUTSIDE_AUDIENCES,
  signIdentity,
  identityHeaders,
  erasureHeaders,
  exportHeaders,
  erasedIdOf,
  fillIdentity,
  voiceOfAgent,
  noteOwnTurn,
  personOf,
  canSign,
  tenantOf,
};
