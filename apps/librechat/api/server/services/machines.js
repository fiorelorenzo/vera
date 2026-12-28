const crypto = require('node:crypto');
const http = require('node:http');
const https = require('node:https');
const { logger, installationWork } = require('@librechat/data-schemas');
const { HookSettings, Machine, MachineCall, MachinePairing, User } = require('~/db/models');
const { accessFromEnv, bankFor } = require('~/server/services/tenantBank');
const { identityHeaders } = require('~/server/services/tenantIdentity');
const { canSee } = require('~/server/services/tenantAccess');
const { ownersOf } = require('~/server/services/tenantAvatars');
const { isAccessEnded } = require('~/server/services/accessEnded');
const { isOutsider } = require('~/server/services/guestRole');

/**
 * TENANT-ONLY. Never goes upstream: see docs/develop/head/machines.md ("Machines: pairing and the relay").
 *
 * The machines of a person: the records, the pairing that makes one (a ticket the person makes in the head, a request the machine
 * makes with it, the person's approval of the code both show, the key handed over once) and the lookup of a key for the relay. The
 * database holds only SHA-256 hashes of the three secrets (ticket, poll token, key); a key exists in the clear for the length of one
 * answer to the machine's poll.
 *
 * Every state change that must happen once is one atomic `findOneAndUpdate` on a state field, so two racing calls cannot both win:
 * a ticket is spent by the request that moves it from `open` to `requested`, an approval moves `requested` to `approved`, and the
 * poll that moves `approved` to `collected` is the only one that is given a key.
 */

const TICKET_TTL_MS = 10 * 60 * 1000;
const REQUEST_TTL_MS = 10 * 60 * 1000;
const COLLECT_TTL_MS = 10 * 60 * 1000;
/** A pairing row is removed long after every deadline above has passed. */
const PAIRING_KEEP_MS = 2 * 60 * 60 * 1000;
const DAY_MS = 24 * 60 * 60 * 1000;
/** A key nobody used for this long has ended (LOR-1846); every use starts the count again. */
const KEY_IDLE_MS = 90 * DAY_MS;
const KEY_NOTICE_MS = 7 * DAY_MS;
const KEY_SWEEP_EVERY_MS = 60 * 60 * 1000;
/** What is said wherever an ended key is refused. */
const KEY_ENDED_SENTENCE =
  "This machine's key ended after 90 days without use: pair the machine again, from Connections, Machines in Vera.";
const MAX_OPEN_TICKETS = 3;
const MAX_AGENTS = 8;
const MAX_NAME_CHARS = 60;
const MAX_TEXT_CHARS = 253;

/** No I, L, O, 0 or 1: a code is read off a terminal and typed or compared by eye. */
const CODE_ALPHABET = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789';
const CODE_LENGTH = 8;

const AGENT_NAME = /^[a-z0-9-]{1,32}$/;
/** Same shape as `isMachineId` in `src/tenant/library-layout.mjs` (a spec cross-checks the two). */
const MACHINE_ID = /^[a-z0-9][a-z0-9-]{0,39}$/;
/**
 * Ids no machine gets: `/api/machines/<id>` is where a person removes or renames a machine, and `/api/machines/remote` is the relay,
 * mounted first, so a machine called `remote` could never be reached by its person and its key never revoked.
 */
const RESERVED_IDS = new Set(['remote']);
/** Whether `id` can be the id of a machine of a person (never a reserved one). */
const isMachineId = (id) => typeof id === 'string' && MACHINE_ID.test(id) && !RESERVED_IDS.has(id);
const KEY_SHAPE = /^vm_[a-f0-9]{64}$/;
/** Whether `text` has a control character: a name or a hostname is shown on a page and a terminal, so it must not carry one. */
const hasControl = (text) =>
  [...text].some((char) => char.charCodeAt(0) < 0x20 || char.charCodeAt(0) === 0x7f);
/** What a machine may receive (`connectors` are the connectors the person has in Vera, through the relay's `connectors` routes). */
const FLAGS = ['memory', 'skills', 'rules', 'connectors'];

/** The hooks the `vera` client installs on a machine, by id, in the order a page lists them. The client's own session-start sync is not one of them. */
const HOOK_IDS = ['reflect-gate', 'gmail-format-guard', 'ui-render-reminder'];
/** The services of the relay that are no part of what a machine is sent, each switched per machine and on until switched off. */
const DOOR_IDS = ['browser', 'secrets', 'models', 'ask', 'artifacts', 'code'];
/** The doors that are off until the person switches them on: a runner takes work on their machine. */
const OPT_IN_DOORS = new Set(['code']);
/** Every service of a machine's profile, in the order a page lists them. */
const SERVICE_IDS = [...FLAGS, ...DOOR_IDS];
/** What a client reports of a hook for an agent. */
const HOOK_STATES = ['installed', 'edited', 'off', 'absent', 'skipped'];
const MAX_HOOK_STATES = 24;
/** A connector name as a hook setting holds it: how Vera names a person's Google account (`google-<whose>`), lower case. */
const HOOK_SERVER_NAME = /^[a-z0-9][a-z0-9-]{0,62}$/;
const MAX_HOOK_SERVERS = 20;

const sha256 = (text) => crypto.createHash('sha256').update(text).digest('hex');
const randomHex = (bytes) => crypto.randomBytes(bytes).toString('hex');

const idOf = (user) => String(user?.id ?? user?._id ?? '');

/** A name as the person typed it, tidied, or null when it is empty, too long or has control characters. */
function cleanName(value) {
  if (typeof value !== 'string') {
    return null;
  }
  const name = value.replace(/\s+/g, ' ').trim();
  return name !== '' && name.length <= MAX_NAME_CHARS && !hasControl(name) ? name : null;
}

