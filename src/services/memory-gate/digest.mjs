// The weekly memory digest: once a week each person who has open questions about memories that contradict each other gets ONE push with how many, which opens
// the Memory page's Maintenance tab (`/memory?view=maintenance`). A person with no open question gets nothing: what the cleanup settled by itself asks nothing.
// An administrator's count includes the group archive's questions (never a second push), so a person is never woken twice.
//
// The count is the one the Maintenance tab shows: the open records of the archive (`listOpenConflicts`). An archive the person paused is left out, and so is
// everything when the tenant's `memory.cleanup.schedule` is `off`, which is the person turning the upkeep off.
//
// Its own weekly slot (09:00 in `locale.timezone`, else UTC, so a phone is not woken at the cleanup's 04:30), and its state beside the cleanup's, `digest.json` in the cleanup's
// directory: the slot that was last told. The slot is written BEFORE the pushes, so a restart in the middle of a pass tells nobody twice (a person whose push failed waits for next week).
// The words are the tenant's language (`services/notify/notifications.mjs`), the push the one every service sends (`pushToEveryDevice`, to the person's devices only).
import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { cleanupSettings, isDue } from "./cleanup-schedule.mjs";
import { listOpenConflicts } from "./conflicts.mjs";
import { bankFor, groupBank } from "../../tenant/memory-bank.mjs";
import { normalizeEmail, ownerEmail, roleOf } from "../../tenant/capabilities.mjs";
import { ownerUserIdOf } from "../../tenant/scope.mjs";
import { peopleOf } from "../../providers/usage-windows.mjs";
import { notificationsIn } from "../notify/notifications.mjs";
import { memoryMaintenancePath } from "../../shared/push-path.mjs";
import { memoryDigestTag } from "../../shared/push-tags.mjs";

/** The local time of the weekly slot. */
export const DIGEST_AT = "09:00";

/** The slot last told, from `digest.json` of `dir` (null before the first). */
export function readDigestState(dir) {
  try {
    const parsed = JSON.parse(readFileSync(join(dir, "digest.json"), "utf8"));
    return { lastSent: typeof parsed?.lastSent === "string" ? parsed.lastSent : null };
  } catch {
    return { lastSent: null };
  }
}

function writeDigestState(dir, state) {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const tmp = join(dir, `digest.json.${process.pid}.tmp`);
  writeFileSync(tmp, `${JSON.stringify(state)}\n`, { mode: 0o600 });
  renameSync(tmp, join(dir, "digest.json"));
}

/**
 * The people to tell: every person the inbox names with a user id, the owner by `access.ownerUserId`, and those who subscribed a device (`devices`). `admin` is the
 * role the Memory page uses to show the group archive's questions.
 *
 * @returns {{ userId: string | null, isOwner: boolean, admin: boolean }[]}
 */
export function peopleToTell(tenant, devices = []) {
  const owner = ownerEmail(tenant);
  const ownerId = ownerUserIdOf(tenant);
  return peopleOf(tenant, devices).map((p) => {
    const isOwner = (p.email !== null && p.email === owner) || (ownerId !== null && p.userId === ownerId);
    return { userId: p.userId, isOwner, admin: isOwner || roleOf(tenant, normalizeEmail(p.email)).kind === "admin" };
  });
}

/**
 * @param {{ dir: string, conflicts: ReturnType<import("./conflicts.mjs").createConflictStore>, pauses?: { isPaused: (bank: string) => boolean }, loadTenant: () => object,
 *   push?: (payload: object, options: object) => Promise<object>, devices?: () => Promise<object[]>|object[], now?: () => number, log?: (entry: object) => void }} options
 *   `dir` is the cleanup's directory; `push` is `pushToEveryDevice` and `devices` is `devicePeople` (loaded when first used, so a test never needs the push key).
 */
export function createDigest({ dir, conflicts, pauses = { isPaused: () => false }, loadTenant, push, devices, now = Date.now, log = () => {}, gone = () => false }) {
  const since = now();
  let tenant = loadTenant();
  let timer = null;
  let running = null;

  const send = push ?? (async (payload, options) => (await import("../notify/librechat-say.mjs")).pushToEveryDevice(payload, options));
  const listDevices = devices ?? (async () => (await import("../notify/librechat-say.mjs")).devicePeople());

  /** How many questions are open in an archive the person has not paused. */
  const openIn = (bank) => (bank === null || pauses.isPaused(bank) ? 0 : listOpenConflicts(conflicts, bank).length);

  /** The push for `person`, or null when neither of their archives has an open question. */
  function messageFor(person) {
    let mine = 0;
    try {
      mine = openIn(bankFor(tenant, { userId: person.userId, isOwner: person.isOwner }));
    } catch {
      // No personal memory server, or a user id that is no bank name: this person has no archive of their own.
    }
    const open = mine + (person.admin ? openIn(groupBank(tenant)) : 0);
    if (open === 0) return null;
    return { ...notificationsIn(tenant.locale?.default).memory({ open }), path: memoryMaintenancePath(), tag: memoryDigestTag() };
  }

  /** Tells every person who has something to hear, once each; resolves with how many were told. Not gated by the clock (the weekly look is `tick`). */
  async function tellEveryone() {
    let told = 0;
    for (const person of peopleToTell(tenant, await listDevices())) {
      const message = messageFor(person);
      if (message === null || gone(person.userId)) continue;
      try {
        await send(message, person.userId ? { userId: person.userId, tenant } : { tenant });
        told += 1;
      } catch (err) {
        log({ level: "warn", msg: "memory digest: a push failed", error: err.message });
      }
    }
    return told;
  }

  /** One look at the clock: when the weekly slot is due, tells everyone once. Resolves when that pass ends (at once when nothing was due). */
  async function tick() {
    if (running) return running;
    try {
      tenant = loadTenant();
    } catch (err) {
      log({ level: "warn", msg: "memory digest: the tenant file did not load, the last one that did is used", error: err.message });
    }
    const own = cleanupSettings(tenant);
    if (own.schedule === "off") return 0;
    const state = readDigestState(dir);
    const { due, slot } = isDue({ settings: { schedule: "weekly", at: DIGEST_AT, timezone: own.timezone }, now: now(), lastScheduled: state.lastSent ? Date.parse(state.lastSent) : null, since });
    if (!due) return 0;
    writeDigestState(dir, { lastSent: new Date(slot).toISOString() });
    running = tellEveryone()
      .then((told) => {
        log({ level: "info", msg: "memory digest sent", told });
        return told;
      })
      .finally(() => {
        running = null;
      });
    return running;
  }

  return {
    tick,
    startTimer(intervalMs) {
      timer = setInterval(() => tick().catch((err) => log({ level: "warn", msg: "memory digest: the weekly pass failed", error: err.message })), intervalMs);
      timer.unref?.();
    },
    async close() {
      clearInterval(timer);
      await running?.catch(() => {});
    },
  };
}
