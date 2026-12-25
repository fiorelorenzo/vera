// Erasing a person from the workspace (`../../erasure`): their runs stop first, then their folders go, then the egress service forgets their socket and
// the addresses their runs reached.
import { failed, outcome } from "../../erasure/route.mjs";

/**
 * @param {{ workspace: { erasePerson: Function }, sandbox: { stopPerson: Function } | null, egress: { forget: Function } | null }} deps
 * @param {{ userId: string }} person
 */
export async function eraseWorkspacePerson({ workspace, sandbox, egress }, { userId }) {
  await sandbox?.stopPerson(userId);
  const files = outcome(Number(await workspace.erasePerson(userId)));
  if (!egress) return { files, "sandbox-logs": outcome(0) };
  const forgotten = await egress.forget({ userId });
  return { files, "sandbox-logs": forgotten.ok ? outcome(forgotten.removed ?? 0) : failed(forgotten.error) };
}