/** Printable text up to `max` characters, or null. `undefined` stays `undefined`. */
function cleanText(value, max = MAX_TEXT_CHARS) {
  if (value === undefined) {
    return undefined;
  }
  return typeof value === 'string' && value.length >= 1 && value.length <= max && !hasControl(value)
    ? value
    : null;
}

/** A flag added after the first release: off when a given object does not name it, so a page that predates it still asks for what it always did. */
const OPT_IN = new Set(['connectors']);

/**
 * The flags as booleans, `fallback` for an omitted field when it is not null (and for a whole omitted `value`); null when anything is not a
 * boolean.
 */
function parseFlags(value, fallback) {
  if (value === undefined && fallback !== null) {
    return Object.fromEntries(FLAGS.map((flag) => [flag, fallback]));
  }
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    return null;
  }
  const flags = {};
  for (const flag of FLAGS) {
    const named = value[flag];
    const omitted = OPT_IN.has(flag) ? false : fallback;
    const given = named === undefined ? omitted : named;
    if (typeof given !== 'boolean') {
      return null;
    }
    flags[flag] = given;
  }
  return flags;
}

/** The agents a client reports, as `[{ name, version?, configured }]`, or null when the list is not one this accepts. */
function parseAgents(value) {
  if (value === undefined) {
    return [];
  }
  if (!Array.isArray(value) || value.length > MAX_AGENTS) {
    return null;
  }
  const agents = [];
  const seen = new Set();
  for (const entry of value) {
    if (entry === null || typeof entry !== 'object' || typeof entry.name !== 'string') {
      return null;
    }
    const version = cleanText(entry.version, 64);
    const configured = parseFlags(entry.configured, false);
    if (!AGENT_NAME.test(entry.name) || seen.has(entry.name) || version === null || !configured) {
      return null;
    }
    seen.add(entry.name);
    agents.push({ name: entry.name, ...(version === undefined ? {} : { version }), configured });
  }
  return agents;
}

/** The machine id a name makes: lowercase letters, digits and hyphens, at most 40 characters, never a reserved id. */
function slugOf(name, suffix = 0) {
  const tail = suffix > 0 ? `-${suffix}` : '';
  const base =
    String(name)
      .normalize('NFKD')
      .replace(/[\u0300-\u036f]/g, '')
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/^-+|-+$/g, '')
      .slice(0, 40 - tail.length)
      .replace(/-+$/, '') || 'machine';
  const slug = `${base}${tail}`;
  return RESERVED_IDS.has(slug) ? `${slug}-m` : slug;
}

function newCode() {
  let code = '';
  for (let i = 0; i < CODE_LENGTH; i += 1) {
    code += CODE_ALPHABET[crypto.randomInt(CODE_ALPHABET.length)];
  }
  return code;
}

/** `ABCD-EFGH`, how a code is shown on the terminal and on the page. */
const showCode = (code) => `${code.slice(0, 4)}-${code.slice(4)}`;

/** The flags a stored `receives` holds, every one as a boolean: a machine made before a flag existed does not receive it. */
const receivesView = (receives) =>
  Object.fromEntries(FLAGS.map((flag) => [flag, receives?.[flag] === true]));

/** Whether each hook is on for a machine, every id as a boolean: one the person never switched (and every hook of a machine made before they could be) is on. */
const hooksView = (machine) => {
  const stored =
    machine.hooks instanceof Map ? Object.fromEntries(machine.hooks) : (machine.hooks ?? {});
  return Object.fromEntries(HOOK_IDS.map((id) => [id, stored[id] !== false]));
};

/** Whether each service of the profile is on for a machine, every id as a boolean. */
const servicesView = (machine) => ({
  ...receivesView(machine.receives),
  ...Object.fromEntries(
    DOOR_IDS.map((id) => [
      id,
      OPT_IN_DOORS.has(id) ? machine.doors?.[id] === true : machine.doors?.[id] !== false,
    ]),
  ),
});

/** `{ <id>: boolean }` of known service ids with at least one entry, or null for anything else. */
const parseServiceSwitches = (value) => parseSwitches(value, SERVICE_IDS);

/** `{ <id>: boolean }` of known hook ids with at least one entry, or null for anything else (an unknown id, a value that is not a boolean). */
const parseHookSwitches = (value) => parseSwitches(value, HOOK_IDS);

function parseSwitches(value, known) {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    return null;
  }
  const ids = Object.keys(value);
  if (
    ids.length === 0 ||
    !ids.every((id) => known.includes(id) && typeof value[id] === 'boolean')
  ) {
    return null;
  }
  return Object.fromEntries(ids.map((id) => [id, value[id]]));
}

/**
 * The hook states a client reports, `[{ agent, hook, state }]`: an entry that names an agent, a hook or a state this does not know is dropped (an older or newer client
 * must not fail its whole status for one), the first of a pair wins. Null when it is not a list or holds more than `MAX_HOOK_STATES`.
 */
function parseHookStates(value) {
  if (!Array.isArray(value) || value.length > MAX_HOOK_STATES) {
    return null;
  }
  const states = [];
  const seen = new Set();
  for (const entry of value) {
    const known =
      entry !== null &&
      typeof entry === 'object' &&
      typeof entry.agent === 'string' &&
      AGENT_NAME.test(entry.agent) &&
      HOOK_IDS.includes(entry.hook) &&
      HOOK_STATES.includes(entry.state);
    if (known && !seen.has(`${entry.agent}/${entry.hook}`)) {
      seen.add(`${entry.agent}/${entry.hook}`);
      states.push({ agent: entry.agent, hook: entry.hook, state: entry.state });
    }
  }
  return states;
}

