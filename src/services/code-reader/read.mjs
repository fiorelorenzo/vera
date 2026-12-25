// Reading a copy at one commit: the tree, a search, a file by lines, history and who wrote each line. Everything comes from git's objects, so
// nothing is on disk to follow: a link is its target's text, a submodule is a name. Each answer is bounded, carries the commit and says in
// `leftOut` what it does not hold. Paths are the repository's own, and none leaves the linked folder.
import { posix } from "node:path";
import { CodeReaderError, complete } from "./errors.mjs";

export const READ_LIMITS = Object.freeze({
  entries: 1000,
  matches: 200,
  matchesPerFile: 50,
  /** A matched or blamed line is cut here, a read one at `readLineChars`. */
  lineChars: 400,
  readLineChars: 2000,
  readLines: 2000,
  blameLines: 500,
  answerBytes: 64 * 1024,
  logEntries: 100,
  /** Past this many files, a count stops and says so. */
  files: 500_000,
  /** The size a regular expression may unfold to: its atoms, each as many times as its `{m,n}` say. */
  expressionAtoms: 2000,
});

const noHistory = (tooLarge) => (tooLarge ? "this repository is too large for its history to be copied" : "the history of this repository is not copied yet");
const invalid = (message) => new CodeReaderError("invalid", message);
const missing = (message) => new CodeReaderError("not_found", message);

const text = (buffer) => buffer.toString("utf8");
const cut = (line, chars) => (line.length > chars ? `${line.slice(0, chars)}…` : line);

/** A repository path as a caller may name it: no `..`, no leading `/`. The empty string is the root. */
function plain(path) {
  if (typeof path !== "string" || path.length > 4096 || path.includes("\0")) throw invalid("not a path");
  const clean = path.replace(/\/+$/, "");
  if (clean !== "" && clean.split("/").some((part) => part === "" || part === "." || part === "..")) throw invalid(`"${clean.slice(0, 80)}" is not a path of the repository`);
  return clean;
}

/** The path asked for, inside the linked folder; the folder itself when none is. */
function within(folder, path) {
  const root = plain(folder ?? "");
  if (path === undefined || path === "") return root;
  const clean = plain(path);
  if (root && clean !== root && !clean.startsWith(`${root}/`)) throw missing(`only ${root}/ of this repository is linked`);
  return clean;
}

/**
 * How many atoms an extended expression holds once every `{m,n}` is written out, which is what the matcher builds: a few nested counts make
 * millions of them out of twenty characters.
 */
function unfolded(expression) {
  const groups = [{ sum: 0, last: 0 }];
  const atom = (size) => {
    const group = groups.at(-1);
    group.sum += size;
    group.last = size;
  };
  for (let at = 0; at < expression.length; at += 1) {
    const char = expression[at];
    const count = char === "{" ? /^\{(\d*)(,(\d*))?\}/.exec(expression.slice(at)) : null;
    if (char === "\\") {
      at += 1;
      atom(1);
    } else if (char === "[") {
      // A bracket is one atom; a `]` right after its opening is one of its characters, and `[:name:]` holds one too.
      const open = /^\[\^?\]?(\[[:.=].*?[:.=]\]|[^\]])*\]?/.exec(expression.slice(at));
      at += open[0].length - 1;
      atom(1);
    } else if (char === "(") {
      groups.push({ sum: 0, last: 0 });
    } else if (char === ")" && groups.length > 1) {
      const group = groups.pop();
      atom(Math.max(1, group.sum));
    } else if (count && (count[1] || count[3])) {
      const times = count[2] && !count[3] ? Number(count[1]) + 1 : Number(count[3] || count[1]);
      const group = groups.at(-1);
      const size = group.last * Math.max(1, times);
      group.sum += size - group.last;
      group.last = size;
      at += count[0].length - 1;
    } else {
      atom(1);
    }
  }
  return groups.reduce((total, group) => total + group.sum, 0);
}

