// Erasing a person from the escalation service (`../../erasure`): the questions and password requests waiting for them, their handoffs and the notices not
// yet pushed. Only what carries their account id: an unstamped gate or notice is the owner's and is never matched.
import { readFileSync, readdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import { outcome } from "../../erasure/route.mjs";

/** The notices of one account that were not pushed yet (`notices.mjs`). */
function removeNotices(gatesDir, userId) {
  const dir = join(gatesDir, "notices");
  let names;
  try {
    names = readdirSync(dir);
  } catch (error) {
    if (error.code === "ENOENT") return 0;
    throw error;
  }
  let removed = 0;
  for (const name of names) {
    let notice = null;
    try {
      notice = JSON.parse(readFileSync(join(dir, name), "utf8"));
    } catch {
      continue;
    }
    if (notice?.userId !== userId) continue;
    rmSync(join(dir, name), { force: true });
    removed += 1;
  }
  return removed;
}

/**
 * @param {{ gates: { list: Function, remove: Function, dir: () => string }, secrets: { cancelFor: Function }, handoffs: { list: () => Array<{ profile: string, userId?: string }>, file: (profile: string) => string } }} deps
 * @param {{ userId: string }} person
 */
export async function eraseEscalationPerson({ gates, secrets, handoffs }, { userId }) {
  let count = secrets.cancelFor(userId);
  const listed = await gates.list({ userId });
  for (const gate of listed.gates) count += Number(await gates.remove(gate.id));
  count += removeNotices(gates.dir(), userId);
  // A record is one per profile: theirs goes, and with it the screen a socket of theirs would be served.
  for (const record of handoffs.list().filter((entry) => entry.userId === userId)) {
    rmSync(handoffs.file(record.profile), { force: true });
    count += 1;
  }
  return { questions: outcome(count) };
}
