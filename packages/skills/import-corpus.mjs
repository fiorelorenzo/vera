// Reads a skills corpus laid out as `<dir>/skills/<name>/SKILL.md` (LOR-925) into what `assistant library import` puts in a person's library. Pure
// reading: nothing is written and nothing is sent here, so a dry run and a real run read the same corpus the same way.
//
//   authored    a skill whose `metadata.origin` is `authored` (or absent): imported with its whole folder, `agents: true`, no voices, `origin: authored`,
//               `metadata.source` kept as the library skill's `source`, and every other corpus key (`version`, `updated`, `status`, `audit_ack`,
//               `lint_allow`) dropped; the names given as machine skills are restricted to that machine
//   vendored    `metadata.origin: vendored:<who>`: listed, never imported (its upstream becomes a source of the library)
//   deprecated  `metadata.status: deprecated`: skipped and listed
//   symlink     a skill directory that is a symlink (a product skill linked in): skipped
//
// `<dir>/shared.md` is split by its top-level headings into the three always-on files, and a machine's notes are read from `<dir>/devbox.md` or a file named.
import { isUtf8 } from "node:buffer";
import { existsSync, lstatSync, readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { isTextPath } from "./library-files.mjs";
import { SKILL_FILE, parseSkillMd } from "./skill-format.mjs";

/** What a folder may hold before it is not read at all: the library's own limit is 2,000,000 bytes, so a folder far over that is refused without reading it into memory. */
const READ_CAP_BYTES = 8_000_000;

/** A section heading's text, as the corpus's own headings are matched: lowercase, no trailing colon. */
const titleOf = (heading) => heading.replace(/^#+\s*/, "").replace(/\s*#+\s*$/, "").trim().replace(/:$/, "").toLowerCase();

/**
 * Splits `shared.md` into the three always-on files. Sections are cut at the corpus's top-level headings: the shallowest heading level that occurs
 * at least twice (a document with one `#` title over `##` sections is cut at `##`), or the shallowest level when none repeats. The section called
 * "Who you are working for" is `profile`, the one called "Writing style" is `writing` (each matched by its start, so "Writing style for repo-facing text (...)" is it), every other section is `rules` in its original order; text before
 * the first section is kept in `rules` unless it is only a title. A file with no sections is all `rules`. An empty part is left out.
 * @param {string} text
 * @returns {{ profile?: string, rules?: string, writing?: string }}
 */
export function splitShared(text) {
  const lines = String(text ?? "").replace(/\r\n/g, "\n").split("\n");
  // Headings outside fenced code blocks.
  const headings = [];
  let fence = null;
  lines.forEach((line, index) => {
    const mark = /^\s{0,3}(`{3,}|~{3,})/.exec(line);
    if (mark) {
      if (!fence) fence = mark[1][0];
      else if (mark[1][0] === fence) fence = null;
      return;
    }
    if (fence) return;
    const heading = /^(#{1,6})\s+\S/.exec(line);
    if (heading) headings.push({ index, level: heading[1].length, title: titleOf(line) });
  });
  const counts = new Map();
  for (const h of headings) counts.set(h.level, (counts.get(h.level) ?? 0) + 1);
  const levels = [...counts.keys()].sort((a, b) => a - b);
  const level = levels.find((l) => counts.get(l) >= 2) ?? levels[0];
  const cuts = headings.filter((h) => h.level === level);
  const sections = cuts.map((h, i) => ({ title: h.title, text: lines.slice(h.index, i + 1 < cuts.length ? cuts[i + 1].index : lines.length).join("\n").trim() }));
  const preamble = cuts.length ? lines.slice(0, cuts[0].index).join("\n").trim() : lines.join("\n").trim();
  const out = { profile: [], rules: [], writing: [] };
  const onlyATitle = /^#{1,6}\s+\S[^\n]*$/.test(preamble);
  if (preamble && !onlyATitle) out.rules.push(preamble);
  for (const section of sections) {
    if (section.title.startsWith("who you are working for")) out.profile.push(section.text);
    else if (section.title.startsWith("writing style")) out.writing.push(section.text);
    else out.rules.push(section.text);
  }
  const result = {};
  for (const [file, parts] of Object.entries(out)) if (parts.length) result[file] = `${parts.join("\n\n")}\n`;
  return result;
}

/** One file of a skill folder as the library API takes it: text for a text file that is valid UTF-8, base64 for anything else. */
function fileOf(path, bytes) {
  return isTextPath(path) && isUtf8(bytes) ? { path, content: bytes.toString("utf8") } : { path, contentBase64: bytes.toString("base64") };
}

/**
 * Every regular file under a skill directory except its SKILL.md, read into memory, and what was left out and why. A symlink and a dotfile are never carried.
 * @returns {{ files: Array<{ path: string, content?: string, contentBase64?: string }>, left: Array<{ path: string, reason: string }>, bytes: number, unreadable: string | null }}
 */
function readFolder(dir) {
  const files = [];
  const left = [];
  let bytes = 0;
  let unreadable = null;
  const walk = (rel) => {
    for (const entry of readdirSync(join(dir, rel), { withFileTypes: true }).sort((a, b) => (a.name < b.name ? -1 : 1))) {
      const path = rel ? `${rel}/${entry.name}` : entry.name;
      if (entry.name.startsWith(".")) left.push({ path, reason: "a dotfile" });
      else if (entry.isSymbolicLink()) left.push({ path, reason: "a symlink" });
      else if (entry.isDirectory()) walk(path);
      else if (entry.isFile() && path !== SKILL_FILE) {
        const size = lstatSync(join(dir, path)).size;
        bytes += size;
        if (bytes > READ_CAP_BYTES) {
          unreadable ??= `the folder is over ${READ_CAP_BYTES} bytes: not read`;
          continue;
        }
        files.push(fileOf(path, readFileSync(join(dir, path))));
      } else if (!entry.isFile()) left.push({ path, reason: "not a regular file" });
    }
  };
  walk("");
  return { files, left, bytes, unreadable };
}

/**
 * @param {string} from  the corpus directory (holding `skills/`, and perhaps `shared.md` and `devbox.md`)
 * @param {{ machine?: string | null, machineSkills?: string[], notesFile?: string | null }} [options]
 *   `machineSkills` are the skills that are about one machine (`machines: [machine]`); `notesFile` replaces `<dir>/devbox.md` as the machine's notes.
 * @returns {{
 *   skills: Array<{ name: string, description: string, body: string, source: string | undefined, machines: string[] | null, files: Array<{ path: string }>, left: Array<{ path: string, reason: string }>, unreadable: string | null }>,
 *   vendored: Array<{ name: string, origin: string }>,
 *   lenient: string[],  the skills whose frontmatter is not strict YAML and was read as the coding agents read it (the rest of the line is the value)
 *   skipped: Array<{ name: string, reason: string }>,
 *   unknownMachineSkills: string[],
 *   rules: { profile?: string, rules?: string, writing?: string },
 *   notes: string | null,
 * }}
 */
export function readCorpus(from, { machine = null, machineSkills = [], notesFile = null } = {}) {
  const root = join(from, "skills");
  if (!existsSync(root)) throw new Error(`no skills directory in ${from}: a corpus holds <dir>/skills/<name>/SKILL.md`);
  const skills = [];
  const vendored = [];
  const skipped = [];
  const lenient = [];
  const seen = new Set();
  for (const entry of readdirSync(root, { withFileTypes: true }).sort((a, b) => (a.name < b.name ? -1 : 1))) {
    const name = entry.name;
    if (name.startsWith(".")) continue;
    const path = join(root, name);
    if (entry.isSymbolicLink() || lstatSync(path).isSymbolicLink()) {
      skipped.push({ name, reason: "a symlink (a product skill linked in)" });
      continue;
    }
    if (!entry.isDirectory()) continue;
    const file = join(path, SKILL_FILE);
    if (!existsSync(file) || lstatSync(file).isSymbolicLink()) {
      skipped.push({ name, reason: `no ${SKILL_FILE}` });
      continue;
    }
    const parsed = parseSkillMd(readFileSync(file, "utf8"), { lenient: true });
    if (parsed.error) {
      skipped.push({ name, reason: `${SKILL_FILE} cannot be read: ${parsed.error}` });
      continue;
    }
    const { frontmatter, body } = parsed;
    if (parsed.lenient) lenient.push(name);
    const meta = frontmatter.metadata && typeof frontmatter.metadata === "object" ? frontmatter.metadata : {};
    const origin = typeof meta.origin === "string" ? meta.origin : "authored";
    if (origin.startsWith("vendored:")) {
      vendored.push({ name, origin });
      continue;
    }
    if (origin !== "authored") {
      skipped.push({ name, reason: `origin "${origin.slice(0, 40)}" is neither authored nor vendored` });
      continue;
    }
    if (meta.status === "deprecated") {
      skipped.push({ name, reason: "deprecated" });
      continue;
    }
    if (typeof frontmatter.name === "string" && frontmatter.name !== name) {
      skipped.push({ name, reason: `the frontmatter name is "${frontmatter.name.slice(0, 60)}", not the directory's` });
      continue;
    }
    seen.add(name);
    const folder = readFolder(path);
    skills.push({
      name,
      description: typeof frontmatter.description === "string" ? frontmatter.description.trim() : "",
      body,
      source: typeof meta.source === "string" && meta.source.trim() ? meta.source.trim() : undefined,
      machines: machine && machineSkills.includes(name) ? [machine] : null,
      files: folder.files,
      left: folder.left,
      unreadable: folder.unreadable,
    });
  }

  const sharedFile = join(from, "shared.md");
  const rules = existsSync(sharedFile) ? splitShared(readFileSync(sharedFile, "utf8")) : {};
  const notesPath = notesFile ?? join(from, "devbox.md");
  if (notesFile && !existsSync(notesFile)) throw new Error(`the notes file ${notesFile} does not exist`);
  const notes = existsSync(notesPath) ? readFileSync(notesPath, "utf8") : null;
  return { skills, vendored, skipped, lenient, unknownMachineSkills: machineSkills.filter((n) => !seen.has(n)), rules, notes };
}
