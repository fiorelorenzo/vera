// What erasing a person does to text that must stay: the files and git histories in which something about them is kept for a reason (an audit
// trail, a history that can be undone, work other people use). The person is replaced by an opaque id, never just deleted, so what
// stays still says that one and the same person did it.
//
// The id is derived from the person's account id with the installation's identity key, so every service writes the same one without being told it, and
// nobody without the key can go from it back to the account.
import { execFile, spawn } from "node:child_process";
import { createHmac } from "node:crypto";
import { chmodSync, readFileSync, readdirSync, realpathSync, statSync } from "node:fs";
import { join } from "node:path";
import { writeFileAtomic } from "../secrets/vault.mjs";

export const opaqueIdOf = (userId, key) => `erased-${createHmac("sha256", key).update(`erasure\0${userId}`).digest("hex").slice(0, 12)}`;

const escaped = (text) => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/**
 * `(text) => text` with the person's address replaced by `<opaque>@erased.invalid` and their account id by `<opaque>`, whole values only: an address or an
 * id that merely contains theirs (`nada@example.com` for `ada@example.com`) is another person's and stays. An empty value replaces nothing.
 * @param {{ userId?: string, email?: string, opaque: string }} person
 */
export function replacerOf({ userId, email, opaque }) {
  const rules = [];
  if (email) rules.push([new RegExp(`(?<![A-Za-z0-9._%+-])${escaped(email)}(?![A-Za-z0-9-]|\\.[A-Za-z0-9])`, "gi"), `${opaque}@erased.invalid`]);
  if (userId) rules.push([new RegExp(`(?<![0-9A-Za-z])${escaped(userId)}(?![0-9A-Za-z])`, "gi"), opaque]);
  return (text) => rules.reduce((out, [pattern, to]) => out.replace(pattern, to), String(text));
}

/** Rewrites one file with `replace`; true when it changed. A file that is not there is nothing to change. */
export function scrubFile(path, replace, { mode = 0o600 } = {}) {
  let before;
  try {
    before = readFileSync(path, "latin1");
  } catch (error) {
    if (error.code === "ENOENT") return false;
    throw error;
  }
  const after = replace(before);
  if (after === before) return false;
  writeFileAtomic(path, Buffer.from(after, "latin1"));
  if (mode !== 0o600) chmodSync(path, mode);
  return true;
}

/** `scrubFile` on every regular file under `dir` (none when it is not there); the number that changed. */
export function scrubTree(dir, replace) {
  let entries;
  try {
    entries = readdirSync(dir, { withFileTypes: true });
  } catch (error) {
    if (error.code === "ENOENT") return 0;
    throw error;
  }
  let changed = 0;
  for (const entry of entries) {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) changed += scrubTree(path, replace);
    else if (entry.isFile() && scrubFile(path, replace, { mode: statSync(path).mode & 0o777 })) changed += 1;
  }
  return changed;
}

