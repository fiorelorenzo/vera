/**
 * TENANT-ONLY. Never goes upstream: see docs/develop/fork.md.
 *
 * The head's reader of the settings that change while it runs: the current view of a tenant (`{ revision, access }`), told of
 * a change, the last good one kept while the source is away. The host's half is `src/tenant/settings-reader.mjs`; which parts
 * of a tenant the head still takes from its start is listed in `docs/develop/tenant-settings.md`.
 *
 * Two sources:
 *   the installation's tenant  `VERA_ACCESS_FILE`, written by the render and by the apply of a change (`live/access.json`),
 *                              looked at on an ask at most ten times a second. In both settings sources: the file is written
 *                              with the configuration this head starts from, so it is never older than it.
 *   any other tenant           only with `VERA_SETTINGS_SOURCE=database`: its `verasettings` record, looked at every two
 *                              seconds from `start`
 */
const { readFileSync } = require('node:fs');

const FILE_LOOK_MS = 100;
const DATABASE_LOOK_MS = 2000;
/** `CURRENT` in `src/tenant/settings-reader.mjs`. */
const COLLECTION = 'verasettings';

const inDatabase = () => process.env.VERA_SETTINGS_SOURCE === 'database';

const listeners = new Set();
/** @param {(change: { tenantId: string, revision: string }) => void} listener */
function onChange(listener) {
  listeners.add(listener);
  return () => listeners.delete(listener);
}
const tell = (tenantId, view) => {
  for (const listener of listeners) {
    listener({ tenantId, revision: view.revision });
  }
};

const isView = (value) =>
  typeof value?.revision === 'string' &&
  value.access !== null &&
  typeof value.access === 'object' &&
  Array.isArray(value.access.roles);

/** The file as last read: what it said is kept while it cannot be read or does not parse. */
let file = { path: undefined, at: 0, text: null, view: null };

function fromFile(tenantId) {
  const path = process.env.VERA_ACCESS_FILE;
  if (!path) {
    return null;
  }
  const now = Date.now();
  if (file.path !== path) {
    file = { path, at: 0, text: null, view: null };
  }
  if (now - file.at >= FILE_LOOK_MS) {
    file.at = now;
    try {
      const text = readFileSync(path, 'utf8');
      if (text !== file.text) {
        const view = JSON.parse(text);
        if (isView(view)) {
          file.text = text;
          file.view = view;
          tell(view.tenantId, view);
        }
      }
    } catch {
      /* not there yet, or half written: the last good view stands */
    }
  }
  return file.view && file.view.tenantId === tenantId ? file.view : null;
}

/** The database's view of each tenant, by id. */
const held = new Map();
let timer = null;
let looking = null;

async function look(database) {
  const collection = database.collection(COLLECTION);
  const heads = await collection.find({}, { projection: { tenantId: 1, stamp: 1 } }).toArray();
  const there = new Set(heads.map((head) => head.tenantId));
  for (const tenantId of held.keys()) {
    if (!there.has(tenantId)) {
      held.delete(tenantId);
    }
  }
  for (const { tenantId, stamp } of heads) {
    if (held.get(tenantId)?.stamp === stamp) {
      continue;
    }
    const doc = await collection.findOne({ tenantId });
    const view = { revision: doc?.revision, access: doc?.view?.access, stamp };
    if (isView(view)) {
      held.set(tenantId, view);
      tell(tenantId, view);
    }
  }
}

/**
 * Looks once and then keeps looking; nothing to do with the file source.
 * @param {{ db: () => import('mongodb').Db, everyMs?: number }} options
 */
async function start({ db, everyMs = DATABASE_LOOK_MS }) {
  if (!inDatabase() || timer) {
    return;
  }
  const refresh = () => {
    looking ??= look(db())
      .catch((error) => {
        /** Required here: see `requestTenant` in `tenantAccess.js`. */
        const { logger } = require('@librechat/data-schemas');
        logger.warn(`[tenantSettings] the settings could not be read: ${error.message}`);
      })
      .finally(() => {
        looking = null;
      });
    return looking;
  };
  timer = setInterval(refresh, everyMs);
  timer.unref?.();
  await refresh();
}

function stop() {
  clearInterval(timer);
  timer = null;
  looking = null;
  held.clear();
  file = { path: undefined, at: 0, text: null, view: null };
}

/**
 * The current view of `tenantId`, or null when its source has given none.
 * @param {string | undefined} tenantId
 */
function current(tenantId) {
  if (tenantId === process.env.VERA_TENANT_ID) {
    return fromFile(tenantId);
  }
  return inDatabase() ? (held.get(tenantId) ?? null) : null;
}

module.exports = { current, onChange, start, stop, inDatabase };
