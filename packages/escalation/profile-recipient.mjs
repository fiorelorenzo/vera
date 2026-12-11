// Whose a browser profile is, for the two requests that start in the browser guard and carry no identity: a bot-challenge
// handoff (`/browser-gate/challenge`) and a password request (`/browser-gate/secret/request`). The shim runs in the head's
// container and names only the debugging port; the profile it resolves to is the mount's, the mount's `owner` is an email,
// and the person's id is the one an inbox sender or `access.ownerUserId` ties to that email (`scope.mjs`). A profile with no
// owner, or an owner whose id is unknown, answers `{ ok: false }`: the request is refused, never sent to whoever happens to
// be the owner.
import { serverOwner, userIdOfEmail } from "@assistant/core/scope.mjs";
import { mountOfProfile } from "../browser-guard/profile-mount.mjs";

/** @returns {{ ok: true, userId: string } | { ok: false, reason: string }} */
export function profileRecipient(tenant, profile) {
  const mount = mountOfProfile(tenant, profile);
  const email = mount ? serverOwner(tenant, mount) : null;
  if (!email) return { ok: false, reason: `profile ${profile} has no owner, so nobody can be asked about it` };
  const userId = userIdOfEmail(tenant, email);
  if (!userId) return { ok: false, reason: `profile ${profile} belongs to a user the installation has no id for: name them in inbox.senders (with their email) or set access.ownerUserId` };
  return { ok: true, userId };
}
