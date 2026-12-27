// Getting a saved document out of a desktop and into the voice's folder (docs/develop/servers/desktop-container.md, "Files in and out"). Everything a desktop says here (its list of files,
// their bytes, their names) is untrusted and bounded: a name passes the workspace's own name rule, a list and a file have a longest length, and nothing is written before the whole file is held.
import { extname, posix } from "node:path";
import { DESKTOP_DOCUMENT_BYTES, documentName } from "./desktop-shape.mjs";
import { digest } from "./desktop-drafts.mjs";
import { sanitizeSegment } from "./save.mjs";
import { UNREADABLE_NAME } from "./workspace.mjs";

const LIST_BYTES = 64 * 1024;
const LIST_MS = 5000;
const FETCH_MS = 30_000;
/** How many files of the desktop are fetched to find the one that was saved: the newest first, so more than one is rare. */
const LOOKED = 5;
/** What a document app writes beside a document rather than as it: looked at after the documents. */
const EXPORTED = /\.(?:pdf|png|jpe?g|gif|svg|x?html?)$/i;
/** The kinds a file made in a desktop may be of, when it is not the kind it was opened as. */
const SAVED = /^\.(?:odt|ods|odp|odg|ott|ots|otp|fodt|fods|fodp|docx|doc|xlsx|xls|pptx|ppt|rtf|csv|tsv|txt|md|pdf|png|jpe?g|gif|svg|html?)$/i;
const FREE_NAMES = 100;

/** An error whose words are ours to show: nothing a desktop said. */
export const said = (message, extra) => Object.assign(new Error(message), { said: true }, extra);

/** `name`, held to the rule of a file name of the workspace: what the save rules would not keep as it is, or would read as something else than it is, is not a name. */
export const plainName = (name) => documentName(name) && sanitizeSegment(name) === name && !UNREADABLE_NAME.test(name);

/** A name the desktop gave, as it is shown: with what would change how it reads taken out. */
export const shownName = (name) => name.replace(new RegExp(UNREADABLE_NAME, "gu"), "?");

function listed({ status, body }) {
  let answer = null;
  try {
    answer = status === 200 ? JSON.parse(body.toString("utf8")) : null;
  } catch {
    // not an answer
  }
  const file = (f) => documentName(f?.name) && Number.isInteger(f.size) && f.size >= 0 && Number.isFinite(f.modified);
  if (!Array.isArray(answer?.files) || !answer.files.every(file)) throw said("the desktop did not say which files it has");
  return { files: answer.files, ended: answer.ended === true };
}

const markOf = (file) => `${file.size}:${file.modified}`;

const listOf = (ask) => ask({ path: "/documents", timeoutMs: LIST_MS, maxBytes: LIST_BYTES }).then(listed);

/** Records the document just put in, as the desktop lists it: an untouched one is then known without being fetched. */
export async function putIn(entry, ask, name, sha256) {
  const file = (await listOf(ask)).files.find((one) => one.name === name);
  if (file) entry.seen.set(name, { mark: markOf(file), sha256 });
}

async function fetched(ask, file) {
  if (file.size > DESKTOP_DOCUMENT_BYTES) throw said(`the saved file is over the ${DESKTOP_DOCUMENT_BYTES} bytes a file can be: make it smaller and save again`);
  const answer = await ask({ path: `/document?${new URLSearchParams({ name: file.name })}`, timeoutMs: FETCH_MS, maxBytes: DESKTOP_DOCUMENT_BYTES });
  if (answer.status !== 200) throw said("a file of the desktop could not be read");
  // A file that is being written has not the length it was listed with, or another time right after.
  if (answer.body.length !== file.size || !(await listOf(ask)).files.some((now) => now.name === file.name && markOf(now) === markOf(file))) {
    throw said("the document is still being saved: try again in a moment", { unfinished: true });
  }
  return answer.body;
}

/**
 * The file that was saved in the desktop and is not in the voice's folder: the newest document whose bytes are not the ones put in or last copied back. One that cannot be fetched (too large,
 * unreadable) is passed over for the next; only when there is no other is that the answer. One still being written is waited for, never passed over.
 * `entry.safe` (name -> digest) says which bytes are in the folder; `entry.seen` (name -> what was last read of it) spares fetching a file that has not changed.
 * @param {(request: object) => Promise<{ status: number, body: Buffer }>} ask one request to the desktop's front
 * @param {{ only?: string, fresh?: boolean }} [options] `only` looks at one file of the desktop, by name
 * @returns {Promise<{ found: { name: string, sha256: string, bytes: Buffer | null } | null, files: { name: string }[], others: string[], ended: boolean }>}
 *   `bytes` is null for a file already fetched and kept as `entry.drafted`, unless `fresh`; `others` names, without fetching them, the other files not known to be in the folder.
 */
