const DAY_MS = 24 * 60 * 60 * 1000;

export type Lifetime = {
  /** When it deletes itself (ms since the epoch). */
  expiresAtMs: number;
  /** Whole days left before it is deleted, never below 0 (0 means it goes today). */
  daysLeft: number;
  /** In the last days of its life the list shows the date in amber. */
  warn: boolean;
};

/**
 * Where an artifact is in its life (LOR-877), or `null` when it never expires. It deletes itself at `expiresAt`; an artifact filed
 * before that field existed has none, and goes `retentionDays` after `createdAt`. The list turns the date amber from `noticeDays`
 * of those days on, which is the last `retentionDays - noticeDays` days. Pure, so a test fixes the clock.
 */
export function lifetimeOf(
  { createdAt, expiresAt }: { createdAt: string; expiresAt?: string | null },
  { retentionDays, noticeDays }: { retentionDays: number; noticeDays: number },
  now: number = Date.now(),
): Lifetime | null {
  if (expiresAt === null) {
    return null;
  }
  const given = expiresAt === undefined ? NaN : Date.parse(expiresAt);
  const expiresAtMs = Number.isFinite(given)
    ? given
    : Date.parse(createdAt) + retentionDays * DAY_MS;
  const daysLeft = Math.max(0, Math.ceil((expiresAtMs - now) / DAY_MS));
  return { expiresAtMs, daysLeft, warn: daysLeft <= retentionDays - noticeDays };
}
