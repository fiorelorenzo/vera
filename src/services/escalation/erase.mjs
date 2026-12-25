// Erasing a person from the escalation service (`../../erasure`): the questions and password requests waiting for them, their handoffs, the notices not yet
// pushed and the note that they were told a connector signed them out. Only what carries their account id: an unstamped gate or notice is the owner's and
// is never matched.
import { readFileSync, readdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import { outcome } from "../../erasure/route.mjs";
import { writeFileAtomic } from "../../secrets/vault.mjs";

/** The notes of `file` (`connection-route.mjs`: `{ told: ["<user id>|<server>"] }`), split into theirs and the rest. */
function signInNotes(file, userId) {
  let told = [];
  try {
    told = JSON.parse(readFileSync(file, "utf8")).told ?? [];
  } catch (error) {
    if (error.code !== "ENOENT") throw error;
  }
  const rest = told.filter((key) => !key.startsWith(`${userId}|`));
  return { rest, theirs: told.length - rest.length };
}

/** The notices of one account that were not pushed yet (`notices.mjs`), as file paths. */
function noticesOf(gatesDir, userId) {
  const dir = join(gatesDir, "notices");
  let names;
  try {
    names = readdirSync(dir);
  } catch (error) {
    if (error.code === "ENOENT") return [];
    throw error;
  }
  return names
    .map((name) => join(dir, name))
    .filter((path) => {
      try {
        return JSON.parse(readFileSync(path, "utf8"))?.userId === userId;
      } catch {
        return false;
      }
    });
}

/** What still waits for them: questions, password requests, notices and handoffs. */
export async function escalationRemaining({ gates, secrets, handoffs, signIns }, { userId }) {
  const listed = await gates.list({ userId });
  return { questions: secrets.waitingFor(userId).length + listed.gates.length + noticesOf(gates.dir(), userId).length + handoffs.list().filter((entry) => entry.userId === userId).length + signInNotes(signIns, userId).theirs };
}

/**
 * @param {{ gates: { list: Function, remove: Function, dir: () => string }, secrets: { cancelFor: Function }, handoffs: { list: () => Array<{ profile: string, userId?: string }>, file: (profile: string) => string }, signIns: string }} deps
 *   `signIns` is the connection route's state file
 * @param {{ userId: string }} person
 */
export async function eraseEscalationPerson({ gates, secrets, handoffs, signIns }, { userId }) {
  let count = secrets.cancelFor(userId);
  const notes = signInNotes(signIns, userId);
  if (notes.theirs > 0) {
    writeFileAtomic(signIns, JSON.stringify({ told: notes.rest }));
    count += notes.theirs;
  }
  const listed = await gates.list({ userId });
  for (const gate of listed.gates) count += Number(await gates.remove(gate.id));
  for (const notice of noticesOf(gates.dir(), userId)) {
    rmSync(notice, { force: true });
    count += 1;
  }
  // A record is one per profile: theirs goes, and with it the screen a socket of theirs would be served.
  for (const record of handoffs.list().filter((entry) => entry.userId === userId)) {
    rmSync(handoffs.file(record.profile), { force: true });
    count += 1;
  }
  return { questions: outcome(count) };
}
