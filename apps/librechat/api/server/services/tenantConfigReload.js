/**
 * TENANT-ONLY. Never goes upstream: see docs/develop/fork.md.
 *
 * Takes a new `librechat.yaml` into the running head, so a connector added or a voice reworded in Settings works with no restart
 * (docs/develop/tenant-settings.md). Only a change that can be proven safe while turns run is taken: connectors added, voices
 * added or worded differently, and approval rules that only grow. Anything else is refused with the reason and the host
 * restarts the head, as before. A file that does not load never replaces the configuration the head has.
 *
 * The configuration and the approval rules of its voices are one object, published at once; a new connector is made
 * reachable only after that, so no call of it is ever judged by the old rules. A request keeps the configuration it read
 * when it began.
 */
const fs = require('node:fs');
const path = require('node:path');
const yaml = require('js-yaml');
const { createHash } = require('node:crypto');
const { isDeepStrictEqual } = require('node:util');

/** The configuration this head started with, or last took. */
let running = null;
let turn = Promise.resolve();

const configPath = () =>
  process.env.CONFIG_PATH || path.resolve(__dirname, '..', '..', '..', 'librechat.yaml');

const digestOf = (text) => createHash('sha256').update(text).digest('hex');

const read = () => yaml.load(fs.readFileSync(configPath(), 'utf8'));

/** Keeps what the head is starting with. Without it nothing is taken later. */
function remember() {
  try {
    running = read();
  } catch {
    running = null;
  }
}

const isRecord = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);

/** Whether everything `was` says is still said: every item of a list, every key of a map, a value as it was. */
function keeps(was, now) {
  if (Array.isArray(was)) {
    return (
      Array.isArray(now) && was.every((item) => now.some((each) => isDeepStrictEqual(item, each)))
    );
  }
  if (isRecord(was)) {
    return isRecord(now) && Object.keys(was).every((key) => keeps(was[key], now[key]));
  }
  return isDeepStrictEqual(was, now);
}

const without = (record, ...keys) =>
  Object.fromEntries(Object.entries(record ?? {}).filter(([key]) => !keys.includes(key)));

/**
 * Why `next` cannot be taken while the head runs on `was`, or null when it can.
 * @param {Record<string, any>} was
 * @param {Record<string, any>} next
 * @returns {string | null}
 */
function refusal(was, next) {
  const live = ['modelSpecs', 'mcpServers', 'endpoints', 'mcpSettings'];
  if (!isDeepStrictEqual(without(was, ...live), without(next, ...live))) {
    return 'a setting the head reads once, when it starts, changed';
  }
  const addresses = 'allowedAddresses';
  if (
    !isDeepStrictEqual(without(was.mcpSettings, addresses), without(next.mcpSettings, addresses)) ||
    !keeps(was.mcpSettings?.[addresses] ?? [], next.mcpSettings?.[addresses] ?? [])
  ) {
    return 'the connector settings changed';
  }
  for (const [name, server] of Object.entries(was.mcpServers ?? {})) {
    if (!isDeepStrictEqual(server, next.mcpServers?.[name])) {
      return `the connector "${name}" was changed or removed`;
    }
  }
  if (
    !isDeepStrictEqual(without(was.endpoints, 'agents'), without(next.endpoints, 'agents')) ||
    !isDeepStrictEqual(
      without(was.endpoints?.agents, 'toolApproval'),
      without(next.endpoints?.agents, 'toolApproval'),
    )
  ) {
    return 'the model providers or the agent limits changed';
  }
  /* A turn that runs keeps its rules and the next one reads these: a rule that went away would let a call it asked about run. */
  const rules = ['ask', 'deny', 'questions'];
  const before = was.endpoints?.agents?.toolApproval ?? {};
  const after = next.endpoints?.agents?.toolApproval ?? {};
  if (
    !isDeepStrictEqual(without(before, ...rules), without(after, ...rules)) ||
    rules.some((rule) => before[rule] !== undefined && !keeps(before[rule], after[rule]))
  ) {
    return 'an approval rule was taken away';
  }
  return null;
}

/** The head's own parts, required when used: see `requestTenant` in `tenantAccess.js`. */
const head = () => ({
  ...require('@librechat/api'),
  ...require('~/server/services/Config'),
  ...require('~/config'),
  ...require('~/server/services/teamConnectors'),
});

/** An app connector on this machine: a service of the product, which applying a change may have restarted. */
const isLocal = (config) =>
  /^https?:\/\/(127\.0\.0\.1|localhost|\[::1\])([:/]|$)/.test(config?.url ?? '');

/** What a connector says it offers, as it would be stored. */
const offered = (config) =>
  JSON.stringify([config?.toolFunctions, config?.serverInstructions, config?.capabilities]);

/** Lists every app connector's tools in the tool cache, which a load of the configuration empties. */
async function listTools({ getAppConfig, getMCPManager, mergeAppTools }) {
  const appConfig = await getAppConfig({ baseOnly: true });
  await mergeAppTools(
    (await getMCPManager().getAppToolFunctions()) || {},
    appConfig.availableTools || {},
  );
}