/**
 * When the count of a key's idle time last started: its last use, its last rotation or `endCountsFrom`, the day it was paired or,
 * for a key made before keys had an end, the day the head first counted it.
 */
const countedFrom = (machine) =>
  Math.max(
    ...[machine.endCountsFrom, machine.lastSeenAt, machine.rotatedAt].map((at) =>
      at ? new Date(at).getTime() : 0,
    ),
  );

/** When the key ends unless it is used before; null for one not yet counted or already disconnected. */
const endsAtOf = (machine) =>
  machine.endCountsFrom == null || machine.revokedAt != null
    ? null
    : new Date(countedFrom(machine) + KEY_IDLE_MS);

/** The `$or` of the machines whose key has not ended: `countedFrom` within the idle time, said to the database. */
const notEnded = (now) => {
  const since = new Date(now - KEY_IDLE_MS);
  return [
    /** A disconnected one is refused as disconnected, never as ended. */
    { revokedAt: { $ne: null } },
    { endCountsFrom: null },
    { endCountsFrom: { $gt: since } },
    { lastSeenAt: { $gt: since } },
    { rotatedAt: { $gt: since } },
  ];
};

const machineView = (machine) => ({
  id: machine.id,
  name: machine.name,
  os: machine.os ?? null,
  hostname: machine.hostname ?? null,
  createdAt: machine.createdAt,
  lastSeenAt: machine.lastSeenAt ?? null,
  endsAt: endsAtOf(machine),
  lastSyncAt: machine.lastSyncAt ?? null,
  revokedAt: machine.revokedAt ?? null,
  skills: machine.skills ? { ...machine.skills, team: machine.skills.team ?? 0 } : null,
  revision: machine.revision ?? null,
  clientVersion: machine.clientVersion ?? null,
  agents: machine.agents ?? [],
  receives: receivesView(machine.receives),
  keyPrefix: machine.keyPrefix,
  hooks: hooksView(machine),
  hookStates: machine.hookStates ?? [],
  hooksChangedAt: machine.hooksChangedAt ?? null,
  services: servicesView(machine),
  servicesChangedAt: machine.servicesChangedAt ?? null,
  keyPending: machine.keyPending === true,
});

/**
 * Every machine of every person, newest first, revoked ones included, each
 * with its owner (`owner: { email, name, avatar }`, avatar filtered by `avatarOf`). For the administrators' People view only
 * (`routes/tenantMachines.js`, `users.manage`); read-only. A row whose person no longer exists has `owner: null`.
 */
async function listAllMachines() {
  const rows = await Machine.find({ removedAt: null }).sort({ createdAt: -1 }).lean();
  const ids = [...new Set(rows.map((row) => String(row.user)))];
  const owners = await ownersOf(ids);
  return rows.map((row) => ({
    ...machineView(row),
    userId: String(row.user),
    owner: owners.get(String(row.user)) ?? null,
  }));
}

/** The person's session as `{ id, email }`, from the database, for the gate's bank (the owner's is the bare identity). */
async function userRecord(userId) {
  const found = await User.findById(userId)
    .select('email role accessEndedAt guestExpiresAt')
    .lean();
  /**
   * A person whose access was ended has no machine either: the key stops answering with the sessions. Nor has a guest or a person
   * account: the services behind a machine read by address, so they would be served as whoever the file lists there.
   */
  return found && !isAccessEnded(found) && !isOutsider(found)
    ? { id: String(found._id), email: found.email }
    : null;
}

// ----- the person's machines ---------------------------------------------------------------------------------------------------------

/** The person's machines, newest first. */
async function listMachines(user) {
  const machines = await Machine.find({ user: idOf(user), removedAt: null })
    .sort({ createdAt: -1 })
    .lean();
  return machines.map(machineView);
}

/** The renamed machine's view, or null when the person has no such machine. A rename never changes the id. */
async function renameMachine(user, id, name) {
  const machine = await Machine.findOneAndUpdate(
    { user: idOf(user), id },
    { $set: { name } },
    { new: true },
  ).lean();
  return machine ? machineView(machine) : null;
}

/**
 * The hook settings a person or a client gives, `{ gmail: { typedClosingServers: [name] } }`, cleaned: each name must be a connector name (`HOOK_SERVER_NAME`), at most
 * `MAX_HOOK_SERVERS` of them, written once. Null for anything else; nothing is trimmed or corrected on the way.
 */
function parseHookSettings(value) {
  const names = value?.gmail?.typedClosingServers;
  if (
    !Array.isArray(names) ||
    names.length > MAX_HOOK_SERVERS ||
    !names.every((name) => typeof name === 'string' && HOOK_SERVER_NAME.test(name))
  ) {
    return null;
  }
  return { gmail: { typedClosingServers: [...new Set(names)] } };
}

const hookSettingsView = (row) => ({
  gmail: { typedClosingServers: row?.gmail?.typedClosingServers ?? [] },
});

/** A person's hook settings, or null when they never set any (every hook then runs with its defaults). */
async function getHookSettings(user) {
  const row = await HookSettings.findOne({ user: idOf(user) }).lean();
  return row ? { ...hookSettingsView(row), updatedAt: row.updatedAt ?? null } : null;
}

/** Stores a person's hook settings (`parseHookSettings`' answer) and answers them. */
async function setHookSettings(user, settings) {
  const row = await HookSettings.findOneAndUpdate(
    { user: idOf(user) },
    { $set: { gmail: settings.gmail } },
    { new: true, upsert: true, setDefaultsOnInsert: true },
  ).lean();
  return { ...hookSettingsView(row), updatedAt: row.updatedAt ?? null };
}

