// The versioned store of one tenant's configuration in the database, for an installation whose settings source is the database
// (`VERA_SETTINGS_SOURCE=database`, `settingsSource` in `../../tenant/install.mjs`). It answers what the git store (`store.mjs`) answers, so
// the Settings service's one change path writes either: revisions with their author, reason and trailers, a history, a patch,
// an undo merged with what came after, and nothing lost of an edit made by hand.
//
// The model is a repository and its checkout. The database holds the revisions; the tenant folder is a working copy at one
// of them, which the renders and the services that still read a file go on reading, and `checkoutFile` remembers which one
// it is and what it held. A commit is a fast-forward only: it names the revision it was made on, and the database refuses a
// second revision with the same number, so of two writers at once one is told to look again. With the database away the
// checkout stands, a commit fails and the folder is put back from what `checkoutFile` holds.
//
// What is stored, every record naming its tenant (`db` is `tenantDb`'s, `../../shared/tenant-db.mjs`):
//   verasettings           the current revision of each tenant and its `view`, what a reader that has no folder takes
//   verasettingsrevisions  one record per change
//   verasettingsfiles      the files' bytes, once per content
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { HASH, STORE_PATHS, StoreError, clean, planRestore, run } from "./store.mjs";
import { CURRENT, FILES, REVISIONS, bytesOf } from "../../tenant/settings-reader.mjs";
import { accessForHead } from "../../tenant/access-export.mjs";
import { parseTenantText } from "../../tenant/tenant.mjs";

const DUPLICATE = 11000;
const sha1 = (bytes) => createHash("sha1").update(bytes).digest("hex");
const same = (a, b) => (a === undefined || b === undefined ? a === b : a.equals(b));

/** What the database gives a reader that has no tenant folder, made from a revision's files: null while the tenant file does not load. */
function viewForReaders(files) {
  const text = files.get("tenant.yaml")?.toString("utf8");
  if (text === undefined) return null;
  try {
    return { access: accessForHead(parseTenantText(text)) };
  } catch {
    return null;
  }
}

/**
 * @param {{
 *   tenantDir: string, checkoutFile: string,
 *   db: () => Promise<{ collection(name: string): object }>,
 *   view?: (files: Map<string, Buffer>) => object | null, git?: string,
 * }} options `view` derives what a reader without a folder is given from a revision's files (who may do what, `access-export.mjs`); null keeps the view there was
 */
