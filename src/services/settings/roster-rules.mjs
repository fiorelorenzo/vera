// What one person may do to another's place in the tenant file, by what each of them holds. Settings asks these under its lock, against the file as it is, and the
// access sheet writes their answers down (`src/tenant/access-sheet.mjs`).
import { accessOf, normalizeEmail, rosteredEmails } from "../../tenant/capabilities.mjs";

/**
 * What a change gives somebody that `actorHolds` does not: capabilities that reach people through a role or a new roster entry. For each person who matters, everyone
 * named in a role (before or after), the owner, and a person in no role (the `member` defaults), what they hold after minus
 * what they hold before, minus what the actor holds.
 */
export function grantedBeyond(before, after, actorHolds) {
  const people = new Set(["", "nobody-in-particular@example.invalid"]);
  for (const tenant of [before, after]) {
    for (const email of rosteredEmails(tenant)) people.add(email);
    if (tenant.access?.owner) people.add(tenant.access.owner);
  }
  const beyond = new Set();
  for (const email of people) {
    const was = accessOf(before, email).grants;
    for (const cap of accessOf(after, email).grants) if (!was.has(cap) && !actorHolds(cap)) beyond.add(cap);
  }
  return [...beyond];
}

/** Why `actor` may not end the access of `email` (normalized), or null. That the actor may manage users at all is asked before this. */
export function endRefusal(tenant, actor, email) {
  if (email === (normalizeEmail(tenant.access?.owner) || null)) return "the owner's access cannot be ended";
  if (email === normalizeEmail(actor)) return "you cannot end your own access";
  const mine = accessOf(tenant, actor);
  if (mine.kind !== "admin") {
    const theirs = accessOf(tenant, email);
    if (theirs.kind === "admin" || [...theirs.grants].some((capability) => !mine.grants.has(capability))) return "this person holds more than you do: only someone who holds as much ends their access";
  }
  return null;
}
