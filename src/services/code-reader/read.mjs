// Reading a copy at one commit: the tree, a search, a file by lines, history and who wrote each line. Everything comes from git's objects, so
// nothing is on disk to follow: a link is its target's text, a submodule is a name. Each answer is bounded, carries the commit and says in
// `leftOut` what it does not hold. Paths are the repository's own, and none leaves the linked folder.
import { posix } from "node:path";
import { CHECK } from "../../shared/code-check.mjs";
import { CodeReaderError, complete } from "./errors.mjs";
import { definitionTest } from "./definitions.mjs";
import { TAR_END, tarHeader, tarPadding } from "./tar.mjs";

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
  treeLines: 300,
  definitions: 30,
  uses: 100,
  usesPerFile: 8,
  changedFiles: 100,
  /** The patches of one commit, in characters: of all its files, and of one. */
  patchChars: 30_000,
  patchCharsPerFile: 12_000,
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

/** `a/{b,c}/*.{js,ts}` as each pattern it stands for: git's own matching has no braces. */
function braces(pattern) {
  const group = /\{([^{}]*,[^{}]*)\}/.exec(pattern);
  if (!group) return [pattern];
  const all = group[1].split(",").flatMap((choice) => braces(`${pattern.slice(0, group.index)}${choice}${pattern.slice(group.index + group[0].length)}`));
  if (all.length > 32) throw invalid("that pattern stands for too many: name fewer alternatives");
  return all;
}

/** The pathspec of a search: the folder or file asked for, or the files under it that match `glob`. */
function searched(folder, path, glob) {
  const dir = within(folder, path);
  if (glob === undefined) return literal(dir);
  let pattern = plain(glob);
  const root = plain(folder ?? "");
  // Paths are the repository's own everywhere, so a pattern may start with the linked folder too.
  if (root && !dir.slice(root.length) && pattern.startsWith(`${root}/`)) pattern = pattern.slice(root.length + 1);
  if (!pattern) throw invalid("a file pattern is needed");
  const base = dir ? `${dir.replace(/[*?[\]\\]/g, "\\$&")}/` : "";
  return braces(pattern).map((each) => `:(glob)${base}${each.includes("/") ? each : `**/${each}`}`);
}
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
    entries.push({ mode, type: TYPES[mode] ?? "file", oid, name: out.subarray(tab + 1, end) });
  }
  return entries;
}

/** How much of the files of an archive is read from git at once. */
const BATCH_BYTES = 8 * 1024 ** 2;
const BATCH_FILES = 500;
const LINK_DEPTH = 40;

/**
 * Whether a link of the tree ends inside it, following the tree's other links on the way as a filesystem would. `links` is path to
 * target, both as latin1 text of git's bytes.
 */
