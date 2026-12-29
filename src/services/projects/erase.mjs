// Erasing a person from the projects service (`../../erasure`). It runs before the head deletes their records, because the head's chat projects are what says
// which repositories are theirs and which of those colleagues read.
//
// A project of theirs that was never shared goes, pages and every version. One that was ever shared stays (the head passes its record to the owner), and one
// somebody else wrote a version of was shared, whether or not anything still says so. In every project that stays, only the author of the versions they made
// is replaced: what anyone wrote, them included, stays as written. Their frame for new projects goes.
import { outcome } from "../../erasure/route.mjs";

/** The repositories that are theirs alone, and how many of theirs pass on. One that others wrote in is remembered as shared, for the head to pass on. */
async function theirsOf({ records, store }, person) {
  const theirs = (await records.list(person.userId)).filter((record) => record.userId === person.userId && !record.teamId);
  const written = [];
  const alone = [];
  for (const record of theirs.filter((each) => !each.everShared)) ((await store.writtenByOthers(record.id, person)) ? written : alone).push(record.id);
  if (written.length > 0) await records.rememberShared(written);
  /* A team's, with nobody else left to run it: it goes with them, as the head removes its record. */
  const dying = await records.diesWith(person.userId);
  return { alone: [...alone, ...dying, `frame-${person.userId}`], passedOn: theirs.length - alone.length };
}

/** The repositories of `store` that hold versions of this person's and of nobody else. */
async function onlyTheirs(store, person) {
  const found = [];
  for (const id of store.ids()) if ((await store.authored(id, person)) > 0 && !(await store.writtenByOthers(id, person))) found.push(id);
  return found;
}

/**
 * @param {{ records: { list: Function, rememberShared: Function }, store: { ids: Function, destroy: Function, forgetAuthor: Function, writtenByOthers: Function }, proposals: { destroy: Function, forgetPerson: Function }, pass?: { forget: Function } | null, chatsOf: (userId: string) => Promise<string[]> }} deps
 * @param {{ userId: string, addresses: string[], opaque: string }} person
 */
export async function eraseProjectsPerson({ records, store, proposals, removed: aside, pass, chatsOf }, person) {
  const { alone, passedOn } = await theirsOf({ records, store }, person);
  let removed = 0;
  for (const id of alone) {
    if (await store.destroy(id)) removed += 1;
    proposals.destroy(id);
  }
  for (const id of store.ids()) if (await store.forgetAuthor(id, person)) removed += 1;
  removed += proposals.forgetPerson(person);
  // A folder set aside has no record to say whose it was (`removed.mjs`): one only they wrote in goes now, the others lose their name.
  if (aside) {
    for (const id of await onlyTheirs(aside.store, person)) {
      await aside.destroy(id);
      removed += 1;
    }
    for (const id of aside.store.ids()) if (await aside.store.forgetAuthor(id, person)) removed += 1;
    removed += aside.proposals.forgetPerson(person);
  }
  if (pass) removed += pass.forget(await chatsOf(person.userId));
  return { projects: outcome(removed, passedOn) };
}

/** What is still theirs here: repositories of theirs alone, versions naming them, proposals and notes of their chats. */
export async function projectsRemaining({ records, store, proposals, removed: aside, pass, chatsOf }, person) {
  const { alone } = await theirsOf({ records, store }, person);
  const here = new Set(store.ids());
  let count = alone.filter((id) => here.has(id)).length;
  for (const id of here) count += await store.authored(id, person);
  count += proposals.countOf(person);
  if (aside) {
    for (const id of aside.store.ids()) count += await aside.store.authored(id, person);
    count += aside.proposals.countOf(person);
  }
  if (pass) count += pass.countOf(await chatsOf(person.userId));
  return { projects: count };
}
