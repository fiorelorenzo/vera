// Who gets a notification, and when: the routing half of the assistant's Web Push.
//
// The rule is Slack's. A phone that buzzes while you are typing on the desktop is noise, so
// the phone is the second wave, not the first:
//
//   1. Someone is looking at the chat right now (a device that reported it is focused and was
//      touched in the last minute): its own page already shows the message and a toast, so no
//      system notification goes anywhere yet.
//   2. If that device is a desktop, the phone hears about it only after `mobileDelayMs`, and
//      only if by then nobody is looking any more. Reading it on the desktop is the cancel.
//   3. If that device is the phone itself, nothing else is notified at all.
//   4. Nobody is looking: every subscribed device is notified at once. A desktop that is idle
//      means he is away from it, so waiting before the phone would only add delay.
//
// "Looking" comes from the presence heartbeat each open page posts (`/api/tenant/presence`,
// written by the api container into `presence.json` beside the subscriptions). A record
// expires by itself (`ACTIVE_TTL_MS`): a page that was killed cannot say it stopped, so an
// old `active: true` must never keep the phone silent. With no presence data at all (an old
// client, an unreadable file) nobody counts as looking and every device is notified, which is
// the behaviour before this file existed and the safe way to fail.
//
// Pure functions only: the sender (`librechat-say.mjs`) owns the I/O.

/** A heartbeat is posted every 30s while a page is active; two missed beats end it. */
export const ACTIVE_TTL_MS = 75_000;

/** How long the phone waits behind an active desktop. Slack's own default is two minutes. */
export const DEFAULT_MOBILE_DELAY_MS = 120_000;

const MOBILE_UA = /Android|iPhone|iPad|iPod|Mobile/i;

/** The device class of a subscription: what the page declared when it subscribed, else a
 * guess from the user agent (which cannot see an iPad that presents itself as a Mac). */
export function deviceKind(subscription) {
  if (subscription?.kind === "mobile" || subscription?.kind === "desktop") return subscription.kind;
  return MOBILE_UA.test(subscription?.userAgent ?? "") ? "mobile" : "desktop";
}

/** Devices whose last heartbeat says active and is still fresh. `presence` is the parsed
 * `presence.json`: `{ [deviceId]: { kind, active, at } }`. */
export function activeDevices(presence, now) {
  return Object.entries(presence ?? {})
    .filter(([, p]) => p?.active === true && Number.isFinite(p.at) && now - p.at <= ACTIVE_TTL_MS)
    .map(([deviceId, p]) => ({ deviceId, kind: p.kind === "mobile" ? "mobile" : "desktop" }));
}

/**
 * @param {{ subscriptions: object[], presence: object, now: number, mobileDelayMs?: number }} input
 * @returns {{ now: object[], later: object[], delayMs: number, reason: string }}
 *   `now` is notified immediately; `later` only if `shouldEscalate` still says yes after
 *   `delayMs`.
 */
export function planPush({ subscriptions, presence, now, mobileDelayMs = DEFAULT_MOBILE_DELAY_MS }) {
  const active = activeDevices(presence, now);
  if (active.length === 0) {
    return { now: subscriptions, later: [], delayMs: 0, reason: "nobody active: all devices" };
  }
  if (active.some((d) => d.kind === "mobile")) {
    return { now: [], later: [], delayMs: 0, reason: "active on mobile: page shows it" };
  }
  const mobile = subscriptions.filter((s) => deviceKind(s) === "mobile");
  return {
    now: [],
    later: mobile,
    delayMs: mobile.length ? mobileDelayMs : 0,
    reason: "active on desktop: page shows it, mobile after the delay if he leaves",
  };
}

/** The second wave goes out only if, when it is due, nobody is looking at the chat. */
export function shouldEscalate(presence, now) {
  return activeDevices(presence, now).length === 0;
}
