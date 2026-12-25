// Erasing a person from the projects service (`../../erasure`). It runs before the head deletes their records, because the head's chat projects are what says
// which repositories are theirs and which of those colleagues read.
//
// A project of theirs that was never shared goes, pages and every version. One that was ever shared stays (the head passes its record to the owner). In every
// project that stays, only the author of the versions they made is replaced: what anyone wrote, them included, stays as written. Their frame for new
// projects goes.
import { outcome } from "../../erasure/route.mjs";

/** The repositories that are theirs alone, and how many of theirs pass on. */
async function theirsOf(records, person) {
  const theirs = (await records.list(person.userId)).filter((record) => record.userId === person.userId);
  return { alone: [...theirs.filter((record) => !record.everShared).map((record) => record.id), `frame-${person.userId}`], passedOn: theirs.filter((record) => record.everShared).length };
}

/**
 * @param {{ records: { list: Function }, store: { ids: Function, destroy: Function, forgetAuthor: Function }, proposals: { destroy: Function, forgetPerson: Function }, pass?: { forget: Function } | null, chatsOf: (userId: string) => Promise<string[]> }} deps
 * @param {{ userId: string, addresses: string[], opaque: string }} person
 */
export async function eraseProjectsPerson({ records, store, proposals, pass, chatsOf }, person) {
  const { alone, passedOn } = await theirsOf(records, person);
  let removed = 0;
  for (const id of alone) {
    if (await store.destroy(id)) removed += 1;
    proposals.destroy(id);
  }
  for (const id of store.ids()) if (await store.forgetAuthor(id, person)) removed += 1;
  removed += proposals.forgetPerson(person);
  if (pass) removed += pass.forget(await chatsOf(person.userId));
  return { projects: outcome(removed, passedOn) };
}

/** What is still theirs here: repositories of theirs alone, versions naming them, proposals and notes of their chats. */
export async function projectsRemaining({ records, store, proposals, pass, chatsOf }, person) {
  const { alone } = await theirsOf(records, person);
  const here = new Set(store.ids());
  let count = alone.filter((id) => here.has(id)).length;
  for (const id of here) count += await store.authored(id, person);
  count += proposals.countOf(person);
  if (pass) count += pass.countOf(await chatsOf(person.userId));
  return { projects: count };
}