/**
 * Asks the local connectors `names` again for what they offer, since a restarted service may offer something else, and keeps
 * what changed. One that does not answer keeps what it had.
 */
async function relist(names, parts) {
  const { getAppConfig, getMCPServersRegistry } = parts;
  const appConfig = await getAppConfig({ baseOnly: true });
  const local = names.filter((name) => isLocal(appConfig.mcpConfig?.[name]));
  if (local.length === 0) {
    return;
  }
  const registry = getMCPServersRegistry();
  const held = await registry.getAllServerConfigs();
  await Promise.all(
    local.map(async (name) => {
      try {
        const now = await registry.inspectServerUpdate(name, appConfig.mcpConfig[name], 'CACHE');
        if (offered(now) !== offered(held[name])) {
          await registry.commitServerUpdate(name, now, 'CACHE');
        }
      } catch (error) {
        require('@librechat/data-schemas').logger.warn(
          `[tenantConfigReload] "${name}" was not listed again: ${error.message}`,
        );
      }
    }),
  );
  await listTools(parts);
}

/**
 * Makes the connectors `names` reachable, as a start does. The others' tools are listed first, so that a new one that answers
 * slowly keeps none of them away; one that does not answer is kept as a stub, to be tried again, as at a start.
 */
async function connect(names, parts) {
  await listTools(parts);
  if (names.length === 0) {
    return;
  }
  const { getAppConfig, getMCPServersRegistry, getMCPManager } = parts;
  const appConfig = await getAppConfig({ baseOnly: true });
  const registry = getMCPServersRegistry();
  registry.setYamlServerOptions(appConfig.mcpConfig);
  await Promise.all(
    names.map(async (name) => {
      try {
        await registry.addServer(name, appConfig.mcpConfig[name], 'CACHE');
      } catch {
        await registry.addServerStub(name, appConfig.mcpConfig[name], 'CACHE');
      }
    }),
  );
  await listTools(parts);
  await getMCPManager().connectAppServers();
}

/**
 * Takes the configuration file as it is now.
 * @param {string} digest the SHA-256 of the file the host rendered
 * @returns {Promise<{ applied: true, added: string[] } | { applied: false, invalid?: true, reason: string }>}
 */
async function apply(digest, parts) {
  let text;
  let next;
  try {
    text = fs.readFileSync(configPath(), 'utf8');
    next = yaml.load(text);
  } catch {
    return { applied: false, invalid: true, reason: 'the configuration file cannot be read' };
  }
  if (!isRecord(next)) {
    return { applied: false, invalid: true, reason: 'the configuration file is empty' };
  }
  if (digestOf(text) !== digest) {
    return { applied: false, reason: 'the head does not see the file that was rendered' };
  }
  if (running === null) {
    return { applied: false, reason: 'the head does not know what it started with' };
  }
  const deps = parts ?? head();
  if (isDeepStrictEqual(running, next)) {
    await relist(Object.keys(next.mcpServers ?? {}), deps);
    return { applied: true, added: [] };
  }
  /* Judged as valid before anything else: a refusal restarts the head, which must not be onto a file that does not load. */
  try {
    await deps.loadCustomConfig(false, { mode: 'reload' });
  } catch {
    return { applied: false, invalid: true, reason: 'the configuration does not load' };
  }
  const reason = refusal(running, next);
  if (reason !== null) {
    return { applied: false, reason };
  }
  const added = Object.keys(next.mcpServers ?? {}).filter(
    (name) => !Object.hasOwn(running.mcpServers ?? {}, name),
  );
  /* Before they are published: a turn that read its rules earlier asks before using one. */
  deps.noteLateServers(added);
  /* Before too: what a team was given under the name of one added now, left from before, reaches nobody. */
  await deps.dropStaleTeamConnectors(next.mcpServers, added);
  const report = await deps.reloadConfigCaches();
  if (report.loaded?.ok !== true) {
    return { applied: false, invalid: true, reason: 'the configuration does not load' };
  }
  /* A cache left as it was would go on answering with the rules of before. */
  if (!report.cleared) {
    return { applied: false, reason: 'the head could not drop the configuration it had cached' };
  }
  /* The load read the file again: what was judged must be what it read. */
  if (digestOf(fs.readFileSync(configPath(), 'utf8')) !== digest) {
    return { applied: false, reason: 'the configuration changed while it was being taken' };
  }
  await connect(added, deps);
  await relist(Object.keys(running.mcpServers ?? {}), deps);
  running = next;
  return { applied: true, added };
}

/** One at a time: two changes never publish over each other. */
function reload(digest, parts) {
  const result = turn.then(
    () => apply(digest, parts),
    () => apply(digest, parts),
  );
  turn = result.catch(() => {});
  return result;
}

module.exports = { remember, reload, refusal };
