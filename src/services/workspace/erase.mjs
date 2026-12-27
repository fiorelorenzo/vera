// Erasing a person from the workspace (`../../erasure`): their runs stop and their desktops close first, then their folders go, then the egress service forgets their socket and
// the addresses their runs reached.
import { failed, outcome } from "../../erasure/route.mjs";

/** What is still kept of them: their folders, and the egress service's logs, which forgetting again counts. */
export async function workspaceRemaining({ workspace, egress }, { userId }) {
  const files = (await workspace.holdsPerson(userId)) ? 1 : 0;
  if (!egress) return { files, "sandbox-logs": 0 };
  const again = await egress.forget({ userId });
  if (!again.ok) throw new Error(again.error);
  return { files, "sandbox-logs": again.removed ?? 0 };
}

/**
 * @param {{ workspace: { erasePerson: Function }, sandbox: { stopPerson: Function } | null, desktops?: { closePerson: Function } | null, egress: { forget: Function } | null }} deps
 * @param {{ userId: string }} person
 */
export async function eraseWorkspacePerson({ workspace, sandbox, desktops = null, egress }, { userId }) {
  await sandbox?.stopPerson(userId);
  let closed = 0;
  let open = null;
  try {
    closed = (await desktops?.closePerson(userId)) ?? 0;
  } catch (error) {
    // Their folders go all the same: only the desktops need Docker, and the erasure stays not done until they are gone.
    open = error.message;
  }
  const erased = closed + Number(await workspace.erasePerson(userId));
  const files = open === null ? outcome(erased) : failed(open, erased);
  if (!egress) return { files, "sandbox-logs": outcome(0) };
  const forgotten = await egress.forget({ userId });
  return { files, "sandbox-logs": forgotten.ok ? outcome(forgotten.removed ?? 0) : failed(forgotten.error) };
}
