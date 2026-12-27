// What erasing a person does to what must stay. Nothing here searches text for a name or an address: a person is taken out only where a field is exactly
// theirs (their account id, or an address no other account holds or held).
//
//   records        audit trails and ledgers: a field that is exactly their id or address becomes an opaque id (`fieldReplacer`, `redactTree`).
//   histories      projects and skills that stay: only the author of a version is replaced (`rewriteAuthors`). What anyone wrote stays as written.
//   configuration  the person's own entries leave the current state. Its history is kept as it is: every administrator's undo and record of changes.
//
// The opaque id is derived from the account id with the installation's identity key, so every service writes the same one without being told it, and
// nobody without the key can go from it back to the account.
import { execFile, spawn } from "node:child_process";
import { createHmac } from "node:crypto";
import { chmodSync, readFileSync, readdirSync, realpathSync, rmSync, statSync } from "node:fs";
import { join } from "node:path";
import { writeFileAtomic } from "../secrets/envelope.mjs";

export const opaqueIdOf = (userId, key) => `erased-${createHmac("sha256", key).update(`erasure\0${userId}`).digest("hex").slice(0, 12)}`;

/** What stands for their address where a field held it. */
export const opaqueAddress = (opaque) => `${opaque}@erased.invalid`;

const lower = (value) => String(value).trim().toLowerCase();

/**
 * `(value) => value` with every string that is exactly their account id replaced by `opaque`, and every string that is exactly one of `addresses`
 * (case aside) by `<opaque>@erased.invalid`, object keys included. A string that merely contains one is left as it is, unless it is exactly one of
 * `sentences`: what the product itself composes with their address inside, each with what replaces it. Answers the same object when nothing in it was
 * theirs.
 * @param {{ userId: string, addresses?: string[], opaque: string, sentences?: Record<string, string> }} person
 */
export function fieldReplacer({ userId, addresses = [], opaque, sentences = {} }) {
  const theirs = new Set(addresses.map(lower).filter(Boolean));
  const string = (value) => {
    if (userId && value === userId) return opaque;
    if (Object.hasOwn(sentences, value)) return sentences[value];
    return theirs.has(lower(value)) ? opaqueAddress(opaque) : value;
  };
  const replace = (value) => {
    if (typeof value === "string") return string(value);
    if (Array.isArray(value)) {
      let changed = false;
      const next = value.map((item) => {
        const out = replace(item);
        if (out !== item) changed = true;
        return out;
      });
      return changed ? next : value;
    }
    if (value === null || typeof value !== "object") return value;
    let changed = false;
    const entries = Object.entries(value).map(([key, item]) => {
      const to = [string(key), replace(item)];
      if (to[0] !== key || to[1] !== item) changed = true;
      return to;
    });
    return changed ? Object.fromEntries(entries) : value;
  };
  return replace;
}

/** Every string of `value`, keys included, that is exactly theirs (or one of `sentences`): the number of them. */
export function countFields(value, person) {
  const { userId, addresses = [], sentences = {} } = person;
  const theirs = new Set(addresses.map(lower).filter(Boolean));
  const mine = (text) => (userId && text === userId) || theirs.has(lower(text)) || Object.hasOwn(sentences, text);
  if (typeof value === "string") return mine(value) ? 1 : 0;
  if (value === null || typeof value !== "object") return 0;
  return Object.entries(value).reduce((sum, [key, item]) => sum + (!Array.isArray(value) && mine(key) ? 1 : 0) + countFields(item, person), 0);
}

/**
 * The records of a `.json` or `.jsonl` file under `dir` (none when it is not there), each as `(records, path) => void`. A line or file that is not JSON
 * is nothing this reads fields of.
 */
function eachRecordFile(dir, visit) {
  let entries;
  try {
    entries = readdirSync(dir, { withFileTypes: true });
  } catch (error) {
    if (error.code === "ENOENT") return;
    throw error;
  }
  for (const entry of entries) {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) eachRecordFile(path, visit);
    else if (entry.isFile() && /\.jsonl?$/.test(entry.name)) visit(path, entry.name.endsWith(".jsonl"));
  }
}