function staysInside(path, links) {
  const parts = path.split("/").slice(0, -1);
  const queue = links.get(path).split("/");
  if (queue[0] === "") return false;
  for (let followed = 0; queue.length > 0; ) {
    const part = queue.shift();
    if (part === "" || part === ".") continue;
    if (part === "..") {
      if (parts.length === 0) return false;
      parts.pop();
      continue;
    }
    parts.push(part);
    const target = links.get(parts.join("/"));
    if (target === undefined) continue;
    if (target.startsWith("/") || (followed += 1) > LINK_DEPTH) return false;
    parts.pop();
    queue.unshift(...target.split("/"));
  }
  return true;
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

  /** The bytes of these blobs, in their order, a bounded batch at a time. */
  async function* blobs(gitDir, files) {
    for (let start = 0; start < files.length; ) {
      let end = start;
      let bytes = 0;
      while (end < files.length && end - start < BATCH_FILES && (end === start || bytes + files[end].size <= BATCH_BYTES)) bytes += files[end++].size;
      const batch = files.slice(start, end);
      const out = complete(await git.read(gitDir, ["cat-file", "--batch"], { input: `${batch.map((each) => each.oid).join("\n")}\n`, maxBytes: bytes + batch.length * 128 }));
      let at = 0;
      for (const each of batch) {
        at = out.stdout.indexOf(10, at) + 1;
        const content = out.stdout.subarray(at, at + each.size);
        if (at === 0 || content.length !== each.size) throw new CodeReaderError("unavailable", "the copy could not be read");
        yield content;
        at += each.size + 1;
      }
      start = end;
    }
  }

  /**
   * The tree of one commit, under the linked folder, as a tar archive made from git's objects: no checkout, so no hook, filter or
   * attribute of the repository has a say. A link whose target leaves the tree, a submodule and a file too large to have been copied
   * are left out and said. `chunks()` is the archive's bytes, `tarBytes` of them in all.
   */
  async function archive(gitDir, commit, { folder }) {
    const root = within(folder, undefined);
    const listed = complete(await git.read(gitDir, ["ls-tree", "-r", "-z", "--full-tree", `${commit}:${root}`], { maxBytes: 16 * 1024 * 1024 }), [0, 128]);
    if (listed.code === 128) throw missing(`there is no ${root} at this commit`);
    const tooMuch = () => new CodeReaderError("too_large", `this tree is over what a check copies (${CHECK.files} files, ${CHECK.bytes / 1024 ** 2} MB)`);
    if (listed.truncated) throw tooMuch();
    const all = entriesOf(listed.stdout).filter((each) => !each.name.toString("latin1").split("/").some((part) => part === "" || part === "." || part === ".."));
    if (all.length > CHECK.files) throw tooMuch();

    const blobEntries = all.filter((each) => each.type !== "submodule");
    const held = await sizes(gitDir, blobEntries.map((each) => each.oid));
    const kept = [];
    const large = [];
    let bytes = 0;
    blobEntries.forEach((each, index) => {
      if (held[index] === null) return void large.push(each);
      bytes += held[index];
      kept.push({ ...each, size: held[index] });
    });
    if (bytes > CHECK.bytes) throw tooMuch();

    const linked = kept.filter((each) => each.type === "link");
    const targets = [];
    for await (const content of blobs(gitDir, linked)) targets.push(Buffer.from(content));
    const links = new Map(linked.map((each, index) => [each.name.toString("latin1"), targets[index].toString("latin1")]));
    const outside = new Set(linked.filter((each) => !staysInside(each.name.toString("latin1"), links)));

    const prefix = Buffer.from(root ? `${root}/` : "");
    const full = (name) => (prefix.length ? Buffer.concat([prefix, name]) : name);
    const files = kept.filter((each) => each.type !== "link");
    const headers = [
      ...linked.filter((each) => !outside.has(each)).map((each) => tarHeader({ name: full(each.name), mode: 0o777, type: "2", link: Buffer.from(links.get(each.name.toString("latin1")), "latin1") })),
      ...files.map((each) => tarHeader({ name: full(each.name), size: each.size, mode: each.mode === "100755" ? 0o755 : 0o644, type: "0" })),
    ];
    const symlinks = headers.length - files.length;
    const fileBytes = files.reduce((sum, each) => sum + each.size, 0);
    const tarBytes = headers.reduce((sum, each) => sum + each.length, 0) + files.reduce((sum, each) => sum + each.size + tarPadding(each.size).length, 0) + TAR_END.length;

    const named = (list) => `${list.slice(0, 5).map((each) => full(each.name).toString("utf8")).join(", ")}${list.length > 5 ? ", ..." : ""}`;
    const submodules = all.filter((each) => each.type === "submodule");
    const leftOut = [
      ...(large.length ? [`${large.length} ${large.length === 1 ? "file" : "files"} ${tooLarge}: ${named(large)}`] : []),
      ...(submodules.length ? [`submodules: ${named(submodules)}`] : []),
      ...(outside.size ? [`links that leave the tree: ${named([...outside])}`] : []),
    ];

    async function* chunks() {
      yield* headers.slice(0, symlinks);
      let index = symlinks;
      for await (const content of blobs(gitDir, files)) {
        yield headers[index++];
        yield content;
        yield tarPadding(content.length);
      }
      yield TAR_END;
    }
    const missing = [...large, ...submodules, ...outside].slice(0, 5).map((each) => full(each.name).toString("utf8"));
    return { files: files.length + symlinks, bytes: fileBytes, tarBytes, leftOut, missing, chunks };
  }

  /**
   * `git grep` on one commit, its matches handed over one by one as `{ path, line, text }` until `onMatch` says it has enough.
   * `full` is that, `timedOut` a search stopped by its time, `unread` how many files were too large to be there.
   */
  async function grep(gitDir, commit, { args, spec, onMatch }) {
    let rest = Buffer.alloc(0);
    let full = false;
    const prefix = commit.length + 1;
    const result = await git.read(gitDir, ["grep", "-n", "-I", "-z", "--no-color", "--full-name", "--no-textconv", ...args, commit, "--", ...spec], {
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
          if (!onMatch(match)) return (full = true);
        }
        rest = rest.subarray(at);
        // One line with no end in sight: a minified file. Nothing is kept of it.
        return (full = rest.length > 4 * 1024 * 1024);
      },
    });
    const unread = new Set(result.stderr.match(/unable to read [0-9a-f]{40}/g) ?? []).size;
    // git says it for every such file; past what is kept of its errors the count is a floor.
    const leftOut = [];
    if (result.timedOut) leftOut.push("the search was stopped before the whole tree was read: narrow it");
    if (unread) leftOut.push(`${unread}${result.stderr.length >= 16_000 ? " or more" : ""} files ${tooLarge}`);
    return { result, full, leftOut };
  }

  /** The files of a commit that a diff can show: both sides small enough to have been copied. */
  async function readable(gitDir, files) {
    const oids = [...new Set(files.flatMap((each) => each.oids))];
    const measured = await sizes(gitDir, oids);
    const absent = new Set(oids.filter((_, index) => measured[index] === null));
    return files.filter((each) => !each.oids.some((oid) => absent.has(oid)));
  }

  return {
    archive: ({ gitDir }, commit, options) => archive(gitDir, commit, options),

    /** `commit` when it is one of the branch's (its id, or the first 7 characters of it or more), else a refusal. */
    async resolve({ gitDir, head, history }, commit) {
      if (commit === undefined || commit === head) return head;
      if (typeof commit !== "string" || !/^[0-9a-f]{7,40}$/.test(commit)) throw invalid("a commit is its id, 7 to 40 characters of it");
      let id = commit;
      if (commit.length < 40) {
        const parsed = complete(await git.read(gitDir, ["rev-parse", "--quiet", "--verify", `${commit}^{commit}`]), [0, 1, 128]);
        id = parsed.code === 0 ? text(parsed.stdout).trim() : "";
      }
      if (id === head) return head;
      // 1 is another line of history, 128 a commit the copy does not hold.
      if (history && id && complete(await git.read(gitDir, ["merge-base", "--is-ancestor", id, head]), [0, 1, 128]).code === 0) return id;
      throw new CodeReaderError("not_found", "that commit is not on the linked branch (any more)", "commit");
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

    /**
     * A folder's content, and that of its folders, level by level while the whole of a level fits in `treeLines`. Entries are named from
     * the folder asked for, each folder right before what is shown of it.
     */
    async tree({ gitDir }, commit, { folder, path }) {
      const dir = within(folder, path);
      if (dir && (await entry(gitDir, commit, dir))?.type !== "folder") throw missing(`there is no folder ${dir.slice(0, 200)} at this commit`);
      /** What the folders `under` hold, or the folder asked for when none is named. */
      const list = async (under) => {
        const listed = await git.read(gitDir, ["--literal-pathspecs", "ls-tree", "-z", `${commit}:${dir}`, ...under], { maxBytes: 16 * 1024 * 1024 });
        if (!listed.timedOut) complete(listed, [0, 128]);
        if (listed.code === 128) throw missing("that folder is not at this commit");
        return { entries: entriesOf(listed.stdout).map(({ type, oid, name }) => ({ type, oid, name: text(name) })), cut: listed.truncated || listed.timedOut };
      };
      const top = await list([]);
      let shown = top.entries.slice(0, READ_LIMITS.entries);
      const leftOut = [];
      if (top.entries.length > shown.length || top.cut) leftOut.push(`${top.entries.length - shown.length}${top.cut ? " or more" : ""} entries of this folder`);
      for (let level = shown; level.length && shown.length < READ_LIMITS.treeLines; ) {
        const under = level.filter((each) => each.type === "folder").map((each) => `${each.name}/`);
        if (under.length === 0) break;
        const next = await list(under);
        if (next.cut || shown.length + next.entries.length > READ_LIMITS.treeLines) break;
        level = next.entries;
        shown = shown.concat(level);
      }
      const blobs = shown.filter((each) => each.type === "file");
      const measured = await sizes(gitDir, blobs.map((each) => each.oid));
      blobs.forEach((each, index) => {
        each.size = measured[index];
      });
      const large = blobs.filter((each) => each.size === null).length;
      if (large) leftOut.push(`the content of ${large} files ${tooLarge}`);
      // A folder sorts as `name/`, so what it holds follows it.
      const key = (each) => (each.type === "folder" ? `${each.name}/` : each.name);
      shown.sort((a, b) => (key(a) < key(b) ? -1 : key(a) > key(b) ? 1 : 0));
      return { commit, path: dir, entries: shown.map(({ name, type, size }) => ({ name, type, ...(typeof size === "number" ? { size } : {}) })), leftOut };
    },

    /**
     * Lines that match `query`, a text or (`regex`) an extended regular expression, under `path`, in files whose name matches `glob`.
     * Only what the repository tracks is searched, so what it ignores is not there.
     */
    async search({ gitDir }, commit, { folder, query, regex = false, ignoreCase = false, path, glob }) {
      if (typeof query !== "string" || query.length === 0 || query.length > 500 || /[\n\0]/.test(query)) throw invalid("a search is one line of up to 500 characters");
      if (regex && unfolded(query) > READ_LIMITS.expressionAtoms) throw invalid("that expression repeats too much: lower the numbers in its braces");
      const matches = [];
      let bytes = 0;
      const { result, full, leftOut: unsearched } = await grep(gitDir, commit, {
        args: [`--max-count=${READ_LIMITS.matchesPerFile}`, regex ? "-E" : "-F", ...(ignoreCase ? ["-i"] : []), "-e", query],
        spec: searched(folder, path, glob),
        onMatch: (match) => {
          bytes += match.path.length + match.text.length;
          if (matches.length >= READ_LIMITS.matches || bytes > READ_LIMITS.answerBytes) return false;
          matches.push(match);
          return true;
        },
      });
      // 1 is "nothing matched"; 128 with an expression is one git cannot compile.
      if (regex && result.code === 128 && !/unable to read/.test(result.stderr)) throw invalid("that is not a regular expression git accepts");
      if (!result.timedOut) complete(result, [0, 1]);
      const leftOut = [...(full ? ["more matches: narrow the search"] : []), ...unsearched];
      // Stopped by its time, or by a line with no end, before anything matched: "nothing" would not be true.
      const unfinished = result.timedOut || (full && matches.length === 0);
      if (matches.some((match, index) => index >= READ_LIMITS.matchesPerFile - 1 && matches[index - READ_LIMITS.matchesPerFile + 1].path === match.path)) {
        leftOut.push(`matches past the first ${READ_LIMITS.matchesPerFile} of a file`);
      }
      return { commit, matches, leftOut, unfinished };
    },

    /**
     * Where the identifier `name` is defined and used: every line that holds it as a word, told apart by the patterns of the file's
     * language (`definitions.mjs`). Definitions are all looked for, uses are cut at `uses`, a few for each file.
     */
    async usages({ gitDir }, commit, { folder, name, path, glob }) {
      if (typeof name !== "string" || !/^[^\s\0]{1,200}$/.test(name)) throw invalid("a name is one identifier");
      const defines = definitionTest(name);
      const definitions = [];
      const uses = [];
      const perFile = new Map();
      let moreUses = 0;
      let moreDefinitions = false;
      const { result, full, leftOut: unsearched } = await grep(gitDir, commit, {
        args: ["-w", "-F", "-e", name],
        spec: searched(folder, path, glob),
        onMatch: (match) => {
          if (defines(match.path, match.text)) {
            if (definitions.length < READ_LIMITS.definitions) definitions.push(match);
            else moreDefinitions = true;
          } else {
            const seen = perFile.get(match.path) ?? 0;
            if (uses.length < READ_LIMITS.uses && seen < READ_LIMITS.usesPerFile) {
              uses.push(match);
              perFile.set(match.path, seen + 1);
            } else moreUses += 1;
          }
          // A word on every line of a large tree: the rest is only counted up to here.
          return moreUses < 20_000;
        },
      });
      if (!result.timedOut) complete(result, [0, 1]);
      const leftOut = [...unsearched];
      if (moreDefinitions) leftOut.push("more definitions: narrow with path");
      if (moreUses) leftOut.push(`${moreUses}${full ? " or more" : ""} more uses: narrow with path`);
      // Stopped before the last file: a definition may be in what was not read.
      const unfinished = result.timedOut || full;
      if (full) leftOut.push("not every file with it was read, so definitions may be missing: narrow with path");
      return { commit, definitions, uses, leftOut, unfinished };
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

    /**
     * What the commit `commit` changed, against its first parent: its message, its files and their patches, bounded. `path` narrows to
     * a file or a folder.
     */
    async changes({ gitDir, history, tooLarge: oversize }, commit, { folder, path }) {
      if (!history) throw new CodeReaderError(oversize ? "too_large" : "unavailable", noHistory(oversize));
      const described = complete(await git.read(gitDir, ["log", "-1", "--no-show-signature", "--format=%P%x00%cI%x00%an%x00%B", commit], { maxBytes: 64 * 1024 }));
      const [parents, at, author, message = ""] = text(described.stdout).split("\0");
      const parent = parents.split(" ")[0];
      const range = parent ? [parent, commit] : ["--root", commit];
      const spec = literal(within(folder, path));
      let listed = await git.read(gitDir, ["diff-tree", "-r", "-z", "--no-commit-id", "-M", ...range, "--", ...spec], { maxBytes: 4 * 1024 * 1024 });
      // Telling a rename reads both files, and one of them may be too large to have been copied.
      const renames = !(listed.code === 128 && /unable to read|cannot read/i.test(listed.stderr));
      if (!renames) listed = await git.read(gitDir, ["diff-tree", "-r", "-z", "--no-commit-id", "--no-renames", ...range, "--", ...spec], { maxBytes: 4 * 1024 * 1024 });
      if (!listed.timedOut) complete(listed);
      // `:<mode> <mode> <oid> <oid> <status>\0<path>\0`, two paths for a rename or a copy.
      const fields = text(listed.stdout).split("\0");
      const files = [];
      for (let index = 0; index + 1 < fields.length; ) {
        const [, , from, to, status] = fields[index].split(" ");
        const two = status.startsWith("R") || status.startsWith("C");
        files.push({
          status: status[0],
          path: fields[index + (two ? 2 : 1)],
          ...(two ? { was: fields[index + 1] } : {}),
          oids: [from, to].filter((oid) => !/^0+$/.test(oid)),
        });
        index += two ? 3 : 2;
      }
      const shown = files.slice(0, READ_LIMITS.changedFiles);
      const leftOut = [];
      if (files.length > shown.length || listed.truncated) leftOut.push(`${files.length - shown.length}${listed.truncated ? " or more" : ""} files: narrow with path`);
      const patchable = await readable(gitDir, shown);
      if (patchable.length < shown.length) leftOut.push(`the changes of ${shown.length - patchable.length} files ${tooLarge}`);
      const patches = new Map();
      if (patchable.length) {
        const out = await git.read(
          gitDir,
          ["diff-tree", "-p", "-r", "--no-commit-id", renames ? "-M" : "--no-renames", "--no-textconv", "--no-ext-diff", "--no-color", ...range, "--", ...patchable.flatMap((each) => [...(each.was ? literal(each.was) : []), ...literal(each.path)])],
          { maxBytes: 4 * 1024 * 1024 },
        );
        if (!out.timedOut) complete(out);
        // Chunks in the order of the list, each starting at its `diff --git` line, after a newline alone: a line of a file may hold other
        // breaks. A file that became a link or a submodule, or back, is told as two chunks: what left and what came.
        const chunks = text(out.stdout).split(/(?<=\n)(?=diff --git )/).filter(Boolean);
        let next = 0;
        let room = READ_LIMITS.patchChars;
        const cutShort = [];
        patchable.forEach((file) => {
          const body = chunks
            .slice(next, (next += file.status === "T" ? 2 : 1))
            .map((chunk) => {
              const start = chunk.search(/(?<![^\n])(@@|Binary files)/);
              return start === -1 ? "" : chunk.slice(start).replace(/\n$/, "");
            })
            .filter(Boolean)
            .join("\n");
          if (!body) return;
          const most = Math.min(room, READ_LIMITS.patchCharsPerFile);
          if (body.length <= most) {
            patches.set(file, body);
            room -= body.length;
            return;
          }
          const whole = body.lastIndexOf("\n", most);
          if (whole > 0) {
            patches.set(file, body.slice(0, whole));
            room -= whole;
          }
          cutShort.push(file.path);
        });
        if (cutShort.length) leftOut.push(`part of the changes of ${cutShort.slice(0, 10).join(", ")}${cutShort.length > 10 ? " and others" : ""}: narrow with path, or read the file`);
      }
      return {
        commit,
        parent: parent || null,
        at,
        author: cut(author, 100),
        message: cut(message.trim(), 2000),
        files: shown.map((file) => ({ status: file.status, path: file.path, ...(file.was ? { was: file.was } : {}), ...(patches.has(file) ? { patch: patches.get(file) } : {}) })),
        leftOut,
      };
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