export function openDatabaseStore({ tenantDir, checkoutFile, db, view = viewForReaders, git = "git" }) {
  const collection = async (name) => (await db()).collection(name);
  let indexed = null;
  /** The revision a write was started on (`snapshot`): its commit is made on this one, whatever a read checked out meanwhile. */
  let pinned = null;
  let turn = Promise.resolve();
  const inTurn = (fn) => {
    const result = turn.then(fn, fn);
    turn = result.catch(() => {});
    return result;
  };

  const ensureIndexes = () =>
    (indexed ??= (async () => {
      await (await collection(REVISIONS)).createIndex({ tenantId: 1, seq: 1 }, { unique: true });
      await (await collection(FILES)).createIndex({ tenantId: 1, sha: 1 }, { unique: true });
      await (await collection(CURRENT)).createIndex({ tenantId: 1 }, { unique: true });
    })().catch((err) => {
      indexed = null;
      throw err;
    }));

  async function init() {
    return { root: tenantDir, prefix: "", ownRepository: false };
  }

  // ---- the working copy ----------------------------------------------------------------------------------------------

  async function readWork(rel) {
    try {
      return await readFile(join(tenantDir, rel));
    } catch (err) {
      if (err.code === "ENOENT") return null;
      throw err;
    }
  }

  async function writeWork(rel, bytes) {
    const target = join(tenantDir, rel);
    if (bytes === undefined || bytes === null) return rm(target, { force: true });
    await mkdir(dirname(target), { recursive: true });
    await writeFile(`${target}.${process.pid}.tmp`, bytes, { mode: 0o644 });
    await rename(`${target}.${process.pid}.tmp`, target);
  }

  /** The versioned files of the folder, as paths relative to it. */
  async function listWork() {
    const found = [];
    const walk = async (rel) => {
      let entries;
      try {
        entries = await readdir(join(tenantDir, rel), { withFileTypes: true });
      } catch (err) {
        if (err.code === "ENOTDIR") found.push(rel);
        else if (err.code !== "ENOENT") throw err;
        return;
      }
      for (const entry of entries) {
        if (entry.isDirectory()) await walk(`${rel}/${entry.name}`);
        else if (entry.isFile() && !entry.name.endsWith(".tmp")) found.push(`${rel}/${entry.name}`);
      }
    };
    for (const name of STORE_PATHS) await walk(name);
    return found;
  }

  /** `{ revision, seq, files }` of what the folder was last brought to, or null. */
  async function checkout() {
    try {
      const held = JSON.parse(await readFile(checkoutFile, "utf8"));
      return { revision: held.revision, seq: held.seq, files: new Map(Object.entries(held.files).map(([rel, base64]) => [rel, Buffer.from(base64, "base64")])) };
    } catch (err) {
      if (err.code === "ENOENT") return null;
      throw err;
    }
  }

  async function keep({ revision, seq, files }) {
    await mkdir(dirname(checkoutFile), { recursive: true, mode: 0o700 });
    const held = { revision, seq, files: Object.fromEntries([...files].map(([rel, bytes]) => [rel, bytes.toString("base64")])) };
    await writeFile(`${checkoutFile}.${process.pid}.tmp`, JSON.stringify(held), { mode: 0o600 });
    await rename(`${checkoutFile}.${process.pid}.tmp`, checkoutFile);
  }

  /** The paths whose bytes in the folder are not what `out` holds. */
  async function changedSince(out) {
    const paths = new Set([...(await listWork()), ...(out?.files.keys() ?? [])]);
    const changed = [];
    for (const rel of paths) if (!same((await readWork(rel)) ?? undefined, out?.files.get(rel))) changed.push(rel);
    return changed.sort();
  }

  async function dirty() {
    return changedSince(await checkout());
  }

  // ---- the revisions -------------------------------------------------------------------------------------------------

  /** The newest revision: the store's own head. `verasettings` is what readers follow, written after it. */
  const latest = async () => (await (await collection(REVISIONS)).find({}, { sort: { seq: -1 }, limit: 1, projection: { id: 1, seq: 1 } }).toArray())[0] ?? null;
  const current = async () => (await collection(CURRENT)).findOne({});
  const revision = async (id) => (await collection(REVISIONS)).findOne({ id });
  const all = async () => (await collection(REVISIONS)).find({}, { sort: { seq: -1 }, projection: { tree: 0 } }).toArray();

  const blob = async (sha) => bytesOf((await (await collection(FILES)).findOne({ sha })).bytes);

  async function filesOf(doc) {
    const files = new Map();
    for (const { path, sha } of doc?.tree ?? []) files.set(path, await blob(sha));
    return files;
  }

  const fileIn = async (doc, rel) => {
    const found = doc?.tree.find((each) => each.path === rel);
    return found ? blob(found.sha) : null;
  };

  /** The folder's files that the database does not hold, copied beside `checkoutFile` before they are replaced. */
  async function setAside(files) {
    let dir = null;
    for (const rel of await listWork()) {
      const bytes = await readWork(rel);
      if (bytes === null || same(bytes, files.get(rel))) continue;
      dir ??= `${checkoutFile}.aside-${Date.now()}`;
      await mkdir(dirname(join(dir, rel)), { recursive: true, mode: 0o700 });
      await writeFile(join(dir, rel), bytes, { mode: 0o600 });
    }
  }

  /**
   * Brings the folder to the database's newest revision. The files nobody edited by hand follow it (one moved away comes
   * back), the edited ones stay, and one edited on both sides stops it with a conflict. A read may run this while a change is
   * being written: that change was made on an earlier revision (`pinned`), so its commit is refused and `discard` puts its
   * files back.
   */
  async function advance() {
    const out = await checkout();
    const head = await latest();
    if (!head) return;
    if ((await current())?.revision !== head.id) await republish().catch(() => {});
    if (out?.revision === head.id) return;
    const theirs = await filesOf(await revision(head.id));
    // Nothing checked out here (a new machine, a lost state directory): the database is what stands, since a folder of unknown
    // age written over it could put removed people back. What the folder held is kept.
    if (!out) {
      await setAside(theirs);
      for (const rel of await listWork()) if (!theirs.has(rel)) await writeWork(rel, null);
      for (const [rel, bytes] of theirs) await writeWork(rel, bytes);
      await keep({ revision: head.id, seq: head.seq, files: theirs });
      return;
    }
    // The folder was brought to a revision the database no longer has (an older one was restored): either may hold a removal
    // the other lacks, so neither is written over the other until the operator says which stands.
    if (!(await revision(out.revision))) throw new StoreError(`the database no longer has the settings this folder was last brought to (was an older one restored?), so the folder was left as it is: delete ${checkoutFile} to take the database's (the folder's files are set aside beside it, for \`veractl config import\` to bring back)`, { code: "conflict", status: 409 });
    const edited = new Set(await changedSince(out));
    const moved = [...new Set([...out.files.keys(), ...theirs.keys()])].filter((rel) => !same(out.files.get(rel), theirs.get(rel)));
    const clashes = [];
    for (const rel of moved) {
      if (!edited.has(rel)) continue;
      const here = await readWork(rel);
      if (here !== null && !same(here, theirs.get(rel))) clashes.push(rel);
    }
    if (clashes.length > 0) throw new StoreError(`${clashes.join(", ")} was edited by hand while the database moved on: move the file away (the database's comes back by itself) and bring the edit in with \`veractl config import\``, { code: "conflict", status: 409 });
    for (const rel of moved) if (!edited.has(rel) || (await readWork(rel)) === null) await writeWork(rel, theirs.get(rel));
    await keep({ revision: head.id, seq: head.seq, files: theirs });
  }

  /** One look at the database at a time, however many ask while it takes. */
  let looking = null;
  const look = () =>
    (looking ??= inTurn(advance).finally(() => {
      looking = null;
    }));

  /** What a reader calls first: the folder follows the database, and stands as it is when the database is away. Never throws. */
  async function pull() {
    await look().catch(() => {});
  }

  /** The revision the folder is at, which is what its reader saw: it moves only with a `pull` or a `snapshot`. */
  async function head() {
    return (await checkout())?.revision ?? "";
  }

  async function publish(revisionId, seq, files) {
    const made = view(files) ?? (await current())?.view ?? null;
    const set = { seq, revision: revisionId, view: made, stamp: sha1(JSON.stringify([revisionId, made])), updatedAt: new Date() };
    try {
      // Never back: a slower writer's publish does not replace a later revision's.
      await (await collection(CURRENT)).updateOne({ seq: { $lt: seq + 1 } }, { $set: set }, { upsert: true });
    } catch (err) {
      if (err.code !== DUPLICATE) throw err;
    }
  }

  /**
   * Readers told of the newest revision and its view made again: after a publish that failed, and so that a release that
   * derives the view differently reaches them without a change.
   */
  async function republish() {
    const head = await latest();
    if (!head) return;
    const files = await filesOf(await revision(head.id));
    const at = await current();
    const made = view(files) ?? at?.view ?? null;
    if (sha1(JSON.stringify([head.id, made])) !== at?.stamp) await publish(head.id, head.seq, files);
  }

  /** Never in the middle of a look, which would take a revision half checked out for one the database does not have. */
  const commit = (change) => inTurn(() => write(change));

  async function write({ paths, author, subject, body = "", trailers = {}, when = new Date() }) {
    if (!author?.email) throw new StoreError("a commit needs an author", { code: "invalid", status: 400 });
    await ensureIndexes();
    const base = pinned ?? (await checkout());
    const files = new Map(base?.files);
    const changed = [];
    for (const rel of paths) {
      const bytes = (await readWork(rel)) ?? undefined;
      if (same(bytes, files.get(rel))) continue;
      changed.push(rel);
      if (bytes === undefined) files.delete(rel);
      else files.set(rel, bytes);
    }
    const blobs = await collection(FILES);
    const tree = [];
    for (const [path, bytes] of [...files].sort(([a], [b]) => a.localeCompare(b))) {
      const sha = sha1(bytes);
      tree.push({ path, sha });
      if (await blobs.findOne({ sha })) continue;
      try {
        await blobs.insertOne({ sha, bytes });
      } catch (err) {
        if (err.code !== DUPLICATE) throw err;
      }
    }
    const seq = (base?.seq ?? 0) + 1;
    const doc = {
      seq,
      parent: base?.revision ?? null,
      at: when,
      author: { name: clean(author.name) || clean(author.email), email: clean(author.email) },
      subject: clean(subject).slice(0, 100) || "Change settings",
      details: body.trim(),
      trailers: Object.fromEntries(Object.entries(trailers).filter(([, value]) => value !== undefined && value !== null && value !== "").map(([key, value]) => [key, String(value).replace(/[\r\n]+/g, " ").slice(0, 2000)])),
      tree,
      changed,
    };
    doc.id = sha1(JSON.stringify(doc));
    try {
      await (await collection(REVISIONS)).insertOne(doc);
    } catch (err) {
      if (err.code === DUPLICATE) throw new StoreError("someone changed the settings at the same moment; reload to see the latest", { code: "conflict", status: 409 });
      // An answer lost after the database had saved it is a saved change.
      if (!(await revision(doc.id).catch(() => null))) throw err;
    }
    // The change is saved from here: readers that cannot be told now are told at the next look.
    await publish(doc.id, seq, files).catch(() => {});
    const out = { revision: doc.id, seq, files };
    await keep(out);
    pinned = out;
    return doc.id;
  }

  /** Puts hand edits in a revision of their own, and says which revision a write that follows is made on. */
  async function snapshot({ when, subject = "Changes made outside Settings", author = "Edited by hand" } = {}) {
    try {
      await look();
    } catch (err) {
      if (err instanceof StoreError) throw err;
      // The database is away: the checkout stands, and a commit will say so.
    }
    pinned = await checkout();
    const paths = await changedSince(pinned);
    if (paths.length === 0) return null;
    return commit({ paths, author: { name: author, email: "operator@vera.invalid" }, subject, body: paths.map((p) => `- ${p}`).join("\n"), trailers: { Kind: "snapshot" }, when });
  }

  async function history({ limit = 30, skip = 0 } = {}) {
    const docs = await all();
    const undone = new Set(docs.map((doc) => doc.trailers.Undoes).filter(Boolean));
    return docs.slice(skip, skip + limit).map((doc) => ({
      id: doc.id,
      author: doc.author,
      at: new Date(doc.at).toISOString(),
      subject: doc.subject,
      details: doc.details,
      kind: doc.trailers.Kind ?? "outside",
      undoes: doc.trailers.Undoes ?? null,
      fields: doc.trailers.Fields ? doc.trailers.Fields.split(", ") : [],
      restart: doc.trailers.Restart ?? null,
      personal: doc.trailers.Personal === "1",
      paths: doc.changed,
      undone: undone.has(doc.id),
    }));
  }

  /** The revision `hash` names (whole or its start) and the one before it. */
  async function pair(hash) {
    if (!HASH.test(hash)) throw new StoreError("that is not a version id", { code: "invalid", status: 400 });
    const found = (await all()).find((doc) => doc.id.startsWith(hash));
    if (!found) throw new StoreError("there is no such change in this tenant's history", { code: "not_found", status: 404 });
    const doc = await revision(found.id);
    return { doc, parent: doc.parent ? await revision(doc.parent) : null };
  }

  /** The patch of one revision, paths relative to the tenant folder. */
  async function show(hash) {
    const { doc, parent } = await pair(hash);
    const tmp = await mkdtemp(join(tmpdir(), "settings-diff-"));
    try {
      const patches = [];
      for (const rel of doc.changed) {
        const sides = [];
        for (const [side, at] of [["a", parent], ["b", doc]]) {
          const bytes = await fileIn(at, rel);
          if (bytes === null) sides.push("/dev/null");
          else {
            await mkdir(dirname(join(tmp, side, rel)), { recursive: true });
            await writeFile(join(tmp, side, rel), bytes);
            sides.push(`${side}/${rel}`);
          }
        }
        patches.push((await run(git, ["diff", "--no-index", "--no-prefix", "--no-color", "--", ...sides], { cwd: tmp, allowCodes: [1] })).stdout.toString("utf8"));
      }
      return patches.join("");
    } finally {
      await rm(tmp, { recursive: true, force: true });
    }
  }

  async function planUndo(hash) {
    const { doc, parent } = await pair(hash);
    if (!parent) throw new StoreError("this is the first version; there is nothing before it to go back to", { code: "conflict", status: 409 });
    const plan = await planRestore({ git, names: doc.changed, made: (rel) => fileIn(doc, rel), before: (rel) => fileIn(parent, rel), now: readWork });
    return { commit: doc.id, ...plan };
  }

  /** Puts `paths` back to what was checked out (a failed change's rollback), with or without the database. */
  const discard = (paths) =>
    inTurn(async () => {
      const out = await checkout();
      for (const rel of paths) await writeWork(rel, out?.files.get(rel));
    });

  /** `rel` as it was after every revision that added or removed `words` in it, newest first. */
  async function versionsNaming(rel, words) {
    const found = [];
    const seen = new Map();
    let count = 0;
    for (const { id } of (await all()).reverse()) {
      const sha = (await revision(id)).tree.find((each) => each.path === rel)?.sha;
      if (sha && !seen.has(sha)) seen.set(sha, (await blob(sha)).toString("utf8"));
      const text = sha ? seen.get(sha) : "";
      const now = text.split(words).length - 1;
      if (now !== count && sha) found.push(text);
      count = now;
    }
    return found.reverse();
  }

  return { init, head, dirty, snapshot, commit, history, show, planUndo, discard, versionsNaming, readWork, pull, republish, root: () => tenantDir, STORE_PATHS };
}
