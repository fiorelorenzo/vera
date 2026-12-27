// The folders of projects the head no longer has. A project the head deletes on a person's word goes at once (`projects.mjs`, `removeGone`). One
// that only looks deleted when the service looks does not: a record can be hidden for a while (a release being rolled back, records not stamped with
// their tenant yet, a database that is not the one it should be), and pages destroyed cannot be brought back. Its folder is moved to `removed/`,
// with the date, kept for `KEPT_DAYS`, and moved back as soon as the project is seen again. When many look deleted at once, something else is
// wrong and nothing is moved.
import { existsSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createProposals } from "./proposals.mjs";
import { createStore } from "./store.mjs";

export const KEPT_DAYS = 30;
/** At most this many folders are moved in one look, and past two of them not more than half of all there are. */
export const MOST_AT_ONCE = 5;
const PROJECT = /^[0-9a-f]{24}$/;
const DATE = ".date";

export function createRemoved({ stateDir, records, log = () => {}, now = () => new Date() }) {
  const root = join(stateDir, "removed");
  const places = [
    [join(stateDir, "repos"), join(root, "repos"), (id) => id],
    [join(stateDir, "proposals"), join(root, "proposals"), (id) => `${id}.json`],
  ];
  const store = createStore({ root: join(root, "repos") });
  const proposals = createProposals({ root: join(root, "proposals") });
  const dateOf = (id) => join(root, `${id}${DATE}`);
  /** The projects set aside. */
  const ids = () => (existsSync(root) ? readdirSync(root).filter((file) => file.endsWith(DATE)).map((file) => file.slice(0, -DATE.length)) : []);

  /** Moves what there is of `id` one way; false where something is already there, which is never written over. */
  function move(id, back) {
    const moves = places.map(([live, aside, name]) => (back ? [join(aside, name(id)), join(live, name(id))] : [join(live, name(id)), join(aside, name(id))])).filter(([from]) => existsSync(from));
    if (moves.some(([, to]) => existsSync(to))) return false;
    for (const [from, to] of moves) {
      mkdirSync(join(to, ".."), { recursive: true, mode: 0o700 });
      renameSync(from, to);
    }
    return true;
  }

  /** Puts a project that is there again back where it was; true when it was set aside. */
  function restore(id) {
    if (!existsSync(dateOf(id)) || !move(id, true)) return false;
    rmSync(dateOf(id), { force: true });
    log({ level: "info", msg: "the pages of a project that is there again were put back", project: id });
    return true;
  }

  async function destroy(id) {
    await store.destroy(id);
    proposals.destroy(id);
    rmSync(dateOf(id), { force: true });
  }

  /**
   * One look at every folder: puts back the projects that are there, moves aside those that are not, and removes for good those set aside
   * more than `KEPT_DAYS` ago. A database that does not answer throws, and one that cannot confirm anything changes nothing.
   * @param {string[]} here the projects that have something in the live folders
   */
  async function sweep(here) {
    const live = [...new Set(here)].filter((id) => PROJECT.test(id));
    const aside = ids();
    const gone = await records.gone([...new Set([...live, ...aside])]);
    const done = { moved: 0, restored: 0, expired: 0 };
    if (gone === null) return done;
    const missing = new Set(gone);
    for (const id of aside) if (!missing.has(id) && restore(id)) done.restored += 1;
    for (const id of aside) {
      const since = Date.parse(missing.has(id) ? readFileSync(dateOf(id), "utf8") : "");
      if (now().getTime() - since > KEPT_DAYS * 24 * 3600_000) {
        await destroy(id);
        done.expired += 1;
      }
    }
    const orphans = live.filter((id) => missing.has(id));
    if (orphans.length > MOST_AT_ONCE || (orphans.length > 2 && orphans.length * 2 > live.length)) {
      log({ level: "error", msg: "too many projects look deleted at once, so no folder is moved: check the database this service reads and its tenant", orphans: orphans.length, projects: live.length });
      return done;
    }
    for (const id of orphans) {
      if (!move(id, false)) continue;
      mkdirSync(root, { recursive: true, mode: 0o700 });
      writeFileSync(dateOf(id), now().toISOString(), { mode: 0o600 });
      done.moved += 1;
    }
    return done;
  }

  return { store, proposals, ids, restore, destroy, sweep };
}