function parsed(text) {
  try {
    return { value: JSON.parse(text) };
  } catch {
    return null;
  }
}

/** Rewrites the fields that are theirs in every JSON record under `dir`; the number of files that changed. */
export function redactTree(dir, replace) {
  let changed = 0;
  eachRecordFile(dir, (path, lines) => {
    const before = readFileSync(path, "utf8");
    let after;
    if (lines) {
      after = before
        .split("\n")
        .map((line) => {
          const record = line ? parsed(line) : null;
          if (!record) return line;
          const next = replace(record.value);
          return next === record.value ? line : JSON.stringify(next);
        })
        .join("\n");
    } else {
      const record = parsed(before);
      if (!record) return;
      const next = replace(record.value);
      if (next === record.value) return;
      after = `${JSON.stringify(next, null, 2)}\n`;
    }
    if (after === before) return;
    const mode = statSync(path).mode & 0o777;
    writeFileAtomic(path, after);
    if (mode !== 0o600) chmodSync(path, mode);
    changed += 1;
  });
  return changed;
}

/** How many fields under `dir` are still exactly theirs. */
export function countTree(dir, person) {
  let count = 0;
  eachRecordFile(dir, (path, lines) => {
    const text = readFileSync(path, "utf8");
    for (const part of lines ? text.split("\n").filter(Boolean) : [text]) {
      const record = parsed(part);
      if (record) count += countFields(record.value, person);
    }
  });
  return count;
}

const quoted = (text) => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/**
 * The text the product wrote down itself, which no field rule reaches (what a job printed): in the strings under `keys` of the records under `dir`,
 * each whole address of theirs and their id are replaced, the rest staying as printed. A longer address that ends or begins like theirs is another's
 * and stays. Answers the number of files that name them there; with `write: false` they are only counted.
 * @param {{ userId: string, addresses?: string[], opaque: string }} person
 */
export function redactText(dir, { userId, addresses = [], opaque }, { keys, write = true }) {
  const needles = [...addresses, userId].filter(Boolean);
  if (needles.length === 0) return 0;
  // An apostrophe after a letter is part of a longer address (`o'brien`); one that opens a quote is not.
  const whole = new RegExp(`(?<![\\w.%+-])(?<![\\w.%+-]')(?:${needles.map(quoted).join("|")})(?![\\w%+@-]|\\.\\w)`, "gi");
  const clean = (text) => text.replace(whole, (found) => (found === userId ? opaque : opaqueAddress(opaque)));
  const walk = (value, printed) => {
    if (typeof value === "string") return printed ? clean(value) : value;
    if (value === null || typeof value !== "object") return value;
    const entries = Object.entries(value).map(([key, item]) => [key, item, walk(item, printed || keys.includes(key))]);
    if (entries.every(([, item, next]) => item === next)) return value;
    return Array.isArray(value) ? entries.map(([, , next]) => next) : Object.fromEntries(entries.map(([key, , next]) => [key, next]));
  };
  let found = 0;
  eachRecordFile(dir, (path, lines) => {
    const record = lines ? null : parsed(readFileSync(path, "utf8"));
    if (!record) return;
    const next = walk(record.value, false);
    if (next === record.value) return;
    found += 1;
    if (!write) return;
    const mode = statSync(path).mode & 0o777;
    writeFileAtomic(path, `${JSON.stringify(next, null, 2)}\n`);
    if (mode !== 0o600) chmodSync(path, mode);
  });
  return found;
}

// ---- git histories --------------------------------------------------------------------------------------------------------------------------------

