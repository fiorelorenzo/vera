// The files a library skill carries besides its SKILL.md (LOR-925): scripts, templates, loose notes, binary assets, and the
// `references/*.md` the format always had (a subset of these). This module says which files are text (and so scanned by the lint), how a
// request's `{ path, content | contentBase64 }` becomes bytes, and how a skill folder on disk is read, so the library, the HTTP routes and the
// importer agree.
//
// What a path may look like is `skillFilePathProblem` (`@assistant/core/library-layout.mjs`: four folders of `[A-Za-z0-9._-]`, no dotfile), the one
// rule the head's loader, the library and what stages a skill for a run all hold. A symlink is never carried: the head's loader refuses a skill
// directory that holds one, and a refused skill fails the whole load.
import { isUtf8 } from "node:buffer";
import { lstatSync, readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { SKILL_FILE } from "./skill-format.mjs";

/** Text the lint reads (the safety scans run over it); every other extension is kept as it is and only listed. */
export const TEXT_EXTENSIONS = Object.freeze([".md", ".txt", ".sh", ".py", ".mjs", ".js", ".ts", ".json", ".yaml", ".yml", ".toml"]);
const SCRIPT_EXTENSIONS = new Set([".sh", ".py", ".mjs", ".js", ".ts"]);
const DOC_EXTENSIONS = new Set([".md", ".txt"]);

/** The extension of a path's last segment, lowercase with its dot, or "". */
export function extensionOf(path) {
  const base = String(path).split("/").pop() ?? "";
  const dot = base.lastIndexOf(".");
  return dot > 0 ? base.slice(dot) : "";
}

/** Whether the lint reads this file as text. */
export const isTextPath = (path) => TEXT_EXTENSIONS.includes(extensionOf(path));

/** `doc` (prose: the style rules apply), `script` (code), `data` (configuration) or `other` (kept as it is, never read as text). */
export function fileKind(path) {
  const ext = extensionOf(path);
  if (DOC_EXTENSIONS.has(ext)) return "doc";
  if (SCRIPT_EXTENSIONS.has(ext)) return "script";
  return TEXT_EXTENSIONS.includes(ext) ? "data" : "other";
}

/** Strict standard base64: what `Buffer.from(text, "base64")` reads back to the same text (it otherwise skips what it does not understand). */
const isBase64 = (text) => typeof text === "string" && Buffer.from(text, "base64").toString("base64") === text;

/**
 * A request's files as bytes: `{ path, content }` (text, UTF-8) or `{ path, contentBase64 }`. A text file (`isTextPath`) must be valid UTF-8.
 * @param {unknown} list
 * @returns {{ files: Array<{ path: string, data: Buffer }>, problems: string[] }}
 */
export function decodeFiles(list) {
  const problems = [];
  const files = [];
  if (!Array.isArray(list)) return { files, problems: ["files must be a list of { path, content | contentBase64 }"] };
  for (const item of list) {
    const path = item?.path;
    const shown = JSON.stringify(String(path ?? "").slice(0, 80));
    if (item === null || typeof item !== "object" || typeof path !== "string") {
      problems.push("every file is { path, content } or { path, contentBase64 }");
      continue;
    }
    const hasText = item.content !== undefined;
    const hasBase64 = item.contentBase64 !== undefined;
    if (hasText === hasBase64) {
      problems.push(`file ${shown} needs exactly one of content and contentBase64`);
      continue;
    }
    let data;
    if (hasText) {
      if (typeof item.content !== "string") {
        problems.push(`file ${shown}: content must be text`);
        continue;
      }
      data = Buffer.from(item.content, "utf8");
    } else {
      if (!isBase64(item.contentBase64)) {
        problems.push(`file ${shown}: contentBase64 is not base64`);
        continue;
      }
      data = Buffer.from(item.contentBase64, "base64");
      if (isTextPath(path) && !isUtf8(data)) {
        problems.push(`file ${shown} is a text file (${extensionOf(path)}) but is not valid UTF-8`);
        continue;
      }
    }
    files.push({ path, data });
  }
  return { files, problems };
}

/** The most folders a walk of a skill directory goes into, and the most entries it lists: a directory edited by hand is read, never trusted to be small. */
const WALK_DEPTH = 8;
const WALK_ENTRIES = 1000;

/**
 * Every regular file under a skill directory except its SKILL.md, by path relative to it, sorted. A symlink, a dotfile and anything that is not a regular file are
 * left out: the library never writes them, and the head's loader refuses a directory that holds a symlink.
 * @returns {Array<{ path: string, size: number }>}
 */
export function listFolder(dir) {
  const out = [];
  const walk = (rel, level) => {
    if (level > WALK_DEPTH || out.length >= WALK_ENTRIES) return;
    for (const entry of readdirSync(join(dir, rel), { withFileTypes: true })) {
      if (entry.name.startsWith(".") || entry.isSymbolicLink()) continue;
      const path = rel ? `${rel}/${entry.name}` : entry.name;
      if (entry.isDirectory()) walk(path, level + 1);
      else if (entry.isFile() && path !== SKILL_FILE) out.push({ path, size: lstatSync(join(dir, path)).size });
    }
  };
  walk("", 1);
  return out.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
}

/** One file of a skill folder as the API carries it: its text, or, for anything that is not valid UTF-8 text, its bytes in base64. */
export function readFolderFile(dir, { path, size }) {
  const bytes = readFileSync(join(dir, path));
  return isTextPath(path) && isUtf8(bytes) ? { path, size, content: bytes.toString("utf8") } : { path, size, contentBase64: bytes.toString("base64") };
}

/**
 * A skill's whole folder as it is handed out (a dispatched run's view, a machine's bundle): SKILL.md first, then every file `listFolder` finds, each
 * `{ path, content }` or `{ path, contentBase64 }`. This is the one reader of a skill folder: what the library stores under its rules and what a machine
 * receives are the same set of files. A file over `maxFileBytes` is left out, never cut (a library skill cannot hold one: it is refused when written; a
 * product or team skill edited by hand can).
 * @param {string} dir
 * @param {{ maxFileBytes?: number }} [options]
 * @returns {Array<{ path: string, content?: string, contentBase64?: string }>}
 */
export function readSkillFolder(dir, { maxFileBytes = Infinity } = {}) {
  const files = listFolder(dir)
    .filter((f) => f.size <= maxFileBytes)
    .map((f) => {
      const { size: _size, ...entry } = readFolderFile(dir, f);
      return entry;
    });
  return [{ path: SKILL_FILE, content: readFileSync(join(dir, SKILL_FILE), "utf8") }, ...files];
}