/**
 * Stores a person's hook settings only when they have none: a machine that has a `hooks.json` of its own offers it once, the first offer wins, and the machines whose file
 * differs follow what is stored. True when this call stored them.
 */
async function adoptHookSettings(user, settings) {
  try {
    const { upsertedCount } = await HookSettings.updateOne(
      { user: idOf(user) },
      { $setOnInsert: { gmail: settings.gmail } },
      { upsert: true },
    );
    return upsertedCount === 1;
  } catch (error) {
    /** Two machines offered at the same moment: the other one won. */
    if (error?.code === 11000) {
      return false;
    }
    throw error;
  }
}

/**
 * Switches some of a machine's hooks (`switches` is `parseHookSwitches`' answer). The client applies them at its next sync, which is why the change is stamped.
 * The machine's view, or null when the person has no live machine of that id.
 */
async function setMachineHooks(user, id, switches) {
  const machine = await Machine.findOneAndUpdate(
    { user: idOf(user), id, revokedAt: null },
    {
      $set: {
        ...Object.fromEntries(Object.entries(switches).map(([hook, on]) => [`hooks.${hook}`, on])),
        hooksChangedAt: new Date(),
      },
    },
    { new: true },
  ).lean();
  return machine ? machineView(machine) : null;
}

/**
 * Switches some services of a live machine's profile (`switches` is `parseServiceSwitches`' answer). The relay reads the profile on every call,
 * so a change holds from the next one; the machine's own files follow at its next sync. The machine's view, `{ refused: <section> }` when the
 * person cannot see what they switch on, or null when they have no live machine of that id.
 */
async function setMachineServices(user, id, switches) {
  for (const [service, on] of Object.entries(switches)) {
    const hidden = on && FLAGS.includes(service) ? hiddenSection(user, service) : null;
    if (hidden) {
      return { refused: hidden };
    }
  }
  const machine = await Machine.findOneAndUpdate(
    { user: idOf(user), id, revokedAt: null },
    {
      $set: {
        ...Object.fromEntries(
          Object.entries(switches).map(([service, on]) => [
            `${FLAGS.includes(service) ? 'receives' : 'doors'}.${service}`,
            on,
          ]),
        ),
        servicesChangedAt: new Date(),
      },
    },
    { new: true },
  ).lean();
  return machine ? machineView(machine) : null;
}

// ----- rotating a key ----------------------------------------------------------------------------------------------------------------

const ROTATION_TOKEN = /^vr_[a-f0-9]{64}$/;

/**
 * Ends the machine's key at once; the machine collects a new one with the rotation token it gave at pairing, at its next sync. The machine's
 * view, `{ refused: 'PAIR_AGAIN' }` when it was paired without a token (rotating would only disconnect it), or null when there is no such machine.
 */
async function rotateKey(user, id) {
  const live = { user: idOf(user), id, revokedAt: null };
  const machine = await Machine.findOne(live).lean();
  if (!machine) {
    return null;
  }
  /* A new key would bring an ended one back: it is paired again, with the person approving it. */
  if (endsAtOf(machine)?.getTime() <= Date.now()) {
    return { refused: 'MACHINE_KEY_ENDED', message: KEY_ENDED_SENTENCE };
  }
  if (!machine.rotationHash) {
    return { refused: 'PAIR_AGAIN' };
  }
  const changed = await Machine.findOneAndUpdate(
    live,
    /** A hash no key has: every key is refused until the machine collects the next one. */
    { $set: { keyHash: sha256(randomHex(32)), keyPending: true, rotatedAt: new Date() } },
    { new: true },
  ).lean();
  return changed ? machineView(changed) : null;
}

/**
 * A new key for the machine whose rotation is waiting and whose token this is, or null. The rotation waits until a key so given is first
 * used (`authenticateKey`), so an answer lost on the way is asked again, and each ask ends the key of the one before.
 */
async function collectKey(token) {
  if (typeof token !== 'string' || !ROTATION_TOKEN.test(token)) {
    return null;
  }
  const key = `vm_${randomHex(32)}`;
  /* TENANT-ONLY: the rotation token is the credential: who is asking, before there is a person. */
  const machine = await installationWork('sign-in', () =>
    Machine.findOneAndUpdate(
      { rotationHash: sha256(token), keyPending: true, revokedAt: null },
      { $set: { keyHash: sha256(key), keyPrefix: key.slice(0, 11) } },
      { new: true },
    ).lean(),
  );
  return machine && (await userRecord(machine.user)) ? key : null;
}

// ----- the audit of relayed calls ----------------------------------------------------------------------------------------------------

/** Notes one relayed connector call. Never fails the call: an audit that cannot be written is logged. */
async function recordCall({ user, machine, server, tool, result }) {
  try {
    await MachineCall.create({ user: idOf(user), machine: machine.id, server, tool, result });
  } catch (error) {
    logger.error(`[machines] could not record a call: ${error.message}`);
  }
}

/** The last calls of one of the person's machines, newest first. */
async function machineCalls(user, id) {
  const rows = await MachineCall.find({ user: idOf(user), machine: id })
    .sort({ at: -1 })
    .limit(20)
    .lean();
  return rows.map(({ server, tool, result, at }) => ({ server, tool, result, at }));
}

/**
 * Disconnects a machine. A machine with a live key is marked
 * revoked (the relay looks the hash up on every call and refuses it from that moment) and the row stays, so the page can say its files
 * are not cleaned up; removing a row that is already revoked takes it off every list and keeps it, so its id is never given to another
 * machine and no grant made to it (a key, a connector) passes on. True when something changed.
 */