const GIT_ENV = { GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null", GIT_TERMINAL_PROMPT: "0" };

const run = (git, dir, args, input) =>
  new Promise((resolve, reject) => {
    const child = execFile(git, ["-c", "core.hooksPath=/dev/null", "-c", "safe.directory=*", ...args], { cwd: dir, env: { ...process.env, ...GIT_ENV }, maxBuffer: 256 * 1024 * 1024, encoding: "buffer" }, (error, stdout, stderr) =>
      error ? reject(new Error(`git ${args[0]} failed: ${stderr.toString("utf8").trim() || error.message}`)) : resolve(stdout),
    );
    if (input !== undefined) child.stdin.end(input);
  });

/** One `git cat-file --batch` for all the reads of a rewrite. */
function reader(git, dir) {
  const child = spawn(git, ["-c", "safe.directory=*", "cat-file", "--batch"], { cwd: dir, env: { ...process.env, ...GIT_ENV }, stdio: ["pipe", "pipe", "ignore"] });
  let buffer = Buffer.alloc(0);
  let waiting = null;
  let failed = null;
  const pump = () => {
    if (!waiting) return;
    const end = buffer.indexOf(10);
    if (end < 0) return;
    const [, type, size] = buffer.subarray(0, end).toString("utf8").split(" ");
    if (size === undefined) return waiting.reject(new Error(`git cat-file: ${buffer.subarray(0, end).toString("utf8")}`));
    const total = end + 1 + Number(size) + 1;
    if (buffer.length < total) return;
    const body = Buffer.from(buffer.subarray(end + 1, total - 1));
    buffer = buffer.subarray(total);
    const { resolve } = waiting;
    waiting = null;
    resolve({ type, body });
  };
  child.stdout.on("data", (chunk) => {
    buffer = Buffer.concat([buffer, chunk]);
    pump();
  });
  child.on("close", () => {
    failed = new Error("git cat-file ended");
    waiting?.reject(failed);
  });
  return {
    read: (oid) =>
      new Promise((resolve, reject) => {
        if (failed) return reject(failed);
        waiting = { resolve, reject };
        child.stdin.write(`${oid}\n`);
      }),
    close: () => child.stdin.end(),
  };
}

/**
 * Rewrites every commit of the repository whose top is `dir`, so that no version of it holds the person: `replace` is applied to authors,
 * committers, messages and file contents, and every path `drop` names is taken out of every version. The old objects are then removed from the
 * repository. A commit that names a rewritten one (`Settings-Undoes: <id>`) names its new id. Running it again changes nothing.
 *
 * The working tree has to be clean (the caller commits first): it is put on the rewritten head. A repository with a remote is not rewritten here, since
 * what the remote holds is out of this reach: the caller says so.
 *
 * @param {{ dir: string, replace: (text: string) => string, drop?: (path: string) => boolean, within?: string, git?: string }} options `drop` is asked
 *   of every entry, directories too, by its path from the top; `within` (a directory prefix, `""` or `name/`) is where file contents are rewritten
 * @returns {Promise<{ rewritten: number, map: Map<string, string> }>} `map` is old commit id to new, for the commits that changed
 */
export async function forgetInHistory({ dir, replace, drop = () => false, within = "", git = "git" }) {
  const text = async (args, input) => (await run(git, dir, args, input)).toString("utf8");
  // Never a repository further up: rewriting that one would be rewriting somebody else's history.
  if (realpathSync((await text(["rev-parse", "--show-toplevel"])).trim()) !== realpathSync(dir)) throw new Error(`not the top of a repository: ${dir}`);
  const commits = (await text(["rev-list", "--reverse", "--topo-order", "--all"])).split("\n").filter(Boolean);
  const map = new Map();
  if (commits.length === 0) return { rewritten: 0, map };
  if ((await text(["status", "--porcelain=v1", "--untracked-files=no"])).trim() !== "") throw new Error(`the repository has changes not committed: ${dir}`);
  const idBytes = (await text(["rev-parse", "--show-object-format"])).trim() === "sha256" ? 32 : 20;
  const objects = reader(git, dir);
  const write = async (type, body) => (await text(["hash-object", "-t", type, "-w", "--stdin"], body)).trim();
  const swap = (buffer) => {
    const before = buffer.toString("latin1");
    const after = replace(before);
    return after === before ? null : Buffer.from(after, "latin1");
  };
  const blobs = new Map();
  const trees = new Map();

  async function blob(oid) {
    if (!blobs.has(oid)) {
      const next = swap((await objects.read(oid)).body);
      blobs.set(oid, next === null ? oid : await write("blob", next));
    }
    return blobs.get(oid);
  }

  /** The rewritten tree of `oid`, which sits at `prefix`; null when nothing is left in it. */
  async function tree(oid, prefix) {
    const at = `${oid}\0${prefix}`;
    if (trees.has(at)) return trees.get(at);
    const { body } = await objects.read(oid);
    const parts = [];
    let changed = false;
    for (let offset = 0; offset < body.length; ) {
      const space = body.indexOf(32, offset);
      const nul = body.indexOf(0, space);
      const mode = body.subarray(offset, space).toString("latin1");
      const name = body.subarray(space + 1, nul);
      const child = body.subarray(nul + 1, nul + 1 + idBytes).toString("hex");
      offset = nul + 1 + idBytes;
      const path = `${prefix}${name.toString("utf8")}`;
      if (drop(path)) {
        changed = true;
        continue;
      }
      let next = child;
      if (mode === "40000") next = await tree(child, `${path}/`);
      else if (mode !== "160000" && path.startsWith(within)) next = await blob(child);
      if (next !== child) changed = true;
      if (next !== null) parts.push(Buffer.from(`${mode} `, "latin1"), name, Buffer.from([0]), Buffer.from(next, "hex"));
    }
    const result = !changed ? oid : parts.length === 0 && prefix !== "" ? null : await write("tree", Buffer.concat(parts));
    trees.set(at, result);
    return result;
  }

  try {
    for (const id of commits) {
      const { body } = await objects.read(id);
      const raw = body.toString("latin1");
      const split = raw.indexOf("\n\n");
      const headers = raw.slice(0, split).split("\n");
      let message = raw.slice(split + 2);
      const out = [];
      let signature = false;
      let changed = false;
      for (const line of headers) {
        // A signature does not survive a rewrite, and continuation lines belong to the header above them.
        if (signature && line.startsWith(" ")) continue;
        signature = /^(gpgsig|mergetag)/.test(line);
        if (signature) {
          changed = true;
          continue;
        }
        const [key] = line.split(" ", 1);
        const value = line.slice(key.length + 1);
        let next = value;
        if (key === "tree") next = (await tree(value, "")) ?? value;
        else if (key === "parent") next = map.get(value) ?? value;
        else if (key === "author" || key === "committer") next = replace(value);
        if (next !== value) changed = true;
        out.push(`${key} ${next}`);
      }
      let said = replace(message);
      for (const [old, next] of map) said = said.replaceAll(old, next);
      if (said !== message) {
        message = said;
        changed = true;
      }
      if (changed) map.set(id, await write("commit", Buffer.from(`${out.join("\n")}\n\n${message}`, "latin1")));
    }
  } finally {
    objects.close();
  }

  if (map.size === 0) return { rewritten: 0, map };
  const refs = (await text(["for-each-ref", "--format=%(refname) %(objectname) %(*objectname)"])).split("\n").filter(Boolean);
  for (const line of refs) {
    const [name, oid, peeled] = line.split(" ");
    const next = map.get(peeled || oid);
    if (next) await run(git, dir, ["update-ref", name, next]);
  }
  await run(git, dir, ["reset", "-q", "--hard"]);
  // Nothing may keep the old objects reachable: not the reflog, not a note of where a merge or a fetch was.
  for (const name of ["ORIG_HEAD", "FETCH_HEAD", "refs/stash"]) await run(git, dir, ["update-ref", "-d", name]).catch(() => {});
  await run(git, dir, ["reflog", "expire", "--expire=now", "--expire-unreachable=now", "--all"]);
  await run(git, dir, ["gc", "-q", "--prune=now"]);
  return { rewritten: map.size, map };
}
