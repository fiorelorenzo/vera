// A person's own key refused while working on their memories (docs/develop/servers/hindsight.md, "Who pays for memory work"): the work waits, nobody is at a chat to
// read why, so they are told by a push, once per provider until that key works again. What was told is kept in a file beside the cleanup's state, so a restart tells
// nobody twice.
import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { notificationsIn } from "../notify/notifications.mjs";
import { modelsPath } from "../../shared/push-path.mjs";
import { ownKeyTag } from "../../shared/push-tags.mjs";

/** Where who was told is kept, in the cleanup's directory: `<user id>|<provider id>`, a person's record that their erasure removes. */
export const toldFile = (dir) => join(dir, "own-key-told.json");

const read = (file) => {
  try {
    return new Set(JSON.parse(readFileSync(file, "utf8")).told);
  } catch {
    return new Set();
  }
};
const write = (file, told) => {
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(`${file}.tmp`, JSON.stringify({ told: [...told] }), { mode: 0o600 });
  renameSync(`${file}.tmp`, file);
};

/** How many records of what `userId` was told the directory `dir` keeps. */
export const toldCount = (dir, userId) => [...read(toldFile(dir))].filter((key) => key.startsWith(`${userId}|`)).length;

/** Removes them, and says how many there were. */
export function forgetTold(dir, userId) {
  const told = read(toldFile(dir));
  const theirs = [...told].filter((key) => key.startsWith(`${userId}|`));
  for (const key of theirs) told.delete(key);
  if (theirs.length > 0) write(toldFile(dir), told);
  return theirs.length;
}

/**
 * @param {object} deps
 * @param {string} deps.file - where who was told is kept (`toldFile`).
 * @param {() => import("../../tenant/tenant.mjs").Tenant} deps.tenant
 * @param {(payload: object, options: object) => Promise<unknown>} [deps.push] - `pushToEveryDevice`, loaded when first used.
 * @param {(entry: object) => void} [deps.log]
 */
export function createKeyNotice({ file, tenant: tenantNow, push, log = () => {} }) {
  const send = push ?? (async (payload, options) => (await import("../notify/librechat-say.mjs")).pushToEveryDevice(payload, options));
  return {
    /** `reason` is `auth` or `no_credit`. A push that fails is tried again at the next refusal. */
    async refused({ userId, provider, reason }) {
      const told = read(file);
      const key = `${userId}|${provider.id}`;
      if (told.has(key)) return;
      write(file, told.add(key));
      try {
        const tenant = tenantNow();
        const words = notificationsIn(tenant.locale?.default).ownKey({ reason, provider: provider.label ?? provider.id });
        await send({ ...words, path: modelsPath(), tag: ownKeyTag(provider.id) }, { userId, tenant });
      } catch (error) {
        const now = read(file);
        now.delete(key);
        write(file, now);
        log({ level: "warn", msg: "memory: the person could not be told their key was refused", error: error.message });
      }
    },
    /** The key works again: a later refusal is told again. */
    works({ userId, provider }) {
      const told = read(file);
      if (told.delete(`${userId}|${provider.id}`)) write(file, told);
    },
  };
}