async function removeMachine(user, id) {
  const revoked = await Machine.findOneAndUpdate(
    { user: idOf(user), id, revokedAt: null },
    { $set: { revokedAt: new Date() } },
  ).lean();
  if (revoked) {
    return true;
  }
  const { modifiedCount } = await Machine.updateOne(
    { user: idOf(user), id, revokedAt: { $ne: null }, removedAt: null },
    { $set: { removedAt: new Date() } },
  );
  return modifiedCount === 1;
}

/** The machine of the person with this id, for the page, or null. */
async function findMachine(user, id) {
  const machine = await Machine.findOne({ user: idOf(user), id, removedAt: null }).lean();
  return machine ? machineView(machine) : null;
}

/** A GET to the skills service as the person: the answer's JSON, or null when the service is not configured or does not answer well. */
function skillsJson(user, pathAndQuery) {
  const key = (process.env.SKILLS_API_KEY ?? '').trim();
  const identity = identityHeaders(user, { aud: 'skills' });
  let url;
  try {
    url = new URL(pathAndQuery, (process.env.TENANT_SKILLS_URL ?? '').trim());
  } catch {
    return Promise.resolve(null);
  }
  if (key === '' || Object.keys(identity).length === 0) {
    return Promise.resolve(null);
  }
  return new Promise((resolve) => {
    const transport = url.protocol === 'https:' ? https : http;
    const call = transport.request(
      url,
      { method: 'GET', headers: { authorization: `Bearer ${key}`, ...identity }, timeout: 5000 },
      (answer) => {
        const chunks = [];
        answer.on('data', (chunk) => chunks.push(chunk));
        answer.on('end', () => {
          try {
            resolve(
              answer.statusCode === 200 ? JSON.parse(Buffer.concat(chunks).toString()) : null,
            );
          } catch {
            resolve(null);
          }
        });
        answer.on('error', () => resolve(null));
      },
    );
    call.on('timeout', () => call.destroy());
    call.on('error', (error) => {
      logger.error(`[machines] the skills service did not answer: ${error.message}`);
      resolve(null);
    });
    call.end();
  });
}

/** The person's open proposals and the library's current revision (its newest commit), each null when the skills service does not say. */
async function rulesState(user) {
  const [proposals, history] = await Promise.all([
    skillsJson(user, '/v1/library/proposals?state=open'),
    skillsJson(user, '/v1/library/history?limit=1'),
  ]);
  return {
    openProposals: Array.isArray(proposals?.proposals) ? proposals.proposals.length : null,
    currentRevision: history?.entries?.[0]?.commit ?? null,
  };
}

/** What the machine wrote to the person's library: the library's history filtered by the machine; null when the skills service does not answer. */
async function machineActivity(user, id) {
  const answer = await skillsJson(user, `/v1/library/history?machine=${id}&limit=20`);
  return Array.isArray(answer?.entries) ? answer.entries : null;
}

/** Burns every ticket of the person that could still make a machine: unused, waiting for an answer, or approved and not collected. */
async function cancelPairings(user) {
  await MachinePairing.updateMany(
    { user: idOf(user), state: { $in: ['open', 'requested', 'approved'] } },
    { $set: { state: 'burned' } },
  );
}

/** Burns the person's unspent ticket (or the one whose request still waits): its code can no longer be approved. True when one was burned. */
async function revokeTicket(user, requestId) {
  const burned = await MachinePairing.findOneAndUpdate(
    { user: idOf(user), requestId, state: { $in: ['open', 'requested'] } },
    { $set: { state: 'burned' } },
  ).lean();
  return burned !== null;
}

// ----- pairing -------------------------------------------------------------------------------------------------------------------------

/**
 * Makes a ticket for `user`: `{ name, receives }`. Answers `{ ticket, ... }` (the one time
 * the secret is seen), or `{ refused: 'TOO_MANY_TICKETS' }`. The count is taken after the insert and the new ticket is dropped when it
 * went over, so two racing calls cannot both slip under the limit by more than they are refused for.
 */
async function createTicket(user, { name, receives }) {
  const now = Date.now();
  const ticket = `vt_${randomHex(32)}`;
  const row = await MachinePairing.create({
    user: idOf(user),
    requestId: randomHex(12),
    ticketHash: sha256(ticket),
    name,
    receives,
    state: 'open',
    ticketExpiresAt: new Date(now + TICKET_TTL_MS),
    deleteAt: new Date(now + PAIRING_KEEP_MS),
  });
  if ((await openTickets(idOf(user), now)) > MAX_OPEN_TICKETS) {
    await MachinePairing.deleteOne({ _id: row._id });
    return { refused: 'TOO_MANY_TICKETS' };
  }
  return {
    ticket,
    ticketId: row.requestId,
    name,
    receives,
    expiresAt: row.ticketExpiresAt,
  };
}

/** Tickets of the person that have not been spent or burned: not yet used and in time, or used for a request still waiting. */
function openTickets(userId, now = Date.now()) {
  const at = new Date(now);
  return MachinePairing.countDocuments({
    user: userId,
    $or: [
      { state: 'open', ticketExpiresAt: { $gt: at } },
      { state: 'requested', requestExpiresAt: { $gt: at } },
    ],
  });
}

/**
 * A machine asks to be connected with a ticket. Spends the ticket (once) and answers `{ code, pollToken }`, or null when the ticket is
 * unknown, spent, burned or past its time (the same answer for all of them, so a guess learns nothing).
 */
