// The records of a person's store that name nobody: how they are counted, and given to the installation's owner. Every store of `owners.mjs` that
// keeps files is read here, so the service that starts and `veractl doctor` agree on what counts.
//
// A release before the records named their person wrote them with no stamp, and so does that release again while an installation is rolled back.
// Each service takes them in once as it starts (`adoptUnowned`), before it reads its store: from then on a record with no stamp is nobody's
// (`../tenant/scope.mjs`). A pass only adds the stamp, one file at a time and atomically, so the release before reads what it wrote and a pass
// that stops half way finishes at the next start.
//
// Every function takes the store's path and `owner`: the stamp to give, or null to count and write nothing. It answers how many records named nobody.
import { randomBytes } from "node:crypto";
import { closeSync, fsyncSync, lstatSync, openSync, readFileSync, readdirSync, renameSync, rmSync, statSync, writeSync } from "node:fs";
import { join } from "node:path";
import { ownerOf, ownerUserIdOf } from "../tenant/scope.mjs";

/** The file's text, or null when it is not there. */
function readText(path) {
  try {
    return readFileSync(path, "utf8");
  } catch (error) {
    if (error.code === "ENOENT") return null;
    throw error;
  }
}

/** How often a file another process writes is read again before it is left for the next start. */
const ATTEMPTS = 5;

/**
 * Writes what `stamp(json)` changed back over `path`, atomically and with the mode it had, and answers how many records `stamp` found. `stamp`
 * returns that count and changes the records only when `write`. The file is read again right before the rename: one another process wrote
 * meanwhile (the head writes the push subscriptions) is stamped afresh from what it holds now, so nothing of that write is lost. The temporary
 * name is one each store's own housekeeping sweeps or passes over.
 */
