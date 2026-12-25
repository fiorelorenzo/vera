// Erasing a person from the projects service (`../../erasure`). It runs before the head deletes their records, because the head's chat projects are what says
// which repositories are theirs and which of those colleagues read.
//
// A project of theirs that nobody else reads goes, pages and every version. A shared one stays (the head passes its record to the owner): its history, like
// that of any project they edited, is rewritten without their address or account id. Their frame for new projects goes.
import { outcome } from "../../erasure/route.mjs";
import { replacerOf } from "../../erasure/forget.mjs";

/**
 * @param {{ records: { list: Function }, store: { ids: Function, destroy: Function, forget: Function }, proposals: { destroy: Function, forgetPerson: Function }, pass?: { forget: Function } | null, chatsOf: (userId: string) => Promise<string[]> }} deps
 * @param {{ userId: string, email: string, opaque: string }} person
 */
export async function eraseProjectsPerson({ records, store, proposals, pass, chatsOf }, person) {
  const theirs = (await records.list(person.userId)).filter((record) => record.userId === person.userId);
  let removed = 0;
  let passedOn = 0;
  for (const id of [...theirs.filter((record) => !record.shared).map((record) => record.id), `frame-${person.userId}`]) {
    if (await store.destroy(id)) removed += 1;
    proposals.destroy(id);
  }
  passedOn = theirs.filter((record) => record.shared).length;
  const replace = replacerOf(person);
  for (const id of store.ids()) if (await store.forget(id, replace)) removed += 1;
  removed += proposals.forgetPerson(person);
  if (pass) removed += pass.forget(await chatsOf(person.userId));
  return { projects: outcome(removed, passedOn) };
}