async function requestPairing({ ticket, hostname, os, agents }) {
  const now = Date.now();
  const ticketHash = sha256(ticket);
  /* TENANT-ONLY: the ticket says whose it is; everything after names that person. */
  const known = await installationWork('sign-in', () =>
    MachinePairing.findOne({ ticketHash }).select('user').lean(),
  );
  if (!known) {
    return null;
  }
  /** A code is unique among the person's waiting requests, so two machines asking at once can be told apart by eye. */
  let code = newCode();
  for (let i = 0; i < 5; i += 1) {
    const taken = await MachinePairing.exists({
      user: known.user,
      state: 'requested',
      code,
      requestExpiresAt: { $gt: new Date(now) },
    });
    if (!taken) {
      break;
    }
    code = newCode();
  }
  const pollToken = `vp_${randomHex(32)}`;
  const spent = await MachinePairing.findOneAndUpdate(
    { ticketHash, user: known.user, state: 'open', ticketExpiresAt: { $gt: new Date(now) } },
    {
      $set: {
        state: 'requested',
        hostname,
        os,
        agents,
        code,
        pollTokenHash: sha256(pollToken),
        requestedAt: new Date(now),
        requestExpiresAt: new Date(now + REQUEST_TTL_MS),
      },
    },
    { new: true },
  ).lean();
  return spent ? { code: showCode(code), pollToken } : null;
}

const requestView = (row) => ({
  id: row.requestId,
  /** The id `POST /tickets` answered: how the page that made the ticket finds the request that spent it. */
  ticketId: row.requestId,
  code: showCode(row.code),
  name: row.name,
  receives: receivesView(row.receives),
  hostname: row.hostname ?? null,
  os: row.os ?? null,
  agents: row.agents ?? [],
  createdAt: row.requestedAt,
  expiresAt: row.requestExpiresAt,
});

/** The person's pairing requests that wait for an answer, oldest first. */
async function listRequests(user) {
  const rows = await MachinePairing.find({
    user: idOf(user),
    state: 'requested',
    requestExpiresAt: { $gt: new Date() },
  })
    .sort({ requestedAt: 1 })
    .lean();
  return rows.map(requestView);
}

/**
 * The person's answer to one waiting request. Another person's request, one already answered and one past its time are the same
 * `null`: the id of a request is not something to probe. A refusal burns the ticket (it was spent by the request already; it can
 * never make another).
 */
async function decideRequest(user, requestId, decision) {
  const now = new Date();
  const set =
    decision === 'approve'
      ? { state: 'approved', approvedAt: now, collectBy: new Date(now.getTime() + COLLECT_TTL_MS) }
      : { state: 'refused' };
  const row = await MachinePairing.findOneAndUpdate(
    { user: idOf(user), requestId, state: 'requested', requestExpiresAt: { $gt: now } },
    { $set: set },
    { new: true },
  ).lean();
  return row ? { id: row.requestId, state: row.state } : null;
}

/** Makes the record of a machine with a key of its own, choosing a free id; the unique index decides a race between two ids. */
async function insertMachine(pairing, key, rotationToken) {
  const record = {
    user: pairing.user,
    name: pairing.name,
    os: pairing.os,
    hostname: pairing.hostname,
    agents: pairing.agents ?? [],
    receives: pairing.receives,
    keyHash: sha256(key),
    ...(typeof rotationToken === 'string' && ROTATION_TOKEN.test(rotationToken)
      ? { rotationHash: sha256(rotationToken) }
      : {}),
    keyPrefix: key.slice(0, 11),
    lastSeenAt: null,
    lastSyncAt: null,
    endCountsFrom: new Date(),
  };
  for (let suffix = 0; suffix < 100; suffix += 1) {
    const id = slugOf(pairing.name, suffix === 0 ? 0 : suffix + 1);
    if (await Machine.exists({ user: pairing.user, id })) {
      continue;
    }
    try {
      return await Machine.create({ ...record, id });
    } catch (error) {
      if (error?.code !== 11000) {
        throw error;
      }
    }
  }
  throw new Error('no free machine id');
}

/**
 * The machine's poll. `{ status: 'pending' | 'refused' | 'expired' }`, or, once and only once after the approval,
 * `{ status: 'approved', key, machineId }`. An unknown token, a collected one and one past its time all answer `expired`.
 */
async function pollPairing(pollToken, rotationToken) {
  const now = new Date();
  /* TENANT-ONLY: the poll token says whose request it is; everything after names that person. */
  const row = await installationWork('sign-in', () =>
    MachinePairing.findOne({ pollTokenHash: sha256(pollToken) }).lean(),
  );
  if (!row) {
    return { status: 'expired' };
  }
  if (row.state === 'refused') {
    return { status: 'refused' };
  }
  if (row.state === 'requested') {
    if (row.requestExpiresAt > now) {
      return { status: 'pending' };
    }
    await MachinePairing.updateOne(
      { _id: row._id, user: row.user, state: 'requested' },
      { $set: { state: 'burned' } },
    );
    return { status: 'expired' };
  }
  if (row.state !== 'approved') {
    return { status: 'expired' };
  }
  const claimed = await MachinePairing.findOneAndUpdate(
    { _id: row._id, user: row.user, state: 'approved', collectBy: { $gt: now } },
    { $set: { state: 'collected' } },
    { new: true },
  ).lean();
  if (!claimed) {
    await MachinePairing.updateOne(
      { _id: row._id, user: row.user, state: 'approved' },
      { $set: { state: 'burned' } },
    );
    return { status: 'expired' };
  }
  const key = `vm_${randomHex(32)}`;
  try {
    const machine = await insertMachine(claimed, key, rotationToken);
    await MachinePairing.updateOne(
      { _id: claimed._id, user: claimed.user },
      { $set: { machineId: machine.id } },
    );
    return {
      status: 'approved',
      key,
      machineId: machine.id,
      receives: parseFlags(claimed.receives, false),
    };
  } catch (error) {
    logger.error(`[machines] could not make the machine of an approved pairing: ${error.message}`);
    await MachinePairing.updateOne(
      { _id: claimed._id, user: claimed.user },
      { $set: { state: 'burned' } },
    );
    throw error;
  }
}

