/**
 * TENANT-ONLY. Never goes upstream: see docs/develop/fork.md.
 *
 * How often one person may invite, sending again included: a burst of 10, then 5 a minute, and 20 in any hour. Kept by each
 * head on its own; a restart starts anew.
 */
const BURST = 10;
const PER_MINUTE = 5;
const PER_HOUR = 20;
const HOUR_MS = 3_600_000;

/** Takes one of `key`'s invitations: 0 when allowed, else the seconds until one is. */
export type InviteLimit = (key: string) => number;

export function createInviteLimit(now: () => number = Date.now): InviteLimit {
  const seen = new Map<string, { tokens: number; at: number; sent: number[] }>();
  return (key) => {
    const time = now();
    const state = seen.get(key) ?? { tokens: BURST, at: time, sent: [] };
    state.tokens = Math.min(BURST, state.tokens + ((time - state.at) * PER_MINUTE) / 60_000);
    state.at = time;
    state.sent = state.sent.filter((each) => time - each < HOUR_MS);
    seen.set(key, state);
    const forBurst = state.tokens >= 1 ? 0 : ((1 - state.tokens) * 60_000) / PER_MINUTE;
    const forHour = state.sent.length < PER_HOUR ? 0 : state.sent[0] + HOUR_MS - time;
    const wait = Math.max(forBurst, forHour);
    if (wait > 0) {
      return Math.ceil(wait / 1000);
    }
    state.tokens -= 1;
    state.sent.push(time);
    return 0;
  };
}
