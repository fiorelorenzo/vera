// What one member may take of what everybody shares: restarts of the head (a change of a connector of their own applies with one), and the few slots the
// installation has for messengers, Google accounts and browsers. Administrators are not held to the hourly count or to the slots of one person.
import { normalizeEmail, ownerEmail, rolesOf } from "../../tenant/capabilities.mjs";
import { BROWSERS_PER_MEMBER, GOOGLE_ACCOUNTS, GOOGLE_PER_MEMBER, WHATSAPP_ACCOUNTS, hostedOf } from "../../tenant/hosted-servers.mjs";
import { ChangeError } from "./changes.mjs";

/** How many times an hour a member may change their own connectors in a way that restarts the head. */
export const OWN_CHANGES_PER_HOUR = 6;
const HOUR_MS = 3_600_000;

export const isAdministrator = (tenant, email) => rolesOf(tenant, email).kind === "admin";

/** A refusal of a limit: `code` is what the head words in the person's language, `reason` the administrator to ask, when the person is not one. */
function refusal(message, code, status, extra = {}) {
  return Object.assign(new ChangeError(message, { code, status }), extra);
}

/** The refusal of a slot the whole installation has used up, naming who to ask. */
function full(tenant, email, what, code) {
  const admin = isAdministrator(tenant, email) ? null : ownerEmail(tenant);
  return refusal(`${what} of this installation are in use: ${admin ? `ask your administrator (${admin})` : "remove one first"}.`, code, 422, admin ? { reason: admin } : {});
}

const ownedBy = (servers, email) => (servers ?? []).filter((server) => normalizeEmail(server.owner) === normalizeEmail(email));

/** Whether the change adds or removes a connector (a browser's included) of `email`'s own, from whichever page it is made. */
export function changesOwnConnectors(before, after, email) {
  const was = ownedBy(before?.servers, email).map((server) => server.name);
  const now = ownedBy(after?.servers, email).map((server) => server.name);
  return was.length !== now.length || was.some((name) => !now.includes(name));
}

/** Refuses a WhatsApp number when the installation's are all in use (they share one container's memory), whoever asks. */
export function assertWhatsappRoom(tenant, email) {
  if (hostedOf(tenant, "openwa").length >= WHATSAPP_ACCOUNTS) throw full(tenant, email, `All ${WHATSAPP_ACCOUNTS} WhatsApp numbers`, "whatsapp_full");
}

/** Refuses a Google account of `email`'s own past their two, or past the installation's ports. */
export function assertGoogleRoom(tenant, email) {
  const accounts = hostedOf(tenant, "google-workspace");
  if (!isAdministrator(tenant, email) && ownedBy(accounts, email).length >= GOOGLE_PER_MEMBER) throw refusal(`You have ${GOOGLE_PER_MEMBER} Google accounts here, which is the most for each person.`, "google_yours", 422);
  if (accounts.length >= GOOGLE_ACCOUNTS) throw full(tenant, email, `All ${GOOGLE_ACCOUNTS} Google accounts`, "google_full");
}

/** Refuses a member their own browser past three. `held` is how many profiles they have. */
export function assertBrowserRoom(tenant, email, held) {
  if (!isAdministrator(tenant, email) && held >= BROWSERS_PER_MEMBER) throw refusal(`You have ${BROWSERS_PER_MEMBER} browsers here, which is the most for each person.`, "browsers_yours", 422);
}

/** The hourly count of each member's own changes, held in memory: a restart of the service starts it again. */
export function createOwnChangeCount({ now = () => Date.now() } = {}) {
  const at = new Map();
  const recent = (email) => {
    const list = (at.get(normalizeEmail(email)) ?? []).filter((time) => now() - time < HOUR_MS);
    at.set(normalizeEmail(email), list);
    return list;
  };
  return {
    /** Throws when `email` has made as many as an hour allows. */
    assertRoom(tenant, email) {
      if (isAdministrator(tenant, email)) return;
      const list = recent(email);
      if (list.length < OWN_CHANGES_PER_HOUR) return;
      const resetAt = new Date(list[0] + HOUR_MS).toISOString();
      throw refusal(`You have changed your connections ${OWN_CHANGES_PER_HOUR} times in the last hour. Try again after ${resetAt.slice(11, 16)} UTC.`, "too_many_changes", 429, { resetAt });
    },
    record(email) {
      recent(email).push(now());
    },
  };
}