const literal = (path) => (path ? [`:(literal)${path}`] : []);
const atMost = (value, fallback, max) => (Number.isInteger(value) && value > 0 ? Math.min(value, max) : fallback);
const firstLine = (value, fallback = 1) => (Number.isInteger(value) && value > 0 ? value : fallback);

const TYPES = { "040000": "folder", "120000": "link", "160000": "submodule" };

/** `git ls-tree -z` records: `<mode> <type> <oid>\t<name>\0`. Names are compared as bytes, whatever they hold. */
function entriesOf(out) {
  const entries = [];
  let at = 0;
  for (let end = out.indexOf(0, at); end !== -1; at = end + 1, end = out.indexOf(0, at)) {
    const tab = out.indexOf(9, at);
    const [mode, , oid] = out.toString("latin1", at, tab).split(" ");
    entries.push({ type: TYPES[mode] ?? "file", oid, name: out.subarray(tab + 1, end) });
  }
  return entries;
}

/**
 * @param {ReturnType<import("./git.mjs").createGit>} git
 * @param {{ maxFileBytes: number }} copyLimits
 */
export function createReading(git, { maxFileBytes }) {
  const tooLarge = `over ${Math.round(maxFileBytes / 1024 ** 2)} MB, not copied`;

  /** The entry at `path`, or null. */
  async function entry(gitDir, commit, path) {
    if (path === "") return { type: "folder" };
    const parent = posix.dirname(path);
    // 128 is a parent that is no folder of this commit.
    const listed = complete(await git.read(gitDir, ["ls-tree", "-z", `${commit}:${parent === "." ? "" : parent}`], { maxBytes: 16 * 1024 * 1024 }), [0, 128]);
    if (listed.code === 128) return null;
    const name = Buffer.from(posix.basename(path));
    return entriesOf(listed.stdout).find((each) => each.name.equals(name)) ?? null;
  }

  /** The size of each blob, null for one that was too large to copy. */
  async function sizes(gitDir, oids) {
    if (oids.length === 0) return [];
    const checked = complete(await git.read(gitDir, ["cat-file", "--batch-check"], { input: `${oids.join("\n")}\n` }));
    return text(checked.stdout).trim().split("\n").map((line) => (line.endsWith(" missing") ? null : Number(line.split(" ")[2])));
  }

  /** A blob's bytes. */
  async function blob(gitDir, oid, maxBytes) {
    return complete(await git.read(gitDir, ["cat-file", "blob", oid], { maxBytes })).stdout;
  }

  /** The file at `path`, its size checked: `{ oid, size }`, with a null size when it was not copied. */
  async function file(gitDir, commit, path) {
    const found = await entry(gitDir, commit, path);
    if (!found) throw missing(`there is no ${path.slice(0, 200)} at this commit`);
    if (found.type === "folder") throw invalid("that is a folder");
    if (found.type === "submodule") return found;
    const [size] = await sizes(gitDir, [found.oid]);
    return { ...found, size };
  }

  return {
    /** `commit` when it is one of the branch's, else a refusal. */
    async resolve({ gitDir, head, history }, commit) {
      if (commit === undefined || commit === head) return head;
      if (!/^[0-9a-f]{40}$/.test(commit)) throw invalid("a commit is its 40 character id");
      // 1 is another line of history, 128 a commit the copy does not hold.
      if (history && complete(await git.read(gitDir, ["merge-base", "--is-ancestor", commit, head]), [0, 1, 128]).code === 0) return commit;
      throw missing("that commit is not on the linked branch (any more)");
    },

    /** The commit's date and how many files the linked folder holds. */
    async summary({ gitDir }, commit, folder) {
      const dated = complete(await git.read(gitDir, ["log", "-1", "--no-show-signature", "--format=%cI", commit]));
      const root = plain(folder ?? "");
      let files = 0;
      const counted = await git.read(gitDir, ["ls-tree", "-r", "-z", "--name-only", `${commit}:${root}`], {
        onData: (chunk) => {
          for (let at = chunk.indexOf(0); at !== -1; at = chunk.indexOf(0, at + 1)) files += 1;
          return files >= READ_LIMITS.files;
        },
      });
      // 128 is a linked folder the branch no longer has: no file of it. A count cut by time is a floor, said as such.
      if (!counted.timedOut) complete(counted, [0, 128]);
      return { commit, at: text(dated.stdout).trim(), files: Math.min(files, READ_LIMITS.files), truncated: counted.truncated || counted.timedOut };
    },

    async tree({ gitDir }, commit, { folder, path }) {
      const dir = within(folder, path);
      if (dir && (await entry(gitDir, commit, dir))?.type !== "folder") throw missing(`there is no folder ${dir.slice(0, 200)} at this commit`);
      const listed = complete(await git.read(gitDir, ["ls-tree", "-z", `${commit}:${dir}`], { maxBytes: 16 * 1024 * 1024 }), [0, 128]);
      if (listed.code === 128) throw missing("that folder is not at this commit");
      const all = entriesOf(listed.stdout);
      const shown = all.slice(0, READ_LIMITS.entries);
      const blobs = shown.filter((each) => each.type === "file");
      const measured = await sizes(gitDir, blobs.map((each) => each.oid));
      blobs.forEach((each, index) => {
        each.size = measured[index];
      });
      const leftOut = [];
      if (all.length > shown.length || listed.truncated) leftOut.push(`${all.length - shown.length}${listed.truncated ? " or more" : ""} entries of this folder`);
      const large = blobs.filter((each) => each.size === null).length;
      if (large) leftOut.push(`the content of ${large} files ${tooLarge}`);
      return { commit, path: dir, entries: shown.map(({ name, type, size }) => ({ name: text(name), type, ...(typeof size === "number" ? { size } : {}) })), leftOut };
    },

    /**
     * Lines that match `query`, a text or (`regex`) an extended regular expression, under `path`, in files whose name matches `glob`.
     * Only what the repository tracks is searched, so what it ignores is not there.
     */
    async search({ gitDir }, commit, { folder, query, regex = false, ignoreCase = false, path, glob }) {
      if (typeof query !== "string" || query.length === 0 || query.length > 500 || /[\n\0]/.test(query)) throw invalid("a search is one line of up to 500 characters");
      if (regex && unfolded(query) > READ_LIMITS.expressionAtoms) throw invalid("that expression repeats too much: lower the numbers in its braces");
      const dir = within(folder, path);
      let spec = literal(dir);
      if (glob !== undefined) {
        const pattern = plain(glob);
        if (!pattern) throw invalid("a file pattern is needed");
        const base = dir ? `${dir.replace(/[*?[\]\\]/g, "\\$&")}/` : "";
        spec = [`:(glob)${base}${pattern.includes("/") ? pattern : `**/${pattern}`}`];
      }
      const matches = [];
      let bytes = 0;
      let rest = Buffer.alloc(0);
      let full = false;
      const prefix = commit.length + 1;
      const result = await git.read(
        gitDir,
        ["grep", "-n", "-I", "-z", "--no-color", "--full-name", "--no-textconv", `--max-count=${READ_LIMITS.matchesPerFile}`, regex ? "-E" : "-F", ...(ignoreCase ? ["-i"] : []), "-e", query, commit, "--", ...spec],
        {
          onData: (chunk) => {
            // `<commit>:<path>\0<line>\0<text>\n`, and a path may hold a newline.
            rest = rest.length ? Buffer.concat([rest, chunk]) : chunk;
            let at = 0;
            for (;;) {
              const name = rest.indexOf(0, at);
              const number = name === -1 ? -1 : rest.indexOf(0, name + 1);
              const end = number === -1 ? -1 : rest.indexOf(10, number + 1);
              if (end === -1) break;
              const match = { path: rest.toString("utf8", at + prefix, name), line: Number(rest.toString("latin1", name + 1, number)), text: cut(rest.toString("utf8", number + 1, Math.min(end, number + 1 + 4 * READ_LIMITS.lineChars)), READ_LIMITS.lineChars) };
              at = end + 1;
              bytes += match.path.length + match.text.length;
              if (matches.length >= READ_LIMITS.matches || bytes > READ_LIMITS.answerBytes) return (full = true);
              matches.push(match);
            }
            rest = rest.subarray(at);
            // One line with no end in sight: a minified file. Nothing is kept of it.
            return (full = rest.length > 4 * 1024 * 1024);
          },
        },
      );
      // 1 is "nothing matched"; 128 with an expression is one git cannot compile.
      if (regex && result.code === 128 && !/unable to read/.test(result.stderr)) throw invalid("that is not a regular expression git accepts");
      if (!result.timedOut) complete(result, [0, 1]);
      const leftOut = [];
      if (full) leftOut.push("more matches: narrow the search");
      if (result.timedOut) leftOut.push("the search was stopped before the whole tree was read: narrow it");
      const unread = new Set(result.stderr.match(/unable to read [0-9a-f]{40}/g) ?? []);
      // git says it for every such file; past what is kept of its errors the count is a floor.
      if (unread.size) leftOut.push(`${unread.size}${result.stderr.length >= 16_000 ? " or more" : ""} files ${tooLarge}`);
      if (matches.some((match, index) => index >= READ_LIMITS.matchesPerFile - 1 && matches[index - READ_LIMITS.matchesPerFile + 1].path === match.path)) {
        leftOut.push(`matches past the first ${READ_LIMITS.matchesPerFile} of a file`);
      }
      return { commit, matches, leftOut };
    },

    /** Lines `from` to `to` of a file, counted from 1. */
    async read({ gitDir }, commit, { folder, path, from, to }) {
      const name = within(folder, path);
      if (!name) throw invalid("a file is needed");
      const found = await file(gitDir, commit, name);
      const answer = { commit, path: name };
      if (found.type === "submodule") return { ...answer, kind: "submodule", leftOut: ["a submodule's files are not copied"] };
      if (found.size === null) return { ...answer, kind: "large", leftOut: [`the file is ${tooLarge}`] };
      const bytes = await blob(gitDir, found.oid, maxFileBytes);
      if (found.type === "link") return { ...answer, kind: "link", target: cut(text(bytes), READ_LIMITS.readLineChars), leftOut: ["a link is not followed"] };
      if (bytes.subarray(0, 8000).includes(0)) return { ...answer, kind: "binary", size: found.size, leftOut: ["a binary file"] };
      const all = text(bytes).split("\n");
      if (all.at(-1) === "") all.pop();
      const start = firstLine(from);
      const end = Math.min(all.length, firstLine(to, start + READ_LIMITS.readLines - 1), start + READ_LIMITS.readLines - 1);
      const lines = [];
      let size = 0;
      for (let index = start - 1; index < end; index += 1) {
        const line = cut(all[index], READ_LIMITS.readLineChars);
        size += line.length + 1;
        if (size > READ_LIMITS.answerBytes) break;
        lines.push(line);
      }
      const last = start + lines.length - 1;
      const leftOut = last < all.length || start > 1 ? [`lines outside ${start}-${Math.max(last, start)} of ${all.length}`] : [];
      return { ...answer, kind: "file", from: start, to: last, total: all.length, lines, leftOut };
    },

    /** The commits that changed `path` (all of them without one), newest first. */
    async log({ gitDir, history, tooLarge: oversize }, commit, { folder, path, limit }) {
      const count = atMost(limit, 20, READ_LIMITS.logEntries);
      const out = await git.read(gitDir, ["log", "-z", "--no-show-signature", "--no-decorate", "--no-renames", `--max-count=${count + 1}`, "--format=%H%x00%cI%x00%an%x00%s", commit, "--", ...literal(within(folder, path))], { maxBytes: 1024 * 1024 });
      if (!out.timedOut) complete(out);
      const fields = text(out.stdout).split("\0");
      const commits = [];
      for (let at = 0; at + 3 < fields.length; at += 4) {
        commits.push({ commit: fields[at].trim(), at: fields[at + 1], author: cut(fields[at + 2], 100), subject: cut(fields[at + 3], READ_LIMITS.lineChars) });
      }
      const leftOut = [];
      if (commits.length > count) leftOut.push("older commits");
      if (out.timedOut || out.truncated) leftOut.push("the history was not read to its end");
      if (!history) leftOut.push(`${noHistory(oversize)}: only the last commit is known`);
      return { commit, commits: commits.slice(0, count), leftOut };
    },

    /** Which commit last wrote each of the lines `from` to `to`. */
    async blame({ gitDir, history, tooLarge: oversize }, commit, { folder, path, from, to }) {
      const name = within(folder, path);
      if (!name) throw invalid("a file is needed");
      if (!history) throw new CodeReaderError(oversize ? "too_large" : "unavailable", noHistory(oversize));
      const found = await file(gitDir, commit, name);
      if (found.type !== "file" || found.size === null) throw invalid(found.size === null ? `the file is ${tooLarge}` : "only a file has lines");
      const start = firstLine(from);
      const end = Math.max(start, Math.min(firstLine(to, start + 199), start + READ_LIMITS.blameLines - 1));
      const attributed = (...more) => git.read(gitDir, ["blame", "--line-porcelain", "--no-textconv", ...more, `-L${start},${end}`, commit, "--", name], { maxBytes: 4 * 1024 * 1024 });
      // A version git needs and the copy does not hold, because it was too large.
      const lacks = (result) => result.code === 128 && /unable to read|cannot read blob/i.test(result.stderr);
      let out = await attributed();
      // To tell whether the file was renamed, git reads what that commit removed: without one of those, ask about this name alone.
      const unfollowed = lacks(out);
      if (unfollowed) out = await attributed("--no-follow");
      if (lacks(out)) throw new CodeReaderError("too_large", "an earlier version of this file was too large to be copied, so who wrote its lines cannot be told");
      if (out.timedOut) throw new CodeReaderError("too_large", "the history of this file is too long to read: ask for fewer lines");
      const short = /has only (\d+) lines?/.exec(out.stderr)?.[0];
      if (out.code === 128 && short) throw invalid(short);
      complete(out);
      // git follows a file to where it came from: what was written outside the linked folder keeps its text and nothing else.
      const root = plain(folder ?? "");
      const commits = {};
      const lines = [];
      let current = null;
      let size = 0;
      let outside = false;
      for (const row of text(out.stdout).split("\n")) {
        const header = /^([0-9a-f]{40}) \d+ (\d+)/.exec(row);
        if (header) {
          current = { line: Number(header[2]), commit: header[1], details: {} };
        } else if (current && row.startsWith("\t")) {
          const line = cut(row.slice(1), READ_LIMITS.lineChars);
          size += line.length;
          if (size > READ_LIMITS.answerBytes) break;
          // A name git had to quote starts with `"`.
          const from = current.path.replace(/^"/, "");
          if (root && !from.startsWith(`${root}/`)) {
            outside = true;
            lines.push({ line: current.line, outside: true, text: line });
          } else {
            commits[current.commit] ??= current.details;
            lines.push({ line: current.line, commit: current.commit, text: line });
          }
        } else if (current) {
          if (row.startsWith("author ")) current.details.author = cut(row.slice(7), 100);
          else if (row.startsWith("committer-time ")) current.details.at = new Date(Number(row.slice(15)) * 1000).toISOString();
          else if (row.startsWith("summary ")) current.details.subject = cut(row.slice(8), READ_LIMITS.lineChars);
          else if (row.startsWith("filename ")) current.path = row.slice(9);
        }
      }
      const leftOut = out.truncated || size > READ_LIMITS.answerBytes ? [`lines past ${lines.at(-1)?.line ?? start}`] : [];
      if (outside) leftOut.push(`who wrote the lines that came from outside ${root}/, and when`);
      if (unfollowed) leftOut.push("what the file was called before: a file needed to tell was too large to be copied");
      return { commit, path: name, lines, commits, leftOut };
    },
  };
}
