/**
 * TENANT-ONLY. Never goes upstream: see docs/outside-doors.md.
 *
 * What the request screen says of an app that asks to come in, and what it would reach.
 */
const mongoose = require('mongoose');
const tenantAccess = require('~/server/services/tenantAccess');

/**
 * The apps the product knows, by the address of their description (their `client_id`): only that host can publish it. This list only
 * chooses the warning on the request screen. It allows nothing and forbids nothing.
 */
const KNOWN = new Map([
  ['https://claude.ai/oauth/mcp-oauth-client-metadata', 'Claude'],
  ['https://claude.ai/oauth/claude-code-client-metadata', 'Claude Code'],
  ['https://chatgpt.com/oauth/client.json', 'ChatGPT'],
]);

const LOOPBACK = new Set(['localhost', '127.0.0.1', '[::1]']);
const DURATIONS = [1, 7, 30, 90];
const NAME_MAX = 60;

/** Where a person may be sent back to: any `https` address, or a program on their own computer over `http`. Nothing else. */
function redirectAllowed(uri) {
  const url = URL.parse(uri);
  if (!url || url.username !== '' || url.password !== '') {
    return false;
  }
  return url.protocol === 'https:' || (url.protocol === 'http:' && LOOPBACK.has(url.hostname));
}

/** A name an app gave itself, as one line of plain text: no control, format or direction characters. */
function cleanName(value) {
  if (typeof value !== 'string') {
    return '';
  }
  return value
    .replace(/[\p{C}\p{Zl}\p{Zp}]/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, NAME_MAX);
}

/**
 * What the screen says of this app: whether the product knows it, whether it is a program on the person's own computer, its name
 * (ours for a known one, else its own claim), who publishes its description and the host the person returns to (null on their computer).
 * @param {{ clientId: string, clientName?: string }} client
 * @param {string} redirectUri the address of this request
 */
function describeApp(client, redirectUri) {
  const back = new URL(redirectUri);
  const publisher = new URL(client.clientId).host;
  const local = back.protocol === 'http:';
  const ours = KNOWN.get(client.clientId);
  return {
    known: ours !== undefined,
    local,
    name: ours ?? (cleanName(client.clientName) || publisher),
    publisher,
    host: local ? null : back.host,
  };
}

/** The lengths the person can choose, within the installation's longest, and the one the screen starts at. */
function durations(maxDays, known) {
  const options = DURATIONS.filter((days) => days < maxDays);
  options.push(maxDays);
  return { options, default: known ? Math.min(30, maxDays) : 1 };
}

function choiceModel() {
  if (mongoose.models.TenantOutsideChoice) {
    return mongoose.models.TenantOutsideChoice;
  }
  const schema = new mongoose.Schema(
    {
      userId: { type: String, required: true, unique: true },
      /** `{ "<function>": "<level>" }`: `memory`, `skills`, `projects`, `connector:<name>`, `voice:<id>`. */
      levels: { type: mongoose.Schema.Types.Mixed, default: {} },
    },
    { versionKey: false },
  );
  return mongoose.model('TenantOutsideChoice', schema);
}

const RANK = { closed: 0, read: 1, write: 2, send: 3 };
/** A voice is closed or open; memory, skills and projects have nothing to send. */
const LEVELS = {
  memory: ['closed', 'read', 'write'],
  skills: ['closed', 'read', 'write'],
  projects: ['closed', 'read', 'write'],
  connector: ['closed', 'read', 'write', 'send'],
  voice: ['closed', 'open'],
};
const lower = (mine, most) => ((RANK[mine] ?? 0) <= (RANK[most] ?? 0) ? mine : most);

/**
 * Every function this installation has that the person has in Vera, with the most the administrator lets it be opened to. A level the
 * administrator never set opens nothing to apps: what a paired machine keeps "as today" is not theirs.
 */
function functionsOf(person, config) {
  const { functions } = config;
  const list = ['memory', 'skills', 'projects']
    .filter((id) => id === 'projects' || tenantAccess.canSee(person, id))
    .map((id) => ({ id, kind: id, most: functions[id] }));
  const owners = tenantAccess.tenantAccess()?.serverOwners ?? {};
  for (const { name, title, max } of config.connectors) {
    if (tenantAccess.canReachConnector(person, name)) {
      list.push({ id: `connector:${name}`, kind: 'connector', name: title, most: max });
    }
  }
  for (const [name, owner] of Object.entries(owners)) {
    if (String(owner).toLowerCase() === String(person.email).toLowerCase()) {
      list.push({
        id: `connector:${name}`,
        kind: 'connector',
        name,
        most: functions.personalConnectors,
      });
    }
  }
  for (const { id, name, max } of config.voices) {
    if (tenantAccess.canUseVoice(person, id)) {
      list.push({ id: `voice:${id}`, kind: 'voice', name, most: max });
    }
  }
  return list;
}

/**
 * What an app let in by this person reaches now: the functions they opened, each no further than the administrator's limit.
 * @returns {Promise<Array<{ id: string, kind: string, name?: string, level: 'read' | 'write' | 'send' | 'open' }>>}
 */
async function reachOf(person, config) {
  const stored = await choiceModel().findOne({ userId: person.id }, 'levels').lean();
  const mine = stored?.levels ?? {};
  const reach = [];
  for (const { id, kind, name, most } of functionsOf(person, config)) {
    let level = 'closed';
    if (kind === 'voice') {
      level = mine[id] === 'open' && most === 'open' ? 'open' : 'closed';
    } else if (most !== undefined && mine[id] !== undefined) {
      level = lower(mine[id], most);
    }
    if (level !== 'closed') {
      reach.push({ id, kind, ...(name ? { name } : {}), level });
    }
  }
  return reach;
}

/** The person's switches: every function they have, the most it may be opened to and what they chose. */
async function choicesOf(person, config) {
  const stored = await choiceModel().findOne({ userId: person.id }, 'levels').lean();
  return functionsOf(person, config).map(({ id, kind, name, most }) => ({
    id,
    kind,
    ...(name ? { name } : {}),
    most: most ?? 'closed',
    level: stored?.levels?.[id] ?? 'closed',
  }));
}

/**
 * Sets some of the person's switches and answers them all; null, and nothing set, when one names a function they do not have or a
 * level past the administrator's limit: only their own switch adds, and only what may be opened today.
 */
async function choose(person, config, levels) {
  const have = new Map(functionsOf(person, config).map((each) => [each.id, each]));
  const fits = Object.entries(levels).every(([id, level]) => {
    const one = have.get(id);
    if (!one || !LEVELS[one.kind].includes(level)) {
      return false;
    }
    return one.kind === 'voice'
      ? level === 'closed' || one.most === 'open'
      : RANK[level] <= (RANK[one.most] ?? 0);
  });
  if (!fits) {
    return null;
  }
  const stored = await choiceModel().findOne({ userId: person.id }, 'levels').lean();
  await choiceModel().updateOne(
    { userId: person.id },
    { $set: { levels: { ...stored?.levels, ...levels } } },
    { upsert: true },
  );
  return choicesOf(person, config);
}

module.exports = {
  KNOWN,
  choicesOf,
  choose,
  choiceModel,
  redirectAllowed,
  cleanName,
  describeApp,
  durations,
  reachOf,
};