// ----- the relay's side ----------------------------------------------------------------------------------------------------------------

/**
 * The machine a key belongs to and the person it belongs to, or null for a key that is malformed, unknown or removed. The lookup is by
 * the key's hash and stamps `lastSeenAt` in the same write, which is what renews the key. A key nobody used for the idle time is
 * answered with `ended: true` and renews nothing.
 * @returns {Promise<{ machine: object, user: { id: string, email: string }, ended?: true } | null>}
 */
async function authenticateKey(key, { allowRevoked = false } = {}) {
  if (!KEY_SHAPE.test(key)) {
    return null;
  }
  const theirs = {
    keyHash: sha256(key),
    removedAt: null,
    ...(allowRevoked ? {} : { revokedAt: null }),
  };
  /* TENANT-ONLY: the key is who is asking. */
  const used = await installationWork('sign-in', () =>
    Machine.findOneAndUpdate(
      { ...theirs, $or: notEnded(Date.now()) },
      /** The first use of a rotated key ends the rotation. */
      { $set: { lastSeenAt: new Date(), keyPending: false } },
      { new: true },
    ).lean(),
  );
  const machine = used ?? (await installationWork('sign-in', () => Machine.findOne(theirs).lean()));
  if (!machine) {
    return null;
  }
  const user = await userRecord(machine.user);
  if (!user) {
    return null;
  }
  return used ? { machine, user } : { machine, user, ended: true };
}

/**
 * Starts the count of the keys made before keys had an end, and tells each person, once for each end, of a machine that was used
 * and whose key ends within the notice.
 */
async function sweepKeys(now = Date.now()) {
  /* Loaded here: the notices reach the head's models, which every reader of a machine need not load. */
  const { tell } = require('~/server/services/outside/notices');
  /* Their last use is never later than now, so now is the later of the two. */
  await installationWork('timed-job', () =>
    Machine.updateMany(
      { endCountsFrom: null },
      { $set: { endCountsFrom: new Date(now) } },
      { timestamps: false },
    ),
  );
  const soon = new Date(now - KEY_IDLE_MS + KEY_NOTICE_MS);
  const ending = await installationWork('timed-job', () =>
    Machine.find({
      revokedAt: null,
      removedAt: null,
      lastSeenAt: { $ne: null, $lte: soon },
      endCountsFrom: { $lte: soon },
      rotatedAt: { $not: { $gt: soon } },
      $or: notEnded(now),
    }).lean(),
  );
  for (const machine of ending) {
    /* A use since the last notice moved the end: the next one is told again. */
    if (machine.endToldAt && machine.endToldAt.getTime() >= countedFrom(machine)) {
      continue;
    }
    const claimed = await Machine.updateOne(
      { _id: machine._id, user: machine.user, endToldAt: machine.endToldAt ?? null },
      { $set: { endToldAt: new Date(now) } },
      { timestamps: false },
    );
    if (claimed.modifiedCount === 1) {
      await tell('machine', { userId: machine.user, grantId: machine.id, name: machine.name });
    }
  }
}

let keyTimer = null;
/** At the head's start: the first pass, then one an hour. Never stops the head. */
function startKeySweep() {
  if (keyTimer) {
    return Promise.resolve();
  }
  const run = () =>
    sweepKeys().catch((error) =>
      logger.error(`[machines] the key sweep failed: ${error?.message}`),
    );
  keyTimer = setInterval(run, KEY_SWEEP_EVERY_MS);
  keyTimer.unref();
  return run();
}

/**
 * Ends every live key of a person (their machines stay listed, as revoked, for the cleanup report). Run when an administrator ends the person's
 * access (`tenantEndAccess.js`): a machine's key reaches the memory, skills, browsers, connectors and secrets as the person, with no session.
 * @returns {Promise<number>} how many machines were revoked
 */
async function revokeAllMachines(userId) {
  const { modifiedCount } = await Machine.updateMany(
    { user: String(userId), revokedAt: null },
    { $set: { revokedAt: new Date() } },
  );
  // A pairing still open, requested or approved is a key waiting to be handed out: burn it too.
  await MachinePairing.deleteMany({ user: String(userId) });
  return modifiedCount ?? 0;
}

/**
 * Whether the machine still has a live key: its record exists and is not revoked. A stream that stays open is asked again, since removing
 * or disconnecting the machine must end it. So must switching off the service that carries it: `door`, or all of `receives` it may go by.
 */
async function machineExists(machine, { door, receives } = {}) {
  /** `rotatedAt` moves with every rotation: what was opened with the key before is closed. */
  return (
    (await Machine.exists({
      _id: machine._id,
      user: machine.user,
      revokedAt: null,
      rotatedAt: machine.rotatedAt ?? null,
      ...(door ? { [`doors.${door}`]: { $ne: false } } : {}),
      ...(receives ? { $or: receives.map((flag) => ({ [`receives.${flag}`]: true })) } : {}),
    })) !== null
  );
}

/**
 * The section of the head a person must see for a machine to be given each thing: rules and skills both live on the skills page, and
 * the connectors are the ones of the Connections page (the page the machines are on, so a person who sees a machine sees them).
 */