function restamp(path, stamp, write, format) {
  for (let attempt = 0; attempt < ATTEMPTS; attempt += 1) {
    const text = readText(path);
    if (text === null) return 0;
    const json = JSON.parse(text);
    const count = stamp(json);
    if (!write || count === 0) return count;
    const tmp = `${path}.tmp-${process.pid}-${randomBytes(4).toString("hex")}`;
    const fd = openSync(tmp, "wx", statSync(path).mode & 0o777);
    try {
      writeSync(fd, format(json));
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
    if (readText(path) === text) {
      renameSync(tmp, path);
      return count;
    }
    rmSync(tmp, { force: true });
  }
  throw new Error(`${path} kept changing while it was read`);
}

const namesIn = (dir) => {
  try {
    return readdirSync(dir);
  } catch (error) {
    if (error.code === "ENOENT") return [];
    throw error;
  }
};

const line = (json) => `${JSON.stringify(json)}\n`;

/** Records listed inside one file: `list(json)` picks them, `field` names each one's person, `of` keeps those that are a person's. */
function inFile(path, { list, field = "userId", of = () => true, write = line }, owner) {
  const stamp = (json) => {
    const unowned = list(json).filter((record) => record && of(record) && !ownerOf(record[field]));
    if (owner) for (const record of unowned) record[field] = owner;
    return unowned.length;
  };
  return restamp(path, stamp, Boolean(owner), write);
}

/**
 * One record per file: the files `paths` of a store. One that cannot be read or written does not stop the others: what is thrown at the end says
 * how many were left, and carries the records counted as `count`.
 */
function perFile(paths, owner, write = JSON.stringify) {
  let count = 0;
  const failed = [];
  for (const path of paths) {
    try {
      count += inFile(path, { list: (record) => [record], write }, owner);
    } catch (error) {
      failed.push(error.message);
    }
  }
  if (failed.length > 0) throw Object.assign(new Error(`${failed.length} file(s) could not be read or written and are left as they are, ${count} record(s) in the others named nobody: ${failed[0]}`), { count });
  return count;
}

const pretty = (json) => `${JSON.stringify(json, null, 2)}\n`;

/** `pages.json` (`../services/pages/store.mjs`). */
export const pagesUnowned = (path, owner) => inFile(path, { list: (json) => json.pages ?? [] }, owner);

/** `watch.json` (`../services/watch/store.mjs`). */
export const watchesUnowned = (path, owner) => inFile(path, { list: (json) => json.watches ?? [], write: pretty }, owner);

/** `subscriptions.json` of the push directory, which the head writes and the host reads. */
export const subscriptionsUnowned = (path, owner) => inFile(path, { list: (json) => (Array.isArray(json) ? json : []), write: pretty }, owner);

/** The gates of the gate store (`../services/escalation/gate-store.mjs`): the records, not the answers or the delivery marks. */
export const gatesUnowned = (dir, owner) => perFile(namesIn(dir).filter((name) => /^gate-[0-9a-f-]{36}\.json$/.test(name)).map((name) => join(dir, name)), owner);

/** The notices not pushed yet (`../services/escalation/notices.mjs`), in the gate store's `notices` directory. */
export const noticesUnowned = (gatesDir, owner) => perFile(namesIn(join(gatesDir, "notices")).filter((name) => name.endsWith(".json")).map((name) => join(gatesDir, "notices", name)), owner);

/** The handoff records, one a profile (`../services/escalation/handoff-lock.mjs`), in the handoff state directory. */
export const handoffsUnowned = (stateDir, owner) => perFile(namesIn(join(stateDir, "by-profile")).filter((name) => name.endsWith(".json")).map((name) => join(stateDir, "by-profile", name)), owner);

/** The artifacts' manifests (`../services/artifacts/store.mjs`). A link is never followed out of the store. */
export function artifactsUnowned(dir, owner) {
  const manifests = [];
  for (const slug of namesIn(dir)) {
    if (slug.startsWith(".")) continue;
    const path = join(dir, slug, "artifact.json");
    try {
      if (lstatSync(join(dir, slug)).isDirectory() && lstatSync(path).isFile()) manifests.push(path);
    } catch (error) {
      if (error.code !== "ENOENT" && error.code !== "ENOTDIR") throw error;
    }
  }
  return perFile(manifests, owner, pretty);
}

/**
 * What the artifacts push watcher remembers (`artifacts-pushed.json`): a release before wrote null, or nothing, for the owner. Left, those would
 * read as pushed to nobody and the owner would be told of the same artifact again.
 */
export function artifactPushesUnowned(path, owner) {
  const stamp = (json) => {
    let count = 0;
    for (const record of Object.values(json?.pushed ?? {})) {
      const legacy = record.outcome === "sent" && !Array.isArray(record.userIds) && !ownerOf(record.userId);
      const lists = ["userIds", "gaveUp"].filter((list) => record[list]?.includes(null));
      const tagged = record.tags && Object.hasOwn(record.tags, "null");
      if (!legacy && lists.length === 0 && !tagged) continue;
      count += 1;
      if (!owner) continue;
      if (legacy) record.userId = owner;
      for (const list of lists) record[list] = [...new Set(record[list].map((id) => id ?? owner))];
      if (tagged) {
        record.tags[owner] ??= record.tags.null;
        delete record.tags.null;
      }
    }
    return count;
  };
  return restamp(path, stamp, Boolean(owner), pretty);
}

/** Vera Code's cards, waiting findings and old plans in `board.json` (`../services/code/store.mjs`): each names its person by address, so `owner` is the owner's. */
export const cardsUnowned = (path, owner) => inFile(path, { list: (json) => ["cards", "findings", "plans"].flatMap((part) => Object.values(json[part] ?? {})), field: "person" }, owner);

/** The browser profiles made in Settings (`browser-profiles.json`), owned by address. A record of a profile this product did not make has no person. */
export const browserProfilesUnowned = (path, owner) => inFile(path, { list: (json) => Object.values(json), field: "owner", of: (record) => Boolean(record.createdBy), write: pretty }, owner);

/**
 * A service's one pass at its start. `passes` are `[name, (owner) => count]`, each writing atomically; a store that fails is logged and taken at
 * the next start. `owner` is `access.ownerUserId`, or what `as` picks for a store that names people by address. With no owner known nothing is
 * written, which is said once.
 *
 * @param {{ tenant: object, log: (line: string) => void, passes: [string, (owner: string|null) => number][], as?: (tenant: object) => string|null }} args
 */
export function adoptUnowned({ tenant, log, passes, as = ownerUserIdOf }) {
  const owner = as(tenant) || null;
  if (!owner) log("the installation owner's account id is not recorded (access.ownerUserId): records that name nobody are left as they are and answered to nobody until it is and the service starts again");
  if (!owner) return;
  for (const [name, pass] of passes) {
    try {
      const count = pass(owner);
      if (count > 0) log(`${name}: ${count} record(s) that named nobody are the installation owner's now`);
    } catch (error) {
      log(`${name}: the records that name nobody could not all be given to the owner, the next start goes on: ${error.message}`);
    }
  }
}