export async function unsaved(entry, ask, { only, fresh = false } = {}) {
  const { files, ended } = await listOf(ask);
  const candidates = files
    .filter((file) => only === undefined || file.name === only)
    .sort((a, b) => Number(EXPORTED.test(a.name)) - Number(EXPORTED.test(b.name)) || b.modified - a.modified);
  let found = null;
  let problem = null;
  const others = [];
  let looked = 0;
  for (const file of candidates) {
    const seen = entry.seen.get(file.name);
    const same = seen?.mark === markOf(file);
    if (same && entry.safe.get(file.name) === seen.sha256) continue;
    if (found || looked >= LOOKED) {
      others.push(file.name);
      continue;
    }
    if (same && !fresh && entry.drafted?.name === file.name && entry.drafted.sha256 === seen.sha256) {
      found = { name: file.name, sha256: seen.sha256, bytes: null };
      continue;
    }
    looked += 1;
    let bytes;
    try {
      bytes = await fetched(ask, file);
    } catch (error) {
      if (error.unfinished) throw error;
      problem ??= error;
      others.push(file.name);
      continue;
    }
    const sha256 = digest(bytes);
    entry.seen.set(file.name, { mark: markOf(file), sha256 });
    if (entry.safe.get(file.name) !== sha256) found = { name: file.name, sha256, bytes };
  }
  if (!found && problem) throw problem;
  return { found, files, others, ended };
}

/**
 * Writes what was saved into the voice's folder. The original is replaced only when the desktop was opened to change it, the file saved is that one and the original is as it was. Every
 * other time the result is a new file beside it, and each file of the desktop has its own: the first copy makes it under a free name, the later ones update it while it is as this opening
 * wrote it. A document saved under another name is another file. `entry.out` records that, and goes with the draft: the file made of each of the desktop's (`made`), the name copied last
 * (`last`) and whether the original was found changed (`lost`).
 * @returns {Promise<{ ok: true, path: string, size: number, replaced: boolean, updated?: true, previousVersion?: string, why?: string } | { ok: false, error: string }>}
 */
export async function copyInto(workspace, owner, entry, { name, bytes, sha256 }) {
  const source = entry.source;
  const opened = source ? posix.basename(source.path) : null;
  const kind = extname(name).toLowerCase();
  const sameKind = opened !== null && kind === extname(opened).toLowerCase();
  if (name !== opened && UNREADABLE_NAME.test(name)) return { ok: false, error: "that file's name has characters that change how it reads: save it under another name in the desktop" };
  if (!sameKind && !SAVED.test(kind)) return { ok: false, error: `${JSON.stringify(name)} is not a document: it was not copied` };
  const why = [];
  const done = (saved, extra) => {
    entry.out.last = name;
    return { ok: true, path: saved.path, size: saved.size, ...extra, ...(saved.previousVersion ? { previousVersion: saved.previousVersion } : {}), ...(why.length ? { why: why.join("; ") } : {}) };
  };
  if (opened !== null && name !== opened) why.push(`it was saved in the desktop as ${JSON.stringify(name)}, not as ${opened}, so the original was left as it is`);
  else if (entry.replace && !entry.out.lost) {
    const saved = await workspace.save(owner, { path: source.path, buffer: bytes, overwrite: true, expect: source.sha256 });
    if (saved.ok) {
      entry.source = { ...source, sha256 };
      return done(saved, { replaced: true });
    }
    if (!saved.changed) return { ok: false, error: saved.error };
    entry.out.lost = true;
    why.push("the original changed, moved or went away since it was opened, so it was not replaced");
  }
  const made = entry.out.made.get(name);
  if (made) {
    const saved = await workspace.save(owner, { path: made.path, buffer: bytes, overwrite: true, expect: made.sha256 });
    if (saved.ok) {
      entry.out.made.set(name, { path: saved.path, sha256 });
      return done(saved, { replaced: false, updated: true });
    }
    if (!saved.changed) return { ok: false, error: saved.error };
    why.push(`${made.path}, copied back before, was changed, moved or deleted since, so this is a new file`);
  } else if (entry.out.last !== null && entry.out.last !== name) {
    why.push(`it was saved as ${JSON.stringify(name)} this time, not as ${JSON.stringify(entry.out.last)}, so it is another file`);
  }
  let wanted = entry.as ?? sanitizeSegment(name);
  // A name never says another kind than the file is.
  if (extname(wanted).toLowerCase() !== kind) {
    wanted = `${wanted.slice(0, wanted.length - extname(wanted).length)}${extname(name)}`;
    why.push(`it was saved as a ${kind || "file with no extension"} file, so it is named ${wanted}`);
  }
  if (!plainName(wanted)) return { ok: false, error: "that file's name is not one a file can have here: save it under another name in the desktop" };
  const folder = source ? posix.dirname(source.path) : ".";
  for (let n = 1; n <= FREE_NAMES; n++) {
    const saved = await workspace.save(owner, { path: posix.join(folder, n === 1 ? wanted : `${n}-${wanted}`), buffer: bytes });
    if (saved.ok) {
      entry.out.made.set(name, { path: saved.path, sha256 });
      return done(saved, { replaced: false });
    }
    if (!saved.taken) return { ok: false, error: saved.error };
  }
  return { ok: false, error: `there is no free name for ${wanted} in its folder: move or delete some of its copies` };
}