const SECTION_OF = Object.freeze({
  memory: 'memory',
  skills: 'skills',
  rules: 'skills',
  connectors: 'connections',
});

/**
 * The section `user` cannot see that `what` (`memory`, `skills`, `rules` or `connectors`) needs, or null when they can see it. `what` may be a list
 * (a path that serves any of them, like the bundle): then it is hidden only when none of its sections is visible.
 */
function hiddenSection(user, what) {
  const needs = [what].flat();
  return needs.some((need) => canSee(user, SECTION_OF[need])) ? null : SECTION_OF[needs[0]];
}

/**
 * What a ticket may give: `{ receives }`, or `{ refused: <section> }` when it asks for something the person cannot see. A ticket that
 * does not ask (`defaulted`) is given what they can see, and refused only when that is nothing.
 */
function limitReceives(user, asked, defaulted) {
  const receives = {};
  for (const what of Object.keys(SECTION_OF)) {
    const hidden = asked[what] ? hiddenSection(user, what) : null;
    if (hidden && !defaulted) {
      return { refused: hidden };
    }
    receives[what] = asked[what] && !hidden;
  }
  if (!Object.values(receives).some(Boolean)) {
    return { refused: hiddenSection(user, 'memory') ?? 'skills' };
  }
  return { receives };
}

const SKILL_ORIGINS = ['authored', 'agent', 'learned', 'vendored', 'product', 'team'];

/**
 * `{ authored, agent, learned, vendored, product, team }` as whole counts, or null for anything else. `team` may be left out by a
 * client that predates it and counts as 0: the report is never refused for lacking it.
 */
function parseSkills(value) {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    return null;
  }
  const counts = {};
  for (const origin of SKILL_ORIGINS) {
    const count = origin === 'team' && value[origin] === undefined ? 0 : value[origin];
    if (!Number.isInteger(count) || count < 0 || count > 100000) {
      return null;
    }
    counts[origin] = count;
  }
  return counts;
}

/**
 * What a client reports about itself after a sync (`docs/develop/head/machines.md`, "Machines"); only these fields are taken, and a time in the future is now.
 * `{ disconnected: true }` is the client saying it has removed what it set up (after the person disconnected it, or on its own `disconnect`):
 * the machine is taken off the lists, its key stops answering, and nothing else in the body is read. False for a body this does not accept.
 */
async function recordStatus(machine, body) {
  const { clientVersion, lastSyncAt, agents, skills, revision, hooks, disconnected } = body;
  if (disconnected !== undefined) {
    if (disconnected !== true) {
      return false;
    }
    /** The row stays off every list, as `removeMachine` keeps one, so the id is not given out again. */
    const at = new Date();
    await Machine.updateOne(
      { _id: machine._id, user: machine.user },
      { $set: { revokedAt: machine.revokedAt ?? at, removedAt: at } },
    );
    return true;
  }
  const set = {};
  const version = cleanText(clientVersion, 64);
  const parsedAgents = parseAgents(agents);
  const parsedSkills = skills === undefined ? undefined : parseSkills(skills);
  const parsedRevision = cleanText(revision, 64);
  const parsedHooks = hooks === undefined ? undefined : parseHookStates(hooks);
  const synced = lastSyncAt === undefined ? undefined : Date.parse(lastSyncAt);
  if (
    version === null ||
    parsedAgents === null ||
    parsedSkills === null ||
    parsedRevision === null ||
    parsedHooks === null ||
    Number.isNaN(synced) ||
    typeof lastSyncAt === 'number'
  ) {
    return false;
  }
  if (version !== undefined) {
    set.clientVersion = version;
  }
  if (agents !== undefined) {
    set.agents = parsedAgents;
  }
  if (parsedSkills !== undefined) {
    set.skills = parsedSkills;
  }
  if (parsedRevision !== undefined) {
    set.revision = parsedRevision;
  }
  if (parsedHooks !== undefined) {
    set.hookStates = parsedHooks;
  }
  if (synced !== undefined) {
    set.lastSyncAt = new Date(Math.min(synced, Date.now()));
  }
  await Machine.updateOne({ _id: machine._id, user: machine.user }, { $set: set });
  return true;
}

/** The bank the head fills for `user`, for the machine's memory calls. */
const bankOf = (user) => bankFor(accessFromEnv(), user);

module.exports = {
  MAX_OPEN_TICKETS,
  TICKET_TTL_MS,
  REQUEST_TTL_MS,
  CODE_ALPHABET,
  isMachineId,
  AGENT_NAME,
  sha256,
  cleanName,
  cleanText,
  parseFlags,
  parseAgents,
  slugOf,
  showCode,
  listMachines,
  listAllMachines,
  machineView,
  HOOK_IDS,
  hooksView,
  receivesView,
  parseHookSwitches,
  setMachineHooks,
  rotateKey,
  collectKey,
  recordCall,
  machineCalls,
  setMachineServices,
  parseServiceSwitches,
  servicesView,
  parseHookSettings,
  getHookSettings,
  setHookSettings,
  adoptHookSettings,
  renameMachine,
  removeMachine,
  createTicket,
  requestPairing,
  listRequests,
  decideRequest,
  pollPairing,
  authenticateKey,
  sweepKeys,
  startKeySweep,
  KEY_ENDED_SENTENCE,
  revokeAllMachines,
  machineExists,
  recordStatus,
  findMachine,
  rulesState,
  machineActivity,
  revokeTicket,
  cancelPairings,
  bankOf,
  hiddenSection,
  limitReceives,
  userRecord,
};
