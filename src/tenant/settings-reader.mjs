// The one way a running process reads the settings of the tenant it serves: the current ones, their revision, told when they
// change, and the last good ones while their source is away or half written. Two sources, one shape:
//
//   fileSettings(dir)         the tenant folder, the source of an installation at home (in both settings sources: with the database one the folder follows
//                             it, `../services/settings/database-store.mjs`). Read on every ask and checked against the schema once per content.
//   databaseSettings({ db })  the database's current revision of each tenant asked for, looked at every few seconds (`start`): what a
//                             process with no folder reads, for as many tenants as it serves.
//
// The head has a copy of its own for the part it reads (`apps/librechat/api/server/services/tenantSettings.js`).
// A value a reader answers is shared between its callers and is read only.
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { parseTenantText } from "./tenant.mjs";

/** The collections of the database store: the current revision of each tenant, one record per change, the files' bytes. */
export const CURRENT = "verasettings";
export const REVISIONS = "verasettingsrevisions";
export const FILES = "verasettingsfiles";

/** A stored file's bytes: the driver answers a `Binary`, whose `buffer` holds them; a `Buffer` of Node's is already them. */
export const bytesOf = (value) => (Buffer.isBuffer(value) ? value : Buffer.from(value.buffer));

function listeners() {
  const all = new Set();
  return {
    subscribe(listener) {
      all.add(listener);
      return () => all.delete(listener);
    },
    tell(change) {
      for (const listener of all) listener(change);
    },
  };
}

/**
 * @param {string | (() => string)} dir the tenant folder
 * @returns {{ current(): object | null, revision(): string | null, subscribe(listener: (change: { revision: string, tenant: object }) => void): () => boolean }}
 *   `current` reads the file as it is now; null until a copy has loaded
 */
export function fileSettings(dir) {
  const told = listeners();
  let text = null;
  let tenant = null;
  let revision = null;
  function current() {
    try {
      const file = join(typeof dir === "function" ? dir() : dir, "tenant.yaml");
      const now = readFileSync(file, "utf8");
      if (now !== text) {
        const parsed = parseTenantText(now, file);
        text = now;
        tenant = parsed;
        revision = createHash("sha1").update(now).digest("hex");
        told.tell({ revision, tenant });
      }
    } catch {
      // No tenant configured, or the file is mid-edit: the last copy that loaded stands.
    }
    return tenant;
  }
  return { current, revision: () => (current(), revision), subscribe: told.subscribe };
}

/**
 * @param {{ db: (tenantId: string) => Promise<{ collection(name: string): object }>, tenants: string[], everyMs?: number }} options
 *   `db` answers the tenant's own view of the database (`tenantDb`); `tenants` are the ones read from the start, and any other
 *   asked for is read from the next look
 */
export function databaseSettings({ db, tenants, everyMs = 2000 }) {
  const told = listeners();
  const wanted = new Set(tenants);
  const held = new Map();
  let timer = null;
  let looking = null;

  async function look(tenantId) {
    const database = await db(tenantId);
    const head = await database.collection(CURRENT).findOne({}, { projection: { revision: 1 } });
    if (!head || held.get(tenantId)?.revision === head.revision) return;
    const doc = await database.collection(REVISIONS).findOne({ id: head.revision });
    const sha = doc?.tree.find((each) => each.path === "tenant.yaml")?.sha;
    if (!sha) return;
    const { bytes } = await database.collection(FILES).findOne({ sha });
    const tenant = parseTenantText(bytesOf(bytes).toString("utf8"));
    held.set(tenantId, { revision: head.revision, tenant });
    told.tell({ tenantId, revision: head.revision, tenant });
  }

  /** One look at every tenant asked for. A tenant whose look fails keeps what it had. */
  function refresh() {
    looking ??= Promise.all([...wanted].map((tenantId) => look(tenantId).catch(() => {}))).finally(() => {
      looking = null;
    });
    return looking;
  }

  return {
    current(tenantId) {
      wanted.add(tenantId);
      return held.get(tenantId)?.tenant ?? null;
    },
    revision: (tenantId) => held.get(tenantId)?.revision ?? null,
    subscribe: told.subscribe,
    refresh,
    async start() {
      await refresh();
      timer ??= setInterval(refresh, everyMs);
      timer.unref();
    },
    stop() {
      clearInterval(timer);
      timer = null;
    },
  };
}