const GIT_ENV = { GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null", GIT_TERMINAL_PROMPT: "0" };
const GIT_FLAGS = ["-c", "core.hooksPath=/dev/null", "-c", "safe.directory=*"];

const run = (git, dir, args, { input, env } = {}) =>
  new Promise((resolve, reject) => {
    const child = execFile(git, [...GIT_FLAGS, ...args], { cwd: dir, env: { ...process.env, ...GIT_ENV, ...env }, maxBuffer: 256 * 1024 * 1024, encoding: "buffer" }, (error, stdout, stderr) =>
      error ? reject(Object.assign(new Error(`git ${args[0]} failed: ${stderr.toString("utf8").trim() || error.message}`), { code: error.code })) : resolve(stdout),
    );
    if (input !== undefined) child.stdin.end(input);
  });

const gitIn = (git, dir) => async (args, options) => (await run(git, dir, args, options)).toString("utf8");

/** Refuses a directory that is not the top of a repository: rewriting one further up would be rewriting somebody else's history. */
async function assertTop(text, dir) {
  if (realpathSync((await text(["rev-parse", "--show-toplevel"])).trim()) !== realpathSync(dir)) throw new Error(`not the top of a repository: ${dir}`);
}

/** The commits of every ref, oldest first, as `{ id, headers: string, message: string }` (latin1, so bytes survive). */
async function commitsOf(git, dir) {
  const text = gitIn(git, dir);
  const ids = (await text(["rev-list", "--reverse", "--topo-order", "--all"])).split("\n").filter(Boolean);
  if (ids.length === 0) return [];
  const out = await new Promise((resolve, reject) => {
    const child = spawn(git, [...GIT_FLAGS, "cat-file", "--batch"], { cwd: dir, env: { ...process.env, ...GIT_ENV }, stdio: ["pipe", "pipe", "ignore"] });
    const chunks = [];
    child.stdout.on("data", (chunk) => chunks.push(chunk));
    child.on("error", reject);
    child.on("close", (code) => (code === 0 ? resolve(Buffer.concat(chunks)) : reject(new Error(`git cat-file ended with ${code}`))));
    child.stdin.end(`${ids.join("\n")}\n`);
  });
  const commits = [];
  let offset = 0;
  for (const id of ids) {
    const end = out.indexOf(10, offset);
    const size = Number(out.subarray(offset, end).toString("utf8").split(" ")[2]);
    if (!Number.isInteger(size)) throw new Error(`git cat-file: no commit ${id}`);
    const raw = out.subarray(end + 1, end + 1 + size).toString("latin1");
    offset = end + 1 + size + 1;
    const split = raw.indexOf("\n\n");
    commits.push({ id, headers: raw.slice(0, split), message: raw.slice(split + 2) });
  }
  return commits;
}

const IDENT = /^(author|committer) (.*) <([^<>]*)> (\d+ [+-]\d{4})$/;
/** The trailer that says who made a version, `Actor: <kind>:<identity>[/...]` (`../services/skills/store.mjs`). */
const ACTOR = /^(Actor: [a-z]+:)([^/\n]+)(.*)$/gm;

/** How a commit names its author once the person is gone, or the commit as it was. */
function unauthored({ headers, message }, { userId, addresses = [], opaque }) {
  const theirs = new Set(addresses.map(lower).filter(Boolean));
  const mine = (value) => value === userId || theirs.has(lower(value));
  let changed = false;
  const lines = headers.split("\n").map((line) => {
    const ident = IDENT.exec(line);
    if (!ident) return line;
    const [, role, name, email, when] = ident;
    // A voice or a machine that wrote for them is named `<what> for <address>` (`../services/projects/store.mjs`).
    const [, what = "", who = name] = /^(.* for )?([^ ]+)$/.exec(name) ?? [];
    if (!mine(email) && !mine(who) && !mine(name)) return line;
    changed = true;
    return `${role} ${mine(name) ? opaque : `${what}${mine(who) ? opaque : who}`} <${mine(email) ? opaqueAddress(opaque) : email}> ${when}`;
  });
  const said = message.replace(ACTOR, (line, head, identity, rest) => (mine(identity) ? `${head}${opaque}${rest}` : line));
  if (said !== message) changed = true;
  return changed ? { headers: lines.join("\n"), message: said } : null;
}

/** Whether any version of the repository at `dir` was made by somebody else: its author line names none of the person's id and addresses. */
export async function hasOtherAuthor({ dir, person: { userId, addresses = [] }, git = "git" }) {
  const theirs = new Set([userId, ...addresses].filter(Boolean).map(lower));
  return (await commitsOf(git, dir)).some(({ headers }) => {
    const [, , name, email] = IDENT.exec(headers.split("\n").find((line) => line.startsWith("author ")) ?? "") ?? [];
    // A voice or a machine that wrote for somebody is named `<what> for <address>`.
    return !theirs.has(lower(email)) && !theirs.has(lower(name?.replace(/^.* for /, "")));
  });
}

/** How many versions of the repository at `dir` still name the person as who made them. */
export async function versionsAuthoredBy({ dir, person, git = "git" }) {
  return (await commitsOf(git, dir)).filter((commit) => unauthored(commit, person)).length;
}

/** `(tree) => tree` without the folder `folder` (`a/b`), and without a parent folder that leaves empty. */
function withoutFolder(git, dir, folder) {
  const done = new Map();
  const entries = async (tree) => (await gitIn(git, dir)(["ls-tree", "-z", tree])).split("\0").filter(Boolean);
  const make = async (lines) => (await gitIn(git, dir)(["mktree", "-z"], { input: lines.map((line) => `${line}\0`).join("") })).trim();
  const drop = async (tree, parts) => {
    const at = `${tree}\0${parts.join("/")}`;
    if (done.has(at)) return done.get(at);
    const [name, ...rest] = parts;
    const lines = await entries(tree);
    const index = lines.findIndex((line) => line.slice(line.indexOf("\t") + 1) === name);
    let result = tree;
    if (index >= 0) {
      const [meta] = lines[index].split("\t");
      const [mode, type, oid] = meta.split(" ");
      if (rest.length === 0) {
        lines.splice(index, 1);
        result = await make(lines);
      } else if (type === "tree") {
        const next = await drop(oid, rest);
        if (next !== oid) {
          if ((await entries(next)).length === 0) lines.splice(index, 1);
          else lines[index] = `${mode} ${type} ${next}\t${name}`;
          result = await make(lines);
        }
      }
    }
    done.set(at, result);
    return result;
  };
  return (tree) => drop(tree, folder.split("/"));
}

/** The refs of the repository that are not the objects they were, moved onto their rewritten commits. */
async function moveRefs(git, dir, map) {
  const text = gitIn(git, dir);
  for (const line of (await text(["for-each-ref", "--format=%(refname) %(objectname) %(*objectname)"])).split("\n").filter(Boolean)) {
    const [name, oid, peeled] = line.split(" ");
    const next = map.get(peeled || oid);
    if (next) await run(git, dir, ["update-ref", name, next]);
  }
  const detached = await run(git, dir, ["symbolic-ref", "-q", "HEAD"]).then(() => false, () => true);
  if (!detached) return;
  const head = (await text(["rev-parse", "HEAD"])).trim();
  if (map.has(head)) await run(git, dir, ["update-ref", "--no-deref", "HEAD", map.get(head)]);
}

/** Removes every object nothing refers to any more, and the notes git keeps of where a ref was. A stash keeps its own entries. */
async function forgetUnreachable(git, dir) {
  const text = gitIn(git, dir);
  for (const name of ["ORIG_HEAD", "FETCH_HEAD"]) await run(git, dir, ["update-ref", "-d", name]).catch(() => {});
  const refs = (await text(["for-each-ref", "--format=%(refname)"])).split("\n").filter((name) => name && name !== "refs/stash");
  await run(git, dir, ["reflog", "expire", "--expire=now", "--expire-unreachable=now", "HEAD", ...refs]);
  await run(git, dir, ["gc", "-q", "--prune=now"]);
}

/**
 * Replaces the author of every version they made, in the repository whose top is `dir`: the author and committer of a commit and its `Actor:`
 * trailer, only where they are exactly theirs. `folder` (their own, named by their account id) leaves every version, and a version that changed
 * nothing else goes with it. No other file, subject or line of any version changes, and the working tree is left to the caller: the index is put
 * on the rewritten head, so changes not committed stay. A commit that names a rewritten one (`Undoes: <id>`) names its new id. Running it again
 * changes nothing.
 * @returns {Promise<number>} how many commits changed
 */
export async function rewriteAuthors({ dir, person, folder = null, git = "git" }) {
  const text = gitIn(git, dir);
  await assertTop(text, dir);
  const map = new Map();
  /** Commit id to `[its old tree, its new tree]`. */
  const trees = new Map();
  const strip = folder ? withoutFolder(git, dir, folder) : null;
  for (const commit of await commitsOf(git, dir)) {
    const next = unauthored(commit, person);
    // A rewritten parent makes a new commit of its child too.
    let { headers, message } = next ?? commit;
    let moved = false;
    const lines = headers.split("\n").filter((line) => !/^(gpgsig|mergetag| )/.test(line));
    const oldTree = lines[0].slice("tree ".length);
    const newTree = strip ? await strip(oldTree) : oldTree;
    trees.set(commit.id, [oldTree, newTree]);
    if (newTree !== oldTree) {
      lines[0] = `tree ${newTree}`;
      moved = true;
    }
    const parents = lines.filter((line) => line.startsWith("parent ")).map((line) => line.slice("parent ".length));
    headers = lines
      .map((line) => {
        const parent = /^parent (\S+)$/.exec(line);
        if (!parent || !map.has(parent[1])) return line;
        moved = true;
        return `parent ${map.get(parent[1])}`;
      })
      .join("\n");
    // A version that changed only what has gone says nothing any more: its children hang from its parent.
    if (strip && parents.length === 1 && trees.has(parents[0])) {
      const [parentOld, parentNew] = trees.get(parents[0]);
      if (newTree === parentNew && oldTree !== parentOld) {
        map.set(commit.id, map.get(parents[0]) ?? parents[0]);
        continue;
      }
    }
    // A version that stays though all it held is gone (the first one) no longer names their folder in its subject and trailers.
    if (folder && message.includes(folder)) {
      message = message.replaceAll(folder, `${folder.slice(0, folder.lastIndexOf("/") + 1)}${person.opaque}`);
      moved = true;
    }
    for (const [old, renamed] of map) {
      if (message.includes(`Undoes: ${old}`)) {
        message = message.replaceAll(`Undoes: ${old}`, `Undoes: ${renamed}`);
        moved = true;
      }
    }
    if (!next && !moved) continue;
    map.set(commit.id, (await text(["hash-object", "-t", "commit", "-w", "--stdin"], { input: Buffer.from(`${headers}\n\n${message}`, "latin1") })).trim());
  }
  // Nothing to rewrite may be a run that stopped after it moved the refs: what only the reflog and the index still hold goes all the same.
  if (map.size === 0 && !strip) return 0;
  if (map.size > 0) await moveRefs(git, dir, map);
  if (strip) {
    // Made from nothing: an index that is only reset keeps the folder's name in its cache of trees.
    rmSync((await text(["rev-parse", "--absolute-git-dir"])).trim() + "/index", { force: true });
    await run(git, dir, ["reset", "-q"]);
  }
  await forgetUnreachable(git, dir);
  return map.size;
}

/** How many versions, over every ref and reflog, still hold a file under `folder`. */
export async function versionsHolding({ dir, folder, git = "git" }) {
  return Number((await gitIn(git, dir)(["rev-list", "--all", "--reflog", "--count", "--", folder])).trim());
}
