// What a service tells a person and asks nothing about: a file beside the gates, written by whoever has something to tell (Vera Code, for a card
// it filed) and pushed by this service, which holds the push channel. A notice is told once and gone; one nobody's device took is tried again
// until it is a day old.
import { randomUUID } from "node:crypto";
import { mkdirSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { ownedBy } from "../../tenant/scope.mjs";

const DIR = "notices";
const KEPT_MS = 24 * 3600_000;

/** @param {string} gatesDir - the gate store's own directory. @param {{ userId: string, title: string, text: string }} notice - the two words of its notification */
export function leaveNotice(gatesDir, { userId, title, text }, now = Date.now) {
  const dir = join(gatesDir, DIR);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const path = join(dir, `${randomUUID()}.json`);
  writeFileSync(`${path}.tmp`, JSON.stringify({ ...ownedBy(userId), title, text, at: now() }), { mode: 0o600 });
  renameSync(`${path}.tmp`, path);
}

/**
 * Pushes what was left. A notice with no `userId` reaches nobody (the push says so by id) and goes after a day.
 *
 * @param {(notice: { id: string, userId?: string, title?: string, text: string }) => Promise<{ sent: number }>} push
 */
export async function deliverNotices(gatesDir, push, now = Date.now) {
  const dir = join(gatesDir, DIR);
  let names;
  try {
    names = readdirSync(dir);
  } catch (error) {
    if (error.code === "ENOENT") return;
    throw error;
  }
  for (const name of names) {
    if (!name.endsWith(".json")) continue;
    const path = join(dir, name);
    let notice;
    try {
      notice = JSON.parse(readFileSync(path, "utf8"));
    } catch {
      rmSync(path, { force: true });
      continue;
    }
    const outcome = await push({ id: name.slice(0, -5), userId: notice.userId, title: notice.title, text: notice.text }).catch(() => null);
    if (outcome?.sent > 0 || now() - notice.at > KEPT_MS) rmSync(path, { force: true });
  }
}
