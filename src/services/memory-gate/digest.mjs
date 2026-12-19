// The weekly memory digest: once a week each person who has open questions about memories that contradict each other, or memories the cleanup set aside by itself
// in the last week, gets ONE push with the counts, which opens the Memory page's Maintenance tab (`/memory?view=maintenance`). A person with nothing of either gets nothing.
// An administrator's push carries the group archive's counts as a second sentence of the same push (never a second push), so a person is never woken twice.
//
// The counts are the ones the Maintenance tab shows: the open records of the archive (`listOpenConflicts`) and what was settled without the person in the last seven days
// (`listSettledConflicts`, the cleanup's own settlements and a voice's corrections). An archive the person paused is left out, and so is everything when the tenant's
// `memory.cleanup.schedule` is `off`, which is the person turning the upkeep off.
//
// Its own weekly slot (09:00 in `locale.timezone`, else UTC, so a phone is not woken at the cleanup's 04:30), and its state beside the cleanup's, `digest.json` in the cleanup's
// directory: the slot that was last told. The slot is written BEFORE the pushes, so a restart in the middle of a pass tells nobody twice (a person whose push failed waits for next week).
// The words are the tenant's language (`chatStrings(locale).memoryDigest`), the push the one every service sends (`pushToEveryDevice`, to the person's devices only).
import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { cleanupSettings, isDue } from "./cleanup-schedule.mjs";
import { listOpenConflicts, listSettledConflicts } from "./conflicts.mjs";
import { bankFor, groupBank } from "../../tenant/memory-bank.mjs";
import { normalizeEmail, ownerEmail, roleOf } from "../../tenant/capabilities.mjs";
import { ownerUserIdOf } from "../../tenant/scope.mjs";
import { peopleOf } from "../../providers/usage-windows.mjs";
import { chatStrings } from "../../render/chat-strings.mjs";
import { memoryMaintenancePath } from "../../shared/push-path.mjs";
import { memoryDigestTag } from "../../shared/push-tags.mjs";

/** The local time of the weekly slot. */
export const DIGEST_AT = "09:00";
/** What counts as "automatic changes of the last week": the window the Maintenance tab lists. */
export const CHANGES_WINDOW_MS = 7 * 86_400_000;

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
 * The people to tell: every person the inbox names with a user id, and the owner by `access.ownerUserId` when the inbox does not name them. `admin` is the role the
 * Memory page uses to show the group archive's questions.
 *
 * @returns {{ userId: string | null, isOwner: boolean, admin: boolean }[]}
 */
export function peopleToTell(tenant) {
  const owner = ownerEmail(tenant);
  const ownerId = ownerUserIdOf(tenant);
  const people = peopleOf(tenant).map((p) => ({ userId: p.userId, email: p.email }));
  if (ownerId && !people.some((p) => p.userId === ownerId)) people.push({ userId: ownerId, email: owner });
  return people.map((p) => {
    const isOwner = (p.email !== null && p.email === owner) || (ownerId !== null && p.userId === ownerId);
    return { userId: p.userId, isOwner, admin: isOwner || roleOf(tenant, normalizeEmail(p.email)).kind === "admin" };
  });
}

/**
 * @param {{ dir: string, conflicts: ReturnType<import("./conflicts.mjs").createConflictStore>, pauses?: { isPaused: (bank: string) => boolean }, loadTenant: () => object,
 *   push?: (payload: object, options: object) => Promise<object>, now?: () => number, log?: (entry: object) => void }} options
 *   `dir` is the cleanup's directory; `push` is `pushToEveryDevice` (loaded when first used, so a test never needs the push key).
 */
export function createDigest({ dir, conflicts, pauses = { isPaused: () => false }, loadTenant, push, now = Date.now, log = () => {} }) {
  const since = now();
  let tenant = loadTenant();
  let timer = null;
  let running = null;

  const send = push ?? (async (payload, options) => (await import("../notify/librechat-say.mjs")).pushToEveryDevice(payload, options));

  /** `{ open, changes }` of an archive the person has not paused. */
  function countsOf(bank) {
    if (bank === null || pauses.isPaused(bank)) return { open: 0, changes: 0 };
    const sinceIso = new Date(now() - CHANGES_WINDOW_MS).toISOString();
    return { open: listOpenConflicts(conflicts, bank).length, changes: listSettledConflicts(conflicts, bank, { since: sinceIso }).length };
  }

  /** The push for `person`, or null when neither of their archives has anything to say. */
  function messageFor(person) {
    let mine = { open: 0, changes: 0 };
    try {
      mine = countsOf(bankFor(tenant, { userId: person.userId, isOwner: person.isOwner }));
    } catch {
      // No personal memory server, or a user id that is no bank name: this person has no archive of their own.
    }
    const group = person.admin ? countsOf(groupBank(tenant)) : { open: 0, changes: 0 };
    const words = chatStrings(tenant.locale?.default).memoryDigest;
    const mineItems = words.items(mine);
    const groupItems = words.items(group);
    if (mineItems.length === 0 && groupItems.length === 0) return null;
    return {
      from: words.title(tenant.persona?.name ?? chatStrings(tenant.locale?.default).pushTitle),
      text: words.body(mineItems, groupItems),
      path: memoryMaintenancePath(),
      tag: memoryDigestTag(),
    };
  }

  /** Tells every person who has something to hear, once each; resolves with how many were told. Not gated by the clock (the weekly look is `tick`). */
  async function tellEveryone() {
    let told = 0;
    for (const person of peopleToTell(tenant)) {
      const message = messageFor(person);
      if (message === null) continue;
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
