#!/usr/bin/env node
// vera: keeps a machine in step with the skills, rules and memory a person keeps in Vera.
//
//   vera connect --origin <url> --ticket <t> [--name <n>]   pair this machine, then sync and install
//   vera sync [--quiet] [--force]                            fetch this machine's view and swap it in
//   vera install                                             (re)configure the coding agents found here
//   vera status                                              what is configured, the last sync, the revision
//   vera disconnect [--local]                                undo everything this client changed
//   vera browser list | url <profile> | door                 a person's Vera browsers, from this machine's coding agents
//   vera folders add|remove <client> <path> | list           map a client's folders on this machine: where that client's connectors go
//   vera secret list | get | run | file | set                the keys Vera holds for this machine, read through the head under a short lease the machine gives back when the command ends, never kept here
//   vera env with <name> -- <command>                        a repo's .env for the time of one command
//
// One file and nothing but Node 20's standard library: it runs on machines with nothing else installed, downloaded from the head
// (`/connect/vera.mjs`) at the installation's own version. It keeps itself there: every sync that reached the head asks
// `/connect/vera.mjs` again (conditionally, by ETag) and, when the installation serves a different valid client, replaces the installed
// copy in place (the old one stays as `vera.mjs.prev`); the new one runs from the next invocation. Only `~/.local/share/vera/vera.mjs` is ever replaced, never the module a
// checkout or a test runs from, and a download that is not a valid client leaves the installed one untouched. Every file it changes outside its own directory is recorded in
// `~/.local/share/vera/manifest.json` with the exact text it added, so `disconnect` removes exactly that and leaves what the person
// wrote byte for byte as it was.
import { isUtf8 } from "node:buffer";
import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { spawn, spawnSync } from "node:child_process";
import { request as httpRequest, createServer } from "node:http";
import { request as httpsRequest } from "node:https";
import { createServer as createNetServer } from "node:net";
import { chmodSync, closeSync, copyFileSync, existsSync, fchmodSync, lstatSync, mkdirSync, openSync, readFileSync, readdirSync, readlinkSync, realpathSync, renameSync, rmSync, rmdirSync, statSync, symlinkSync, unlinkSync, writeFileSync, writeSync, fsyncSync } from "node:fs";
import { constants as osConstants, freemem, homedir, hostname, platform, release } from "node:os";
import { basename, delimiter, dirname, isAbsolute, join, relative, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

export const CLIENT_VERSION = "1.21.0";
export const BLOCK_BEGIN = "<!-- vera:begin -->";
export const BLOCK_END = "<!-- vera:end -->";
const AGENT_NAMES = ["omp"];
const ORIGINS = ["authored", "agent", "learned", "vendored", "product", "team"];
const SKILL_NAME = /^[a-z][a-z0-9]*(?:-[a-z0-9]+){0,7}$/;
/** A folder or file name inside a skill: the same rule as `FILE_SEGMENT` in `src/tenant/library-layout.mjs` (this client carries nothing else), so a file the library accepts is one this client writes. */
const FILE_SEGMENT = /^[A-Za-z0-9_-][A-Za-z0-9._-]{0,59}$/;
const REVISION = /^[0-9a-f]{12}$/;
const POLL_MS = 2000;
const POLL_LIMIT_MS = 10 * 60 * 1000;
const TIMER_LABEL = "io.vera.sync";
const CLIENT_PATH = "/connect/vera.mjs";
const CLIENT_MAX_BYTES = 2 * 1024 * 1024;
/** The browser door: one local port per Vera browser profile, from this range unless another program holds it (kept in the state file). */
const DOOR_PORTS = [9300, 9399];
const DOOR_HOST = "127.0.0.1";
const DOOR_LABEL = "io.vera.browser-door";
const RUNNER_LABEL = "io.vera.code";
const DOOR_JSON_TIMEOUT_MS = 30000;
const DOOR_RECONCILE_MS = 2000;
const DOOR_UPDATE_CHECK_MS = 60000;

// ===== small helpers ===============================================================================================================

const sha256 = (data) => createHash("sha256").update(data).digest("hex");
const modeOf = (path) => statSync(path).mode & 0o777;

function readText(path) {
  try {
    return readFileSync(path, "utf8");
  } catch (error) {
    if (error.code === "ENOENT") return null;
    throw error;
  }
}

function lstatOrNull(path) {
  try {
    return lstatSync(path);
  } catch (error) {
    if (error.code === "ENOENT") return null;
    throw error;
  }
}

/** Makes `dir` and the parents it lacks; answers the ones it made, outermost first, so the manifest can remove exactly those. */
function ensureDir(dir, mode = 0o755) {
  const made = [];
  let at = dir;
  while (!existsSync(at)) {
    made.unshift(at);
    at = dirname(at);
  }
  for (const path of made) mkdirSync(path, { mode });
  return made;
}

/**
 * Replaces a file's content in one rename and gives it `mode` (else the mode it had); a symlink is followed, so a linked config stays a link.
 * The temp file is made by this call, exclusively and owner-only, and takes its final mode only after the content is in it: a key never sits
 * in a file others can read, and a file or link left where the temp goes is replaced, never written through.
 */
function writeFileAtomic(path, data, mode) {
  const target = existsSync(path) ? realpathSync(path) : path;
  const keep = mode ?? (existsSync(target) ? modeOf(target) : 0o644);
  const temp = join(dirname(target), `.${basename(target)}.vera-${process.pid}`);
  rmSync(temp, { force: true });
  const fd = openSync(temp, "wx", 0o600);
  try {
    writeSync(fd, data);
    fchmodSync(fd, keep);
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
  renameSync(temp, target);
}

/** Removes a tree, including one written read-only (a directory of mode 0555 cannot have its entries removed until it is writable). */
export function removeTree(path) {
  const stat = lstatOrNull(path);
  if (!stat) return;
  if (stat.isDirectory()) {
    chmodSync(path, 0o755);
    for (const entry of readdirSync(path)) removeTree(join(path, entry));
    rmdirSync(path);
  } else {
    unlinkSync(path);
  }
}

function whichSync(name, env) {
  for (const dir of String(env.PATH ?? "").split(delimiter)) {
    if (!dir) continue;
    const candidate = join(dir, name);
    try {
      if (statSync(candidate).isFile()) {
        // eslint-disable-next-line no-bitwise
        if (statSync(candidate).mode & 0o111) return candidate;
      }
    } catch {
      /* not here */
    }
  }
  return null;
}

const shellQuote = (text) => `'${String(text).replace(/'/g, `'\\''`)}'`;

// ===== the context: where everything is, and what a test can replace ===========================================================

/**
 * Everything the client touches is reached through this object, so a test gives it a temporary HOME, a fake relay's `fetch` and a
 * fake `run` and never touches the machine it runs on.
 * @param {{ home?: string, env?: Record<string, string|undefined>, fetch?: typeof fetch, run?: Function, sleep?: Function, out?: (line: string) => void, err?: (line: string) => void, now?: () => number }} [options]
 */
export function makeContext(options = {}) {
  const env = options.env ?? process.env;
  const home = options.home ?? env.HOME ?? homedir();
  const clientHome = join(home, ".local", "share", "vera");
  const out = options.out ?? ((line) => process.stdout.write(`${line}\n`));
  const err = options.err ?? ((line) => process.stderr.write(`${line}\n`));
  return {
    home,
    env,
    out,
    err,
    now: options.now ?? Date.now,
    fetch: options.fetch ?? globalThis.fetch,
    doorPorts: options.doorPorts ?? DOOR_PORTS,
    sleep: options.sleep ?? ((ms) => new Promise((resolve) => setTimeout(resolve, ms))),
    /** What the key commands read and write besides `out` and `err`: the raw standard output (a value, no framing), whether either end is a terminal, and the whole of standard input. */
    stdout: options.stdout ?? ((text) => process.stdout.write(text)),
    stdoutIsTTY: options.stdoutIsTTY ?? (() => process.stdout.isTTY === true),
    stdinIsTTY: options.stdinIsTTY ?? (() => process.stdin.isTTY === true),
    /** One line typed at the terminal. */
    readLine:
      options.readLine ??
      (() =>
        new Promise((resolve) => {
          process.stdin.setEncoding("utf8");
          process.stdin.once("data", (line) => {
            process.stdin.pause();
            resolve(String(line));
          });
        })),
    readStdin:
      options.readStdin ??
      (async () => {
        const chunks = [];
        for await (const chunk of process.stdin) chunks.push(chunk);
        return Buffer.concat(chunks).toString("utf8");
      }),
    spawn: options.spawn ?? spawn,
    run:
      options.run ??
      ((cmd, args, { timeout = 15000, input } = {}) => {
        const result = spawnSync(cmd, args, { encoding: "utf8", timeout, input, env: { ...env, HOME: home }, stdio: ["pipe", "pipe", "pipe"] });
        return { status: result.status ?? (result.error ? 127 : 1), stdout: result.stdout ?? "", stderr: result.stderr ?? "" };
      }),
    paths: {
      clientHome,
      script: join(clientHome, "vera.mjs"),
      wrapper: join(home, ".local", "bin", "vera"),
      config: join(home, ".config", "vera", "machine.json"),
      manifest: join(clientHome, "manifest.json"),
      state: join(clientHome, "state.json"),
      current: join(clientHome, "current"),
      doorToken: join(home, ".config", "vera", "browser-door.token"),
      /** What the hooks read (`gmail.typedClosingServers`); written from the person's hook settings in Vera. */
      hooksConfig: join(home, ".config", "vera", "hooks.json"),
    },
    /** Where each agent keeps its files, as the agent itself resolves them. */
    agentDirs: {
      omp: env.PI_CODING_AGENT_DIR || join(home, ".omp", "agent"),
    },
  };
}

const tilde = (ctx, path) => (path === ctx.home || path.startsWith(`${ctx.home}/`) ? `~${path.slice(ctx.home.length)}` : path);

function loadJson(path) {
  const text = readText(path);
  if (text === null) return null;
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}

function saveJson(path, value, mode = 0o600) {
  ensureDir(dirname(path), 0o700);
  writeFileAtomic(path, `${JSON.stringify(value, null, 2)}\n`, mode);
}

export const loadConfig = (ctx) => loadJson(ctx.paths.config);
const loadState = (ctx) => loadJson(ctx.paths.state) ?? {};
const saveState = (ctx, state) => saveJson(ctx.paths.state, state);

// ===== the manifest: what this client changed, exactly =========================================================================

/**
 * `{ version, origin, machineId, agents, entries }`. An entry has an `id` (one per thing the client owns) and a `kind`:
 *   text     a text file edited by exact insertions and replacements (`ops`), or a marked block
 *   json     a JSON file: the original bytes, the hash of what was written, and the exact keys added
 *   file     a file the client made whole (a hook, a unit), removed only while it still holds what was written
 *   symlink  a link the client made
 *   dir      a directory the client made, removed once empty
 *   command  something undone by running a command (a service registered with an agent's own CLI)
 */
function loadManifest(ctx) {
  const found = loadJson(ctx.paths.manifest);
  return found && Array.isArray(found.entries) ? found : { version: 1, origin: null, machineId: null, agents: {}, entries: [] };
}
/** The manifest also records the directories that had to be made for it (`~/.local/share/vera` and its parents), so they go with it. */
function saveManifest(ctx, manifest) {
  for (const dir of [...(ctx.madeDirs ?? []), ...ensureDir(ctx.paths.clientHome, 0o755)]) putEntry(manifest, { id: `dir:${dir}`, agent: "client", kind: "dir", path: dir });
  ctx.madeDirs = [];
  saveJson(ctx.paths.manifest, manifest);
}
const findEntry = (manifest, id) => manifest.entries.find((entry) => entry.id === id);

function putEntry(manifest, entry) {
  const at = manifest.entries.findIndex((e) => e.id === entry.id);
  if (at === -1) manifest.entries.push(entry);
  else manifest.entries[at] = entry;
}

/** Counts `needle` in `haystack`, without regular expressions. */
function occurrences(haystack, needle) {
  if (needle === "") return 0;
  let count = 0;
  for (let at = haystack.indexOf(needle); at !== -1; at = haystack.indexOf(needle, at + needle.length)) count += 1;
  return count;
}

function blockRegion(content, lead = "") {
  const begin = content.indexOf(BLOCK_BEGIN);
  if (begin === -1) return null;
  const end = content.indexOf(BLOCK_END, begin);
  if (end === -1) return null;
  const stop = end + BLOCK_END.length + (content[end + BLOCK_END.length] === "\n" ? 1 : 0);
  const start = lead && content.slice(begin - lead.length, begin) === lead ? begin - lead.length : begin;
  return { start, stop };
}

/** Undoes one manifest entry; answers what it could not undo, as sentences. */
export function revertEntry(ctx, entry) {
  const left = [];
  const at = tilde(ctx, entry.path ?? "");
  if (entry.kind === "text") {
    let content = readText(entry.path);
    if (content === null) return left;
    for (const op of [...entry.ops].reverse()) {
      if (op.block) {
        const region = blockRegion(content, op.lead);
        if (region) content = content.slice(0, region.start) + content.slice(region.stop);
        else left.push(`${at}: the block is gone already`);
      } else {
        const [from, to] = op.insert !== undefined ? [op.insert, ""] : [op.replace.after, op.replace.before];
        if (occurrences(content, from) === 1) content = content.replace(from, () => to);
        else left.push(`${at}: left as it is, the text this client added is not there exactly once`);
      }
    }
    if (entry.created && content === "") unlinkSync(entry.path);
    else writeFileAtomic(entry.path, content);
    if (entry.mode && existsSync(entry.path)) chmodSync(entry.path, entry.mode.was);
  } else if (entry.kind === "json") {
    const current = readText(entry.path);
    if (current === null) return left;
    if (sha256(current) === entry.wrote) {
      if (entry.original === null) unlinkSync(entry.path);
      else writeFileAtomic(entry.path, Buffer.from(entry.original, "base64"));
    } else {
      const { text: cut, left: missing } = removeJsonOps(current, entry.ops);
      for (const line of missing) left.push(`${at}: ${line}`);
      let remaining = null;
      try {
        remaining = JSON.parse(cut);
      } catch {
        /* left as it was: reported above */
      }
      if (remaining !== null && entry.original === null && Object.keys(remaining).length === 0) unlinkSync(entry.path);
      else if (cut !== current) writeFileAtomic(entry.path, cut);
    }
    if (entry.mode && existsSync(entry.path)) chmodSync(entry.path, entry.mode.was);
  } else if (entry.kind === "file") {
    for (const [cmd, ...args] of entry.undoBefore ?? []) ctx.run(cmd, args, { timeout: 15000 });
    const current = readText(entry.path);
    if (current !== null) {
      if (sha256(current) === entry.sha256) unlinkSync(entry.path);
      else left.push(`${at}: left as it is, it was changed after this client wrote it`);
    }
    for (const [cmd, ...args] of entry.undoAfter ?? []) ctx.run(cmd, args, { timeout: 15000 });
  } else if (entry.kind === "symlink") {
    const stat = lstatOrNull(entry.path);
    if (stat?.isSymbolicLink() && readlinkSync(entry.path) === entry.target) unlinkSync(entry.path);
    else if (stat) left.push(`${at}: left as it is, it is no longer the link this client made`);
  } else if (entry.kind === "dir") {
    try {
      rmdirSync(entry.path);
    } catch {
      /* not empty or gone: the person's files are in it */
    }
  } else if (entry.kind === "command") {
    ctx.run(entry.undo[0], entry.undo.slice(1), { timeout: 15000 });
  }
  return left;
}

// ===== editing files without disturbing them ===================================================================================

/**
 * Applies `edit(content, entry)` to a text file and records what it did. `edit` answers null when the change is already in place,
 * `{ refuse }` when the file is in a form it will not edit, or `{ content, ops }`; every op is an exact `insert`, an exact `replace`, or a
 * `block`, so the inverse is exact. A file that did not exist is made, and removed again if it is empty after the undo.
 * @returns {"changed"|"unchanged"|{ refused: string }}
 */
function editText(ctx, manifest, { id, agent, path, edit, secret = false, extra = {} }) {
  const before = readText(path);
  const entry = findEntry(manifest, id) ?? { id, agent, kind: "text", path, created: before === null, ops: [], ...extra };
  const result = edit(before ?? "", entry);
  if (result === null) return "unchanged";
  if (result.refuse) return { refused: result.refuse };
  if (before === null) for (const dir of ensureDir(dirname(path))) putEntry(manifest, { id: `dir:${dir}`, agent, kind: "dir", path: dir });
  const existed = before !== null;
  // The old mode is recorded before anything is written, and a secret is written with 0600 from the first byte.
  if (secret && existed && !entry.mode && modeOf(path) !== 0o600) entry.mode = { was: modeOf(path) };
  writeFileAtomic(path, result.content, secret ? 0o600 : existed ? undefined : 0o644);
  entry.ops.push(...result.ops);
  putEntry(manifest, entry);
  return "changed";
}

/**
 * `apply(text, tree, style)` answers null when nothing needs to change, `{ refuse }`, or `{ text, op }`: the text with one member or item
 * inserted (by `jsonInsert`, so nothing else in the file moves) and the op that says exactly what was added. A file that did not exist starts
 * as `{}`.
 */
function editJson(ctx, manifest, { id, agent, path, apply, secret = false }) {
  const existing = readText(path);
  const base = existing ?? "{}\n";
  let tree;
  try {
    tree = jsonSpans(base);
  } catch {
    return { refused: `${tilde(ctx, path)} is not valid JSON` };
  }
  if (tree.type !== "object") return { refused: `${tilde(ctx, path)} is not a JSON object` };
  const style = { multiline: existing === null || base.includes("\n"), unit: existing === null ? "  " : indentOf(base) };
  const done = apply(base, tree, style);
  if (done === null) return "unchanged";
  if (done.refuse) return { refused: done.refuse };
  const known = findEntry(manifest, id);
  const entry = known ?? { id, agent, kind: "json", path, original: existing === null ? null : Buffer.from(existing).toString("base64"), ops: [] };
  if (existing === null) for (const dir of ensureDir(dirname(path))) putEntry(manifest, { id: `dir:${dir}`, agent, kind: "dir", path: dir });
  if (secret && existing !== null && !entry.mode && modeOf(path) !== 0o600) entry.mode = { was: modeOf(path) };
  writeFileAtomic(path, done.text, secret ? 0o600 : existing === null ? 0o644 : undefined);
  // The hash of "what this client wrote" is only kept while the file is still exactly that: a file the person (or an agent that rewrites its own file) changed since is
  // undone by cutting this client's keys, never by putting the original bytes back over their changes.
  entry.wrote = known && (existing === null || sha256(existing) !== known.wrote) ? null : sha256(done.text);
  entry.ops.push(done.op);
  putEntry(manifest, entry);
  return "changed";
}

function indentOf(text) {
  const found = /^([ \t]+)\S/m.exec(text);
  return found ? found[1] : "  ";
}

/** The leading whitespace of the line a position is on. */
function lineIndentAt(text, at) {
  const start = text.lastIndexOf("\n", at - 1) + 1;
  return /^[ \t]*/.exec(text.slice(start, at + 1))[0];
}

/**
 * Inserts `member` (`{ key, value }`) into an object node, or `item` into an array node, as the file's own style would: after the last one,
 * on its own line with the same indentation, or inline for a file written on one line. Nothing else in the text changes.
 */
function jsonInsert(text, node, { key, value }, style) {
  const list = node.members ?? node.items;
  const baseIndent = lineIndentAt(text, node.start);
  const last = list[list.length - 1];
  const memberIndent = style.multiline ? (last && /^[ \t]*$/.test(text.slice(text.lastIndexOf("\n", last.start) + 1, last.start)) ? lineIndentAt(text, last.start) : `${baseIndent}${style.unit}`) : "";
  const pretty = style.multiline ? JSON.stringify(value, null, style.unit).split("\n").join(`\n${memberIndent}`) : JSON.stringify(value);
  const body = key === undefined ? pretty : `${JSON.stringify(key)}${style.multiline ? ": " : ":"}${pretty}`;
  if (last) return `${text.slice(0, last.end)},${style.multiline ? `\n${memberIndent}` : ""}${body}${text.slice(last.end)}`;
  const [open, close] = [text[node.start], text[node.end - 1]];
  return `${text.slice(0, node.start)}${open}${style.multiline ? `\n${memberIndent}${body}\n${baseIndent}` : body}${close}${text.slice(node.end)}`;
}

/**
 * JSON text as a tree that remembers where each value and member sits, so a member can be cut out of the text without reformatting what
 * is left (`jsonCut`). Throws on anything that is not JSON.
 */
function jsonSpans(text) {
  let i = 0;
  const bad = () => {
    throw new Error(`not JSON at ${i}`);
  };
  const space = () => {
    while (i < text.length && (text[i] === " " || text[i] === "\n" || text[i] === "\t" || text[i] === "\r")) i += 1;
  };
  const string = () => {
    const start = i;
    i += 1;
    while (text[i] !== '"') {
      if (i >= text.length) bad();
      if (text[i] === "\\") i += 1;
      i += 1;
    }
    i += 1;
    return JSON.parse(text.slice(start, i));
  };
  const literal = /-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?|true|false|null/y;
  const value = () => {
    space();
    const start = i;
    if (text[i] === "{") {
      i += 1;
      const members = [];
      space();
      if (text[i] === "}") {
        i += 1;
        return { type: "object", start, end: i, members };
      }
      for (;;) {
        space();
        const at = i;
        if (text[i] !== '"') bad();
        const key = string();
        space();
        if (text[i] !== ":") bad();
        i += 1;
        const node = value();
        members.push({ key, start: at, end: node.end, node });
        space();
        if (text[i] === ",") i += 1;
        else if (text[i] === "}") {
          i += 1;
          return { type: "object", start, end: i, members };
        } else bad();
      }
    }
    if (text[i] === "[") {
      i += 1;
      const items = [];
      space();
      if (text[i] === "]") {
        i += 1;
        return { type: "array", start, end: i, items };
      }
      for (;;) {
        const node = value();
        items.push({ start: node.start, end: node.end, node });
        space();
        if (text[i] === ",") i += 1;
        else if (text[i] === "]") {
          i += 1;
          return { type: "array", start, end: i, items };
        } else bad();
      }
    }
    if (text[i] === '"') {
      const v = string();
      return { type: "string", start, end: i, value: v };
    }
    literal.lastIndex = i;
    const found = literal.exec(text);
    if (!found) bad();
    i += found[0].length;
    return { type: "literal", start, end: i };
  };
  const root = value();
  space();
  if (i !== text.length) bad();
  return root;
}

/** The text without member (object) or item (array) `index` of `parent`: its comma and the space around it go, nothing else moves. */
function jsonCut(text, parent, index) {
  const list = parent.members ?? parent.items;
  const at = list[index];
  if (list.length === 1) return `${text.slice(0, parent.start + 1)}${text.slice(parent.end - 1)}`;
  if (index < list.length - 1) return text.slice(0, at.start) + text.slice(list[index + 1].start);
  return text.slice(0, list[index - 1].end) + text.slice(at.end);
}

const memberOf = (node, key) => (node?.type === "object" ? node.members.findIndex((m) => m.key === key) : -1);

/** Where `keys` leads from `root`: the node there and the (parent, index) chain, or null. */
function jsonResolve(root, keys) {
  let node = root;
  const chain = [];
  for (const key of keys) {
    const index = memberOf(node, key);
    if (index === -1) return null;
    chain.push({ parent: node, index });
    node = node.members[index].node;
  }
  return { node, chain };
}

const jsonCutMember = (text, keys) => {
  const found = jsonResolve(jsonSpans(text), keys);
  if (!found || found.chain.length === 0) return null;
  const { parent, index } = found.chain[found.chain.length - 1];
  return jsonCut(text, parent, index);
};

const jsonIsEmptyAt = (text, keys) => {
  const node = jsonResolve(jsonSpans(text), keys)?.node;
  return Boolean(node) && (node.members ?? node.items)?.length === 0;
};

/**
 * Takes exactly what this client added out of a JSON file the person changed since: each key it set and each hook it added, by a cut in the
 * text, so their formatting and their own edits stay as they are. Answers the new text and what could not be found.
 */
function removeJsonOps(text, ops) {
  const left = [];
  try {
    for (const op of [...ops].reverse()) {
      if (op.op === "set") {
        const next = jsonCutMember(text, op.path);
        if (next === null) {
          left.push(`${op.path.join(".")} is already gone`);
          continue;
        }
        text = next;
        for (let k = 1; k <= op.createdLevels; k += 1) {
          const keys = op.path.slice(0, -k);
          if (keys.length === 0 || !jsonIsEmptyAt(text, keys)) break;
          text = jsonCutMember(text, keys);
        }
      } else {
        const list = jsonResolve(jsonSpans(text), ["hooks", op.event])?.node;
        const ours = (group) => {
          const hooks = group.node.members?.[memberOf(group.node, "hooks")]?.node;
          return (hooks?.items ?? []).some((hook) => {
            const at = memberOf(hook.node, "command");
            return at !== -1 && hook.node.members[at].node.value === op.command;
          });
        };
        const index = list?.type === "array" ? list.items.findIndex(ours) : -1;
        if (index === -1) {
          left.push(`the hook is already gone from hooks.${op.event}`);
          continue;
        }
        text = jsonCut(text, list, index);
        if (op.createdEvent && jsonIsEmptyAt(text, ["hooks", op.event])) {
          text = jsonCutMember(text, ["hooks", op.event]);
          if (op.createdHooks && jsonIsEmptyAt(text, ["hooks"])) text = jsonCutMember(text, ["hooks"]);
        }
      }
    }
  } catch {
    left.push("the file is no longer valid JSON");
  }
  return { text, left };
}

/**
 * Adds `value` at `path` (an object member, with the parents it lacks) unless it is there already; refuses when something else is. The op
 * records how many levels were made.
 */
function setJsonKey(text, tree, style, path, value) {
  let node = tree;
  let depth = 0;
  for (; depth < path.length - 1; depth += 1) {
    const at = memberOf(node, path[depth]);
    if (at === -1) break;
    node = node.members[at].node;
    if (node.type !== "object") return { refuse: `${path.slice(0, depth + 1).join(".")} is not where this client can write` };
  }
  const missing = path.slice(depth);
  const last = path[path.length - 1];
  if (missing.length === 1) {
    const at = memberOf(node, last);
    if (at !== -1) {
      const present = node.members[at].node;
      return JSON.stringify(JSON.parse(text.slice(present.start, present.end))) === JSON.stringify(value) ? null : { refuse: `${path.join(".")} already exists and is not this client's` };
    }
  }
  const nested = missing.slice(1).reduceRight((inner, key) => ({ [key]: inner }), value);
  return { text: jsonInsert(text, node, { key: missing[0], value: missing.length === 1 ? value : nested }, style), op: { op: "set", path, createdLevels: missing.length - 1 } };
}

// ----- text: the marked block, YAML, TOML ----------------------------------------------------------------------------------------

/** The edit that keeps `body` between the client's markers at the end of a file, rewriting it in place on a later call. */
function markedBlock(body) {
  const block = `${BLOCK_BEGIN}\n${body.replace(/\n+$/, "")}\n${BLOCK_END}\n`;
  return (content, entry) => {
    const existing = entry.ops.find((op) => op.block);
    const region = blockRegion(content, existing?.lead);
    if (region) {
      const begin = content.indexOf(BLOCK_BEGIN);
      if (content.slice(begin, region.stop) === block) return null;
      return { content: content.slice(0, begin) + block + content.slice(region.stop), ops: [] };
    }
    if (content.includes(BLOCK_BEGIN)) return { refuse: "a vera:begin marker has no vera:end after it" };
    const lead = content === "" || content.endsWith("\n\n") ? "" : content.endsWith("\n") ? "\n" : "\n\n";
    // The block was removed by hand: put it back, and forget the old record of it.
    entry.ops = entry.ops.filter((op) => !op.block);
    return { content: `${content}${lead}${block}`, ops: [{ block: true, lead }] };
  };
}

/** A YAML plain scalar when the text is safe as one, else a double-quoted string (which is valid YAML). */
function yamlScalar(value) {
  const text = String(value);
  const plain = /^[A-Za-z0-9_./~@-][A-Za-z0-9_./:~@%+=-]*$/.test(text) && !/^(true|false|null|yes|no|on|off|y|n|~)$/i.test(text) && !/^[-+]?[0-9.]/.test(text);
  return plain ? text : JSON.stringify(text);
}

const unquote = (text) => text.trim().replace(/^(["'])(.*)\1$/, "$2");
const yamlIndent = (text) => text.length - text.trimStart().length;
const blankOrComment = (text) => /^\s*(#.*)?$/.test(text);

/**
 * Sets `path` ([top, child]) of a block-style YAML file to a scalar (`{ value }`) or makes sure a list holds an item (`{ item }`),
 * touching only the lines it needs: the rest of the file, comments and all, stays as it is. A form it does not edit (a flow mapping, CRLF)
 * is a refusal, never a guess.
 */
function patchYaml(content, { path: [top, child], value, item }, { force = false } = {}) {
  if (content.includes("\r")) return { refuse: "the file uses CRLF line endings" };
  const ops = [];
  let text = content;
  const linesOf = () => {
    const lines = [];
    let pos = 0;
    for (const line of text.split("\n")) {
      lines.push({ text: line, start: pos });
      pos += line.length + 1;
    }
    if (text.endsWith("\n") || text === "") lines.pop();
    return lines;
  };
  const insertAfter = (index, line) => {
    const lines = linesOf();
    const where = lines[index];
    const endOfLine = where.start + where.text.length;
    const [at, inserted] = endOfLine === text.length ? [endOfLine, `\n${line}`] : [endOfLine + 1, `${line}\n`];
    text = text.slice(0, at) + inserted + text.slice(at);
    ops.push({ insert: inserted });
  };
  const replaceLine = (index, line) => {
    const where = linesOf()[index];
    text = text.slice(0, where.start) + line + text.slice(where.start + where.text.length);
    ops.push({ replace: { before: where.text, after: line } });
  };
  const done = () => (ops.length === 0 ? null : { content: text, ops });

  let lines = linesOf();
  const topAt = lines.findIndex((l) => l.text === `${top}:` || new RegExp(`^${top}:[ \\t]`).test(l.text));
  if (topAt === -1) {
    const lead = text === "" || text.endsWith("\n") ? "" : "\n";
    const body = item !== undefined ? `${top}:\n  ${child}:\n    - ${yamlScalar(item)}\n` : `${top}:\n  ${child}: ${yamlScalar(value)}\n`;
    return { content: `${text}${lead}${body}`, ops: [{ insert: lead + body }] };
  }
  const rest = lines[topAt].text.slice(top.length + 1).replace(/\s+#.*$/, "").trim();
  if (rest !== "" && !/^(~|null|\{\})$/.test(rest)) return { refuse: `${top} is written in a form this client does not edit` };
  if (rest !== "") replaceLine(topAt, `${top}:`);
  lines = linesOf();
  if (lines[topAt + 1] && /^- /.test(lines[topAt + 1].text)) return { refuse: `${top} is a list` };
  let last = topAt;
  let childIndent = null;
  for (let i = topAt + 1; i < lines.length; i += 1) {
    if (blankOrComment(lines[i].text)) continue;
    if (yamlIndent(lines[i].text) === 0) break;
    childIndent ??= yamlIndent(lines[i].text);
    last = i;
  }
  const pad = " ".repeat(childIndent ?? 2);
  const childAt = lines.findIndex((l, i) => i > topAt && i <= last && yamlIndent(l.text) === (childIndent ?? 2) && new RegExp(`^\\s*${child}:([ \\t]|$)`).test(l.text));
  if (childAt === -1) {
    insertAfter(last, item !== undefined ? `${pad}${child}:\n${pad}  - ${yamlScalar(item)}` : `${pad}${child}: ${yamlScalar(value)}`);
    return done();
  }
  const current = lines[childAt].text.slice(lines[childAt].text.indexOf(":") + 1).replace(/\s+#.*$/, "").trim();
  if (item === undefined) {
    const next = lines.slice(childAt + 1).find((l) => !blankOrComment(l.text));
    if (current === "" && next && yamlIndent(next.text) > (childIndent ?? 2)) return { refuse: `${top}.${child} is not a plain value` };
    if (unquote(current) === String(value)) return null;
    if (!force && current !== "") return { refuse: `${top}.${child} is already ${current}; \`vera install --force\` replaces it (it is put back when this machine is disconnected)` };
    replaceLine(childAt, `${pad}${child}: ${yamlScalar(value)}`);
    return done();
  }
  if (current === "[]") {
    replaceLine(childAt, `${pad}${child}:`);
    insertAfter(childAt, `${pad}  - ${yamlScalar(item)}`);
    return done();
  }
  if (current !== "") return { refuse: `${top}.${child} is written as a flow list, which this client does not edit` };
  let lastItem = childAt;
  let itemIndent = null;
  const items = [];
  for (let i = childAt + 1; i < lines.length; i += 1) {
    const line = lines[i].text;
    if (blankOrComment(line)) continue;
    const indent = yamlIndent(line);
    if (/^\s*- /.test(line) && indent >= (childIndent ?? 2) && (itemIndent === null || indent === itemIndent)) {
      itemIndent ??= indent;
      items.push(unquote(line.trimStart().slice(2).replace(/\s+#.*$/, "")));
      lastItem = i;
    } else if (itemIndent !== null && indent > itemIndent) {
      lastItem = i;
    } else break;
  }
  if (items.includes(String(item))) return null;
  insertAfter(lastItem, `${" ".repeat(itemIndent ?? (childIndent ?? 2) + 2)}- ${yamlScalar(item)}`);
  return done();
}

// ===== the agents ==================================================================================================================

/** The agents present on this machine, with their versions when the binary answers within 3 seconds. */
export function detectAgents(ctx) {
  const found = [];
  for (const name of AGENT_NAMES) {
    const binary = whichSync(name, ctx.env);
    if (!binary && !existsSync(ctx.agentDirs[name])) continue;
    let version;
    if (binary) {
      const answer = ctx.run(binary, ["--version"], { timeout: 3000 });
      const seen = answer.status === 0 ? /\d+\.\d+\.\d+[\w.+-]*/.exec(`${answer.stdout}\n${answer.stderr}`) : null;
      if (seen && seen[0].length <= 64) version = seen[0];
    }
    found.push({ name, ...(version ? { version } : {}), binary });
  }
  return found;
}

/** `Bearer <key>` for a header; the key itself is read from the key file, never from an argument. */
const authCommand = (ctx) => `${shellQuote(ctx.paths.wrapper)} auth-header`;

function memoryUrl(origin) {
  return `${origin}/api/machines/remote/memory`;
}
const skillsMcpUrl = (origin) => `${origin}/api/machines/remote/skills/mcp`;
const rulesPath = (ctx) => join(ctx.paths.current, "rules.md");

function applyRules(ctx, manifest, file, notes) {
  const result = editText(ctx, manifest, { id: "omp:rules", agent: "omp", path: file, edit: markedBlock(`@${tilde(ctx, rulesPath(ctx))}`) });
  if (typeof result === "object") notes.push(`${tilde(ctx, file)}: ${result.refused}`);
  return typeof result !== "object";
}

function noteRefusal(ctx, notes, what, result) {
  if (typeof result === "object") {
    notes.push(`${what}: ${result.refused}`);
    return false;
  }
  return true;
}

/** Adds one MCP server to a JSON file (`mcpServers.<name>`), merged into what the file holds. */
function writeJsonServer(ctx, manifest, { file, agent, name, server, notes, what }) {
  const result = editJson(ctx, manifest, { id: `json:${file}`, agent, path: file, apply: (text, tree, style) => setJsonKey(text, tree, style, ["mcpServers", name], server) });
  return noteRefusal(ctx, notes, what ?? tilde(ctx, file), result);
}

const AGENT_INSTALL = {
  omp(ctx, manifest, { origin, key, receives, notes, force, switches }) {
    const dir = ctx.agentDirs.omp;
    const config = join(dir, "config.yml");
    const configured = { memory: false, skills: false, rules: false, connectors: false };
    // A group of settings goes in whole or not at all: they are tried against the text first, so a setting the person already has (without
    // --force) leaves their file as it was instead of half set up.
    const yaml = (settings, secret = false) => {
      let scratch = readText(config) ?? "";
      for (const setting of settings) {
        const tried = patchYaml(scratch, setting, { force });
        if (tried?.refuse) {
          notes.push(`${tilde(ctx, config)}: ${tried.refuse}`);
          return false;
        }
        if (tried) scratch = tried.content;
      }
      let ok = true;
      for (const setting of settings) {
        const result = editText(ctx, manifest, { id: "omp:config", agent: "omp", path: config, secret, edit: (content) => patchYaml(content, setting, { force }) });
        ok = noteRefusal(ctx, notes, tilde(ctx, config), result) && ok;
      }
      return ok;
    };
    if (receives.skills) {
      configured.skills = yaml([{ path: ["skills", "customDirectories"], item: join(ctx.paths.current, "skills") }]);
    }
    if (receives.rules) configured.rules = applyRules(ctx, manifest, join(dir, "AGENTS.md"), notes);
    if (receives.memory) {
      configured.memory = yaml(
        [
          { path: ["memory", "backend"], value: "hindsight" },
          { path: ["hindsight", "apiUrl"], value: memoryUrl(origin) },
          { path: ["hindsight", "apiToken"], value: key },
          { path: ["hindsight", "bankId"], value: "default" },
          { path: ["hindsight", "scoping"], value: "per-project-tagged" },
        ],
        true,
      );
    }
    const mcp = join(dir, "mcp.json");
    if (receives.skills || receives.rules) {
      const server = { type: "http", url: skillsMcpUrl(origin), headers: { Authorization: `!${authCommand(ctx)}`, "x-vera-agent": "omp" } };
      writeJsonServer(ctx, manifest, { file: mcp, agent: "omp", name: "skills", server, notes, what: "omp's mcp.json" });
    }
    // An earlier client also wrote a disabled `memory` here, to shadow the one omp imports from Claude Code's ~/.claude.json; nothing writes that one now.
    retireItems(ctx, manifest, listServerWrites(ctx, manifest).filter((item) => item.file === mcp && item.name === "memory"), notes);
    installOmpHook(ctx, manifest, dir, notes);
    installHooks(ctx, manifest, "omp", { receives, notes, switches });
    return configured;
  },
};

/** omp loads a hook factory from `hooks/post/`: this one runs a sync when a session starts. */
function installOmpHook(ctx, manifest, dir, notes) {
  const path = join(dir, "hooks", "post", "vera-sync.js");
  const text = [
    "// Installed by vera (`vera disconnect` removes it): keeps this machine's skills and rules in step when a session starts.",
    'import { execFile } from "node:child_process";',
    "",
    "export default function (pi) {",
    '  pi.on("session_start", (_event, ctx) => new Promise((resolve) => {',
    '    const env = { ...process.env, VERA_SYNC_SESSION: "1" };',
    `    execFile(${JSON.stringify(ctx.paths.wrapper)}, ["sync", "--quiet"], { timeout: 10000, env }, (_error, _stdout, stderr) => {`,
    "      // A quiet sync says only what the person has to act on.",
    '      const said = String(stderr ?? "").split("\\n").filter((line) => line.startsWith("vera: ")).join("\\n");',
    '      if (said) ctx.ui.notify(said, "warning");',
    "      resolve();",
    "    });",
    "  }));",
    "}",
    "",
  ].join("\n");
  const existing = readText(path);
  if (existing === text) return;
  /* One this client wrote and nobody touched since is brought up to date; any other stays. */
  if (existing !== null && findEntry(manifest, "omp:hook")?.sha256 !== sha256(existing)) {
    notes.push(`${tilde(ctx, path)} already exists and is not this client's`);
    return;
  }
  for (const made of ensureDir(dirname(path))) putEntry(manifest, { id: `dir:${made}`, agent: "omp", kind: "dir", path: made });
  writeFileAtomic(path, text, 0o644);
  putEntry(manifest, { id: "omp:hook", agent: "omp", kind: "file", path, sha256: sha256(text) });
}

// ----- the generic hooks ----------------------------------------------------------------------------------------------------------

/** The three hooks the product ships, by the id the head switches them with (the session-start sync is this client's own plumbing and is never one of them). */
export const HOOK_IDS = ["reflect-gate", "gmail-format-guard", "ui-render-reminder"];
const hookId = (file) => file.replace(/\.[a-z]+$/, "");
/**
 * The hooks every connected machine gets unless Vera switched them off for it (sources in `hooks/`, embedded below by `embed-hooks.mjs`): the friction nudge
 * toward the person's Vera skills (`reflect`, only when the machine receives skills or rules, since it points at the `skills` tools), the UI render reminder
 * and the Gmail format guard. omp loads them from `hooks/post/`.
 * Copies, never links: omp skips a hook that is a symlink.
 */
const HOOKS = {
  omp: [{ file: "reflect-gate.ts", reflect: true }, { file: "ui-render-reminder.ts" }, { file: "gmail-format-guard.ts" }],
};

/**
 * Writes one hook file under `<agent dir>/hooks` (omp: `hooks/post`) and records it. A file that is there and is not this client's is left as it is
 * (answers false, so its wiring is skipped too); one this client wrote and the person did not change is brought up to date.
 * @returns {false|"installed"|"edited"} `edited`: the copy is this client's but the person changed it, so it stays theirs, still wired.
 */
function writeHookFile(ctx, manifest, agent, path, text, notes) {
  const id = `${agent}:hook:${basename(path)}`;
  const entry = findEntry(manifest, id);
  const stat = lstatOrNull(path);
  if (stat) {
    const current = stat.isFile() ? readText(path) : null;
    if (!entry || current === null || (current !== text && sha256(current) !== entry.sha256)) {
      if (entry && current !== null) return "edited";
      notes.push(`${tilde(ctx, path)} already exists and is not this client's, so that hook was left alone`);
      return false;
    }
    if (current === text) return "installed";
  } else for (const made of ensureDir(dirname(path))) putEntry(manifest, { id: `dir:${made}`, agent, kind: "dir", path: made });
  writeFileAtomic(path, text, 0o644);
  putEntry(manifest, { id, agent, kind: "file", path, sha256: sha256(text) });
  return "installed";
}

/** A hook switched off: its file removed while it still is the copy this client wrote. @returns {"off"|"edited"} */
function switchHookOff(ctx, manifest, { agent, path }, notes) {
  const id = `${agent}:hook:${basename(path)}`;
  const entry = findEntry(manifest, id);
  if (!entry) return "off";
  const stat = lstatOrNull(path);
  const current = stat?.isFile() ? readText(path) : null;
  if (stat && !(current !== null && sha256(current) === entry.sha256)) {
    notes.push(`${tilde(ctx, path)} was changed by hand and omp loads every file in that folder, so it still runs; remove it to switch the hook off`);
    return "edited";
  }
  if (stat) unlinkSync(path);
  manifest.entries.splice(manifest.entries.indexOf(entry), 1);
  return "off";
}

/**
 * One agent's hooks, as `switches` (`{ <id>: boolean }`, an id that is not there is on) say. A hook that is on is written; one that is off has its unchanged file removed;
 * a file the person edited stays where it is. @returns {{ agent: string, hook: string, state: "installed"|"edited"|"off"|"skipped" }[]}
 */
function installHooks(ctx, manifest, agent, { receives, notes, switches }) {
  const dir = ctx.agentDirs[agent];
  const states = [];
  for (const hook of HOOKS[agent]) {
    const id = hookId(hook.file);
    const path = join(dir, "hooks", "post", hook.file);
    if (switches?.[id] === false) states.push({ agent, hook: id, state: switchHookOff(ctx, manifest, { agent, path }, notes) });
    else if (hook.reflect && !(receives.skills || receives.rules)) states.push({ agent, hook: id, state: "skipped" });
    else states.push({ agent, hook: id, state: writeHookFile(ctx, manifest, agent, path, HOOK_SOURCES[hook.file], notes) || "skipped" });
  }
  return states;
}

/** Every named agent's hooks reconciled with what Vera says for this machine: the states to report back, one per agent and hook. */
export function reconcileHooks(ctx, manifest, { switches, receives, agents, notes }) {
  return agents.filter((agent) => HOOKS[agent]).flatMap((agent) => installHooks(ctx, manifest, agent, { receives, notes, switches }));
}

/**
 * Configures every agent found, recording each change in the manifest; running it again changes nothing. `receives` is what the person
 * ticked at pairing. Answers `{ agents, notes }`: what was configured per agent, and what was left alone and why.
 */
export function install(ctx, { origin, key, receives, agents, force = false }) {
  const manifest = loadManifest(ctx);
  manifest.origin = origin;
  const notes = [];
  const result = {};
  // What an earlier client set up in Claude Code and Codex goes, once.
  retireOtherAgents(ctx, manifest, notes);
  // What an earlier client wrote under `vera-memory` and `vera-skills` is taken out first: the same servers are written again below under their names now.
  retireLegacy(ctx, manifest, notes);
  // The switches Vera last gave this machine (none yet at the first connection: every hook is on).
  const switches = loadState(ctx).machineSettings?.hooks;
  for (const agent of agents) {
    const configured = AGENT_INSTALL[agent.name](ctx, manifest, { origin, key, receives, notes, force, switches });
    result[agent.name] = { ...(agent.version ? { version: agent.version } : {}), configured };
  }
  // A machine that receives connectors but has no cached list yet (nothing was fetched) has nothing to write, and nothing is removed for want of a list.
  const cached = loadState(ctx).connectors;
  const connected = receives.connectors === true && cached === undefined ? { ok: {} } : reconcileConnectors(ctx, manifest, { origin, receives, list: cached ?? [], folders: loadConfig(ctx)?.folders ?? {}, agents, notes });
  for (const agent of agents) result[agent.name].configured.connectors = receives.connectors === true && connected.ok[agent.name] !== false;
  manifest.agents = result;
  installTimer(ctx, manifest, notes);
  installDoor(ctx, manifest, notes);
  saveManifest(ctx, manifest);
  return { agents: result, notes };
}

// ===== connectors: the MCP servers a person has in Vera, on this machine ==================================================

// The head lists the connectors this person has (`GET /connectors`): a name, and the voices that mount each. A connector reaches a machine under its Vera name
// (`linear-acme`, never a prefixed one), through the head's own MCP endpoint for it and the machine key. One mounted on a voice that is not a client's goes to omp's
// user file (`mcp.json`). One whose voices are all a client's goes only into the folders this machine maps to that client (`vera folders add`) and the git checkouts
// below them: a project `.omp/mcp.json`.
// Everything goes through the manifest, one server at a time, so a connector that leaves the list (or a place it no longer qualifies for) is taken out again.

const CONNECTOR_NAME = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}$/;
const CLIENT_SHORT = /^[a-z0-9][a-z0-9._-]{0,39}$/;
/** The names an earlier client wrote for the two servers this client always writes (now `memory` and `skills`). */
const LEGACY_SERVERS = new Set(["vera-memory", "vera-skills"]);
const OWN_SERVERS = new Set(["memory", "skills"]);
const VOICES_MAX = 50;
const CHECKOUT_DEPTH = 5;
const CHECKOUT_MAX = 200;
const EXCLUDE_ID = "exclude:";
const OMP_PROJECT_FILE = ".omp/mcp.json";

/** `memory`, `skills` and the browsers are Vera's own servers on a machine: a connector never takes those names. */
function reservedConnector(name) {
  const lower = name.toLowerCase();
  return OWN_SERVERS.has(lower) || lower.startsWith("browser");
}

const connectorUrl = (origin, name) => `${origin}/api/machines/remote/connectors/${name}/mcp`;

/**
 * The list as the head answered it, reduced to what this client uses and stores: a name that is valid and not reserved (once), a short title, and the voices that mount it
 * with `client` null or a valid client name (a voice with any other client is left out, so it can never widen a connector's scope). A connector no voice mounts is left out.
 */
export function normalizeConnectors(raw) {
  const seen = new Set();
  const out = [];
  for (const item of Array.isArray(raw) ? raw : []) {
    const name = typeof item?.name === "string" ? item.name : "";
    if (!CONNECTOR_NAME.test(name) || reservedConnector(name) || seen.has(name)) continue;
    const voices = [];
    for (const voice of (Array.isArray(item.voices) ? item.voices : []).slice(0, VOICES_MAX)) {
      if (!voice || typeof voice !== "object") continue;
      const client = voice.client ?? null;
      if (client !== null && !(typeof client === "string" && CLIENT_SHORT.test(client))) continue;
      voices.push({ id: String(voice.id ?? "").slice(0, 80), label: String(voice.label ?? "").slice(0, 120), client });
    }
    if (voices.length === 0) continue;
    seen.add(name);
    out.push({ name, title: typeof item.title === "string" && item.title.trim() ? item.title.trim().slice(0, 120) : name, voices });
  }
  return out;
}

/**
 * `root` and every git checkout below it (a directory holding `.git`, a folder or a file): down at most five levels, not into dot-directories or node_modules or a checkout
 * already found, at most 200 of them. Null when `root` is not a folder. A root that is a checkout is the only one.
 */
export function projectDirs(root) {
  try {
    if (!statSync(root).isDirectory()) return null;
  } catch {
    return null;
  }
  const dirs = [root];
  if (lstatOrNull(join(root, ".git"))) return dirs;
  let found = 0;
  const walk = (dir, depth) => {
    for (const name of readdirSafe(dir).sort()) {
      if (found >= CHECKOUT_MAX) return;
      if (name.startsWith(".") || name === "node_modules") continue;
      const path = join(dir, name);
      if (!lstatOrNull(path)?.isDirectory()) continue;
      if (lstatOrNull(join(path, ".git"))) {
        dirs.push(path);
        found += 1;
      } else if (depth < CHECKOUT_DEPTH) walk(path, depth + 1);
    }
  };
  walk(root, 1);
  return dirs;
}

/**
 * The working trees git reports for the repository of the checkout `dir`, wherever they live (`git worktree list --porcelain`): the ones that are still there, so a writer never
 * makes a directory for one that was deleted. A bare entry has no files, a prunable one has lost its directory or its link; a locked one is kept. Asked once per repository in a
 * reconcile: every tree it names is remembered with the answer (`env.worktrees`), and each checkout of that repository reads it from there.
 */
function worktreesOf(ctx, env, dir) {
  if (env.git === null || !isCheckout(dir)) return [];
  if (env.worktrees.has(dir)) return env.worktrees.get(dir);
  const listed = [];
  const out = ctx.run(env.git, ["-C", dir, "worktree", "list", "--porcelain"]);
  if (out.status === 0) {
    for (const block of out.stdout.split(/\r?\n\r?\n/)) {
      const lines = block.split(/\r?\n/).filter(Boolean);
      const first = lines.find((line) => line.startsWith("worktree "));
      if (!first || lines.some((line) => line === "bare" || line === "prunable" || line.startsWith("prunable "))) continue;
      const path = first.slice("worktree ".length);
      if (isAbsolute(path) && lstatOrNull(path)?.isDirectory() && isCheckout(path)) listed.push(path);
    }
  }
  env.worktrees.set(dir, listed);
  for (const path of listed) if (!env.worktrees.has(path)) env.worktrees.set(path, listed);
  return listed;
}

const isCheckout = (dir) => lstatOrNull(join(dir, ".git")) !== null;

/** Whether git tracks `rel` in the checkout `dir` (false without git, or outside a checkout). */
const gitTracked = (ctx, git, dir, rel) => git !== null && isCheckout(dir) && ctx.run(git, ["-C", dir, "ls-files", "--error-unmatch", "--", rel]).status === 0;

/**
 * A file this client made or edited in a git checkout that git does not track is added to the checkout's own `info/exclude` (never a `.gitignore`), so `git status` stays as the
 * person left it. The line is a reversible text edit in the manifest; a file git tracks, or already ignores, gets none.
 */
function excludeFromGit(ctx, manifest, { git, dir, rel, notes, seen }) {
  if (git === null || !isCheckout(dir) || seen.has(`${dir}|${rel}`)) return;
  seen.add(`${dir}|${rel}`);
  const holds = (entry) => readText(entry.path)?.includes(entry.ops.find((op) => op.insert !== undefined)?.insert ?? "\0");
  const known = manifest.entries.find((entry) => entry.id.startsWith(EXCLUDE_ID) && entry.rel === rel && excludeClaims(entry).includes(dir));
  if (known && holds(known)) return;
  if (gitTracked(ctx, git, dir, rel)) return;
  const where = ctx.run(git, ["-C", dir, "rev-parse", "--git-path", "info/exclude"]);
  if (where.status !== 0 || !where.stdout.trim()) {
    notes.push(`${tilde(ctx, dir)}: git did not say where its exclude file is, so ${rel} may show as untracked there`);
    return;
  }
  const path = resolve(dir, where.stdout.trim());
  // Every worktree of a repository shares one exclude file, so its line is one entry per file and path, claimed by each place that needs it.
  const shared = manifest.entries.find((entry) => entry.id.startsWith(EXCLUDE_ID) && entry.rel === rel && entry.path === path);
  if (shared && holds(shared)) {
    claimExclude(shared, dir);
    return;
  }
  if (!shared && ctx.run(git, ["-C", dir, "check-ignore", "-q", "--", rel]).status === 0) return;
  const line = `/${rel}\n`;
  const result = editText(ctx, manifest, {
    id: shared?.id ?? `${EXCLUDE_ID}${path}:${rel}`,
    agent: "git",
    path,
    extra: { projects: [dir], rel },
    edit: (content, entry) => {
      const ours = entry.ops.find((op) => op.insert !== undefined);
      if (ours && content.includes(ours.insert)) return null;
      entry.ops = entry.ops.filter((op) => op.insert === undefined);
      claimExclude(entry, dir);
      const lead = content === "" || content.endsWith("\n") ? "" : "\n";
      return { content: `${content}${lead}${line}`, ops: [{ insert: `${lead}${line}` }] };
    },
  });
  noteRefusal(ctx, notes, tilde(ctx, path), result);
}

/** The checkouts an exclude entry serves: `projects`, or the single `project` an entry of client 1.3.1 recorded (its id was keyed by that checkout). */
const excludeClaims = (entry) => entry.projects ?? (entry.project ? [entry.project] : []);

function claimExclude(entry, dir) {
  entry.projects = [...new Set([...excludeClaims(entry), dir])];
  delete entry.project;
}

/**
 * `<dir>/.omp/mcp.json`: the connector as a JSON member, and its exclude line when it is this client's file in a checkout. A file the repository tracks is shared with
 * everyone who clones it, so it is never written there.
 */
function writeProjectJson(ctx, manifest, { env, dir, name, server }) {
  const file = join(dir, OMP_PROJECT_FILE);
  if (trackedProjectFile(ctx, env, dir)) {
    env.notes.push(`${tilde(ctx, file)} is tracked by git, so ${name} was not written there (a file the repository shares is left as it is)`);
    return false;
  }
  const ok = writeJsonServer(ctx, manifest, { file, agent: "omp", name, server, notes: env.notes, what: tilde(ctx, file) });
  if (findEntry(manifest, `json:${file}`)) excludeFromGit(ctx, manifest, { ...env, dir, rel: OMP_PROJECT_FILE });
  return ok;
}

/** Whether `<dir>`'s project file is one git tracks, asked once per folder in a reconcile (`env.tracked`). */
function trackedProjectFile(ctx, env, dir) {
  if (!env.tracked.has(dir)) env.tracked.set(dir, gitTracked(ctx, env.git, dir, OMP_PROJECT_FILE));
  return env.tracked.get(dir);
}

/** The server name a JSON op of this client set (`mcpServers.<name>`), or null for any other op. */
const serverOfOp = (op) => (op.op === "set" && op.path.length === 2 && op.path[0] === "mcpServers" ? op.path[1] : null);

/** Every MCP server omp has from this client, from the manifest: `{ entry, op, name, file, key }`. `key` is `<file>|<name>`, so what is wanted and what is there compare directly. */
function listServerWrites(ctx, manifest) {
  const items = [];
  for (const entry of manifest.entries) {
    if (entry.kind !== "json" || entry.agent !== "omp") continue;
    for (const op of entry.ops) {
      const name = serverOfOp(op);
      if (name !== null) items.push({ entry, op, name, file: entry.path, key: `${entry.path}|${name}` });
    }
  }
  return items;
}

const connectorWrites = (ctx, manifest) => listServerWrites(ctx, manifest).filter((item) => !LEGACY_SERVERS.has(item.name) && !OWN_SERVERS.has(item.name));

/** The project folder a server written to a file belongs to, or null for omp's own (user) file. */
const projectOf = (ctx, item) => (item.file === join(ctx.agentDirs.omp, "mcp.json") ? null : dirname(dirname(item.file)));

/** Takes the given server ops out of one JSON entry of the manifest: only the keys this client added, the rest of the file as it is, and the file itself when this client made it and nothing is left. */
function retireJson(ctx, manifest, entry, retired) {
  const ops = entry.ops.filter((op) => retired.has(op));
  if (ops.length === 0) return;
  entry.ops = entry.ops.filter((op) => !ops.includes(op));
  const current = readText(entry.path);
  if (current !== null) {
    const pristine = sha256(current) === entry.wrote;
    if (entry.ops.length === 0 && pristine) {
      // Exactly what this client wrote is in the file: the original bytes go back.
      if (entry.original === null) unlinkSync(entry.path);
      else writeFileAtomic(entry.path, Buffer.from(entry.original, "base64"));
    } else {
      const { text } = removeJsonOps(current, ops);
      let remaining = null;
      try {
        remaining = JSON.parse(text);
      } catch {
        /* left as it is */
      }
      if (entry.ops.length === 0 && entry.original === null && remaining !== null && Object.keys(remaining).length === 0) unlinkSync(entry.path);
      else {
        if (text !== current) writeFileAtomic(entry.path, text);
        if (pristine) entry.wrote = sha256(text);
      }
    }
    if (entry.ops.length === 0 && entry.mode && existsSync(entry.path)) chmodSync(entry.path, entry.mode.was);
  }
  if (entry.ops.length === 0) manifest.entries.splice(manifest.entries.indexOf(entry), 1);
}

/** Undoes one text entry and forgets it. The file's creation (and its old mode) is handed to another entry of the same file, so it is still undone when that one goes. */
function retireText(ctx, manifest, entry, notes) {
  const sibling = manifest.entries.find((other) => other !== entry && other.kind === "text" && other.path === entry.path);
  if (sibling) {
    if (entry.created) {
      sibling.created = true;
      entry.created = false;
    }
    if (entry.mode) {
      sibling.mode ??= entry.mode;
      delete entry.mode;
    }
  }
  notes.push(...revertEntry(ctx, entry));
  manifest.entries.splice(manifest.entries.indexOf(entry), 1);
}

/** The directories this client made that lead to `start` and are empty now go, innermost first, and are forgotten. */
function pruneDirs(manifest, start) {
  const made = manifest.entries.filter((entry) => entry.kind === "dir" && (start === entry.path || start.startsWith(`${entry.path}/`))).sort((a, b) => b.path.length - a.path.length);
  for (const entry of made) {
    try {
      rmdirSync(entry.path);
    } catch (error) {
      if (error.code !== "ENOENT") break;
    }
    manifest.entries.splice(manifest.entries.indexOf(entry), 1);
  }
}

/** Takes every server of `items` (from `listServerWrites`) out of where this client put it, through the manifest. */
function retireItems(ctx, manifest, items, notes) {
  const byEntry = new Map();
  const dirs = new Set();
  for (const item of items) {
    byEntry.set(item.entry, (byEntry.get(item.entry) ?? new Set()).add(item.op));
    dirs.add(dirname(item.file));
  }
  for (const [entry, ops] of byEntry) retireJson(ctx, manifest, entry, ops);
  for (const dir of dirs) pruneDirs(manifest, dir);
}

/** An earlier client's `vera-memory` and `vera-skills`, taken out of every file that holds them. */
function retireLegacy(ctx, manifest, notes) {
  retireItems(ctx, manifest, listServerWrites(ctx, manifest).filter((item) => LEGACY_SERVERS.has(item.name)), notes);
}

/** The agents an earlier client (before 1.7.0) also set up; omp is the only one now. */
const RETIRED_AGENTS = ["claude", "codex"];

/**
 * Undoes, from the manifest, everything an earlier client wrote for Claude Code and Codex: connectors, skill links, rules, hooks and their wiring. Only entries this client
 * recorded are touched (each is undone as `disconnect` would undo it), so what the person has there stays. Once the entries are gone a later call finds nothing to do.
 * @returns {boolean} whether there was anything to remove
 */
function retireOtherAgents(ctx, manifest, notes) {
  const theirs = (entry) => RETIRED_AGENTS.includes(entry.agent);
  if (!manifest.entries.some(theirs) && !RETIRED_AGENTS.some((name) => manifest.agents?.[name])) return false;
  // Whatever is left in a file goes first, the directories this client made for them last.
  for (const kind of ["file", "dir"]) {
    for (const entry of [...manifest.entries].reverse()) {
      if (!theirs(entry) || (kind === "dir") !== (entry.kind === "dir")) continue;
      notes.push(...revertEntry(ctx, entry));
      manifest.entries.splice(manifest.entries.indexOf(entry), 1);
    }
  }
  for (const name of RETIRED_AGENTS) delete manifest.agents?.[name];
  dropOrphanExcludes(ctx, manifest, notes);
  return true;
}

/** The one-time removal of Claude Code's and Codex's entries, run by a sync before anything else. */
function cleanUpOtherAgents(ctx, say) {
  const manifest = loadManifest(ctx);
  const notes = [];
  if (!retireOtherAgents(ctx, manifest, notes)) return;
  saveManifest(ctx, manifest);
  say("Vera sets up omp only now: what this client wrote in Claude Code and Codex was removed.");
  for (const note of notes) say(`Note: ${note}`);
}

/** The exclude lines of files this client no longer has anything in go away with them. */
function dropOrphanExcludes(ctx, manifest, notes) {
  for (const entry of [...manifest.entries]) {
    if (!entry.id.startsWith(EXCLUDE_ID)) continue;
    // The line stays while any checkout that claimed it still has this client's file; the last one going takes it out.
    const live = excludeClaims(entry).filter((project) => {
      const file = join(project, entry.rel);
      return manifest.entries.some((other) => other.path === file && ((other.kind === "json" && other.ops.length > 0) || other.kind === "text"));
    });
    if (live.length === 0) retireText(ctx, manifest, entry, notes);
    else if (live.length !== excludeClaims(entry).length) {
      entry.projects = live;
      delete entry.project;
    }
  }
}

/**
 * Makes the connectors on this machine what `list` (the head's answer, as `normalizeConnectors` reads it) says they should be, for the agents in `agents`: writes each one
 * where it belongs and takes out of the manifest's record every connector that is not wanted any more (gone from the list, no longer qualifying for a place, a folder that
 * is not mapped now or not there, an agent that is not here, or a machine that does not receive connectors). Writing is idempotent; a same-named server that is not this
 * client's is left as it is and noted. `folders` is `{ <client>: [absolute path] }`.
 * @returns {{ ok: Record<string, boolean> }} per agent: its writes all went in, or there was nothing to write
 */
export function reconcileConnectors(ctx, manifest, { origin, receives, list, folders = {}, agents, notes }) {
  const on = receives?.connectors === true;
  const plan = on ? normalizeConnectors(list) : [];
  const names = new Set(agents.map((agent) => agent.name));
  const ok = Object.fromEntries([...names].map((name) => [name, on]));
  const env = { git: whichSync("git", ctx.env), notes, seen: new Set(), tracked: new Map(), worktrees: new Map() };
  const ompFile = join(ctx.agentDirs.omp, "mcp.json");
  const roots = new Map();
  const projectsOf = (clients) => {
    const dirs = [];
    for (const client of clients) {
      for (const folder of Array.isArray(folders[client]) ? folders[client] : []) {
        if (typeof folder !== "string" || !isAbsolute(folder)) continue;
        if (!roots.has(folder)) {
          roots.set(folder, projectDirs(folder));
          if (roots.get(folder) === null) notes.push(`${tilde(ctx, folder)} is mapped to ${client} but is not a folder here, so its connectors were not written there`);
        }
        for (const dir of roots.get(folder) ?? []) {
          if (!dirs.includes(dir)) dirs.push(dir);
          for (const tree of worktreesOf(ctx, env, dir)) if (!dirs.includes(tree)) dirs.push(tree);
        }
      }
    }
    return dirs;
  };

  const wanted = new Map();
  for (const connector of plan) {
    const { name } = connector;
    const url = connectorUrl(origin, name);
    const clients = [...new Set(connector.voices.map((voice) => voice.client).filter((client) => client !== null))];
    const targets = [];
    // A connector on any voice that is not a client's is the person's own: user files only. Only one that every voice of which is a client's goes into folders.
    const userScope = connector.voices.some((voice) => voice.client === null);
    if (userScope && names.has("omp")) {
      const server = { type: "http", url, headers: { Authorization: `!${authCommand(ctx)}` } };
      targets.push({ agent: "omp", key: `${ompFile}|${name}`, write: () => writeJsonServer(ctx, manifest, { file: ompFile, agent: "omp", name, server, notes, what: "omp's mcp.json" }) });
    }
    for (const dir of userScope || !names.has("omp") ? [] : projectsOf(clients)) {
      const server = { type: "http", url, headers: { Authorization: `!${authCommand(ctx)}` } };
      targets.push({ agent: "omp", key: `${join(dir, OMP_PROJECT_FILE)}|${name}`, write: () => writeProjectJson(ctx, manifest, { env, dir, name, server }) });
    }
    for (const target of targets) if (!wanted.has(target.key)) wanted.set(target.key, target);
  }

  retireItems(ctx, manifest, connectorWrites(ctx, manifest).filter((item) => !wanted.has(item.key)), notes);
  for (const target of wanted.values()) if (!target.write()) ok[target.agent] = false;
  dropOrphanExcludes(ctx, manifest, notes);
  return { ok };
}

/** Reconciles from what is cached (or `list`, when given) under the config's folder mappings, records which agents are set up for connectors, and saves. The caller holds the lock. */
export function applyConnectors(ctx, { list } = {}) {
  const config = loadConfig(ctx);
  const notes = [];
  if (!config) return { ok: {}, notes };
  const manifest = loadManifest(ctx);
  const receives = config.receives ?? { memory: true, skills: true, rules: true };
  const cached = list ?? loadState(ctx).connectors;
  if (receives.connectors === true ? cached === undefined : connectorWrites(ctx, manifest).length === 0) return { ok: {}, notes };
  const { ok } = reconcileConnectors(ctx, manifest, { origin: config.origin, receives, list: cached ?? [], folders: config.folders ?? {}, agents: detectAgents(ctx), notes });
  for (const [name, on] of Object.entries(ok)) if (manifest.agents?.[name]) manifest.agents[name].configured = { ...manifest.agents[name].configured, connectors: on };
  saveManifest(ctx, manifest);
  return { ok, notes };
}

/** What the manifest holds as connectors: `{ name, user, folders }` for each, `folders` being the project folders it is in. */
function connectorSummary(ctx, manifest) {
  const byName = new Map();
  for (const item of connectorWrites(ctx, manifest)) {
    const found = byName.get(item.name) ?? { name: item.name, user: false, folders: new Set() };
    const project = projectOf(ctx, item);
    if (project === null) found.user = true;
    else found.folders.add(project);
    byName.set(item.name, found);
  }
  return [...byName.values()].sort((a, b) => a.name.localeCompare(b.name));
}

/** A client that was updated from an earlier version still has the old server names: one `install` puts them right. */
function migrateLegacy(ctx, config, say) {
  if (!listServerWrites(ctx, loadManifest(ctx)).some((item) => LEGACY_SERVERS.has(item.name))) return;
  const result = install(ctx, { origin: config.origin, key: config.key, receives: config.receives ?? { memory: true, skills: true, rules: true }, agents: detectAgents(ctx) });
  say("This machine's MCP servers are now named `memory` and `skills`.");
  for (const note of result.notes) say(`Note: ${note}`);
}

/**
 * Asks the head for this person's connectors and reconciles them. A failure of the network or of the head (5xx, anything unexpected) leaves everything as it is: nothing is
 * ever removed on a failure. The head saying this machine does not receive connectors (403) or has none configured (404) is an empty list. A 401 is a machine that was removed.
 * @returns {Promise<{ revoked?: boolean }>}
 */
async function syncConnectors(ctx, config, { quiet, say }) {
  let list = loadState(ctx).connectors ?? [];
  if (config.receives?.connectors === true) {
    let answer;
    try {
      answer = await call(ctx, config.origin, "/connectors", { key: config.key, timeout: quiet ? 8000 : 30000 });
    } catch (error) {
      say(`Connectors were left as they are (${error.message}).`);
      return {};
    }
    if (answer.status === 401) return { revoked: true };
    const code = answer.json?.code;
    if (answer.status === 200 && Array.isArray(answer.json?.connectors)) list = normalizeConnectors(answer.json.connectors);
    else if ((answer.status === 404 && code === "CONNECTORS_NOT_CONFIGURED") || (answer.status === 403 && (code === "NOT_RECEIVED" || code === "SECTION_NOT_GRANTED"))) list = [];
    else {
      say(`Connectors were left as they are (Vera answered ${answer.status}).`);
      return {};
    }
    saveState(ctx, { ...loadState(ctx), connectors: list });
  }
  for (const note of applyConnectors(ctx, { list }).notes) say(`Note: ${note}`);
  return {};
}

/** A connector name as the head keeps a hook setting's mailboxes (`services/machines.js`): the same pattern, and at most this many. */
const HOOK_SERVER = /^[a-z0-9][a-z0-9-]{0,62}$/;
const MAX_HOOK_SERVERS = 20;

/** The hook settings an answer holds, `{ gmail: { typedClosingServers } }`; null when it is not that shape. */
function normalizeHookSettings(value) {
  const names = value?.gmail?.typedClosingServers;
  if (!Array.isArray(names) || !names.every((name) => typeof name === "string")) return null;
  return { gmail: { typedClosingServers: names } };
}

/**
 * Asks the head what it says for this machine (`GET /settings`): which of the product's hooks are on, and the person's hook settings (`hookSettings`: null when the
 * person has none yet, undefined from a head that does not send them). Null on any failure (offline, a 5xx, a head that does not know the route yet, an answer that is
 * not the shape): the caller then leaves the hooks as they are and keeps what it was last told.
 * @returns {Promise<{ hooks: Record<string, boolean>, hookSettings?: { gmail: { typedClosingServers: string[] } } | null } | null>}
 */
export async function fetchMachineSettings(ctx, config, { quiet = false, timeout = quiet ? 8000 : 30000 } = {}) {
  let answer;
  try {
    answer = await call(ctx, config.origin, "/settings", { key: config.key, timeout });
  } catch {
    return null;
  }
  const hooks = answer.json?.hooks;
  if (answer.status === 401) return { unauthorized: true };
  if (answer.status !== 200 || hooks === null || typeof hooks !== "object" || Array.isArray(hooks)) return null;
  const settings = { hooks: Object.fromEntries(HOOK_IDS.filter((id) => typeof hooks[id] === "boolean").map((id) => [id, hooks[id]])) };
  const receives = answer.json.receives;
  if (receives !== null && typeof receives === "object") settings.receives = { memory: receives.memory === true, skills: receives.skills === true, rules: receives.rules === true, connectors: receives.connectors === true };
  if (answer.json.hookSettings === null) settings.hookSettings = null;
  else if (normalizeHookSettings(answer.json.hookSettings)) settings.hookSettings = normalizeHookSettings(answer.json.hookSettings);
  return settings;
}

/** The mailboxes a `hooks.json` names (`gmail.typedClosingServers`), or null when the text is not a JSON object. */
function mailboxesOf(text) {
  let found;
  try {
    found = JSON.parse(text);
  } catch {
    return null;
  }
  if (found === null || typeof found !== "object" || Array.isArray(found)) return null;
  const names = found.gmail?.typedClosingServers;
  return Array.isArray(names) ? names.filter((name) => typeof name === "string") : [];
}

const listText = (names) => (names.length === 0 ? "none" : names.join(", "));

/**
 * The hooks' one setting lives in Vera, once for all of a person's machines, and is written here into `~/.config/vera/hooks.json`, which the hooks read. Where Vera has
 * none and this machine has such a file with mailboxes in it, the file is offered once (adopted: the first offer wins); where Vera has settings and the file says something
 * else, the file is overwritten (its first content kept in the manifest, so `disconnect` puts it back) and the sync says what changed.
 */
async function syncHookSettings(ctx, config, manifest, hookSettings, { say }) {
  if (hookSettings === undefined) return;
  const path = ctx.paths.hooksConfig;
  const before = readText(path);
  const have = before === null ? null : mailboxesOf(before);
  if (hookSettings === null) {
    const names = [...new Set((have ?? []).filter((name) => HOOK_SERVER.test(name)))].slice(0, MAX_HOOK_SERVERS);
    if (names.length === 0) return;
    let answer;
    try {
      answer = await call(ctx, config.origin, "/settings/adopt", { method: "POST", key: config.key, body: { hookSettings: { gmail: { typedClosingServers: names } } }, timeout: 10000 });
    } catch (error) {
      say(`This machine's hook settings were not sent to Vera (${error.message}).`);
      return;
    }
    if (answer.status === 200 && answer.json?.adopted === true) say(`Hook settings: this machine's ${tilde(ctx, path)} is now Vera's (Gmail mailboxes: ${listText(names)}). Change them in Vera.`);
    const left = (have ?? []).filter((name) => !names.includes(name));
    if (left.length > 0) say(`Note: ${left.join(", ")} in ${tilde(ctx, path)} ${left.length === 1 ? "is" : "are"} not a Vera connector name, so ${left.length === 1 ? "it was" : "they were"} not sent.`);
    return;
  }
  const wanted = hookSettings.gmail.typedClosingServers;
  if (have !== null && have.length === wanted.length && have.every((name, at) => name === wanted[at])) return;
  const text = `${JSON.stringify({ gmail: { typedClosingServers: wanted } }, null, 2)}\n`;
  if (before === null) for (const made of ensureDir(dirname(path))) putEntry(manifest, { id: `dir:${made}`, agent: "client", kind: "dir", path: made });
  writeFileAtomic(path, text, before === null ? 0o644 : undefined);
  const known = findEntry(manifest, "hooks-config");
  putEntry(manifest, { id: "hooks-config", agent: "client", kind: "json", path, original: known ? known.original : before === null ? null : Buffer.from(before).toString("base64"), wrote: sha256(text), ops: [] });
  if (before !== null) say(`Note: ${tilde(ctx, path)} said Gmail mailboxes: ${have === null ? "(not readable)" : listText(have)}; Vera's hook settings say ${listText(wanted)}, so the file now follows Vera.`);
}

/**
 * Takes what Vera says this machine is sent, which the person can change after the connection: a change is kept in `machine.json` and the
 * agents are configured again, so what was switched on is written without pairing. What was switched off is refused by Vera from the next
 * call, and a connector's entry goes with the connectors below.
 */
function syncProfile(ctx, config, receives, say) {
  const known = config.receives ?? { memory: true, skills: true, rules: true };
  if (receives === undefined || Object.keys(receives).every((flag) => (known[flag] === true) === receives[flag])) return config;
  const next = { ...config, receives };
  saveJson(ctx.paths.config, next);
  const result = install(ctx, { origin: next.origin, key: next.key, receives, agents: detectAgents(ctx) });
  say("What this machine receives was changed in Vera.");
  for (const note of result.notes) say(`Note: ${note}`);
  return next;
}

/**
 * Brings the hooks in line with Vera on every sync, not only at the connection, and says what changed: the switches for this machine, then the person's hook settings. A
 * failure to read the settings leaves the hooks and the last settings as they are. @returns {Promise<{ agent: string, hook: string, state: string }[] | null>} the states to report, or null when nothing was reconciled
 */
async function syncHooks(ctx, config, settings, { say }) {
  if (settings === null) {
    say("Hooks were left as they are (Vera's settings for this machine could not be read).");
    return null;
  }
  saveState(ctx, { ...loadState(ctx), machineSettings: { hooks: settings.hooks } });
  const manifest = loadManifest(ctx);
  const notes = [];
  const states = reconcileHooks(ctx, manifest, { switches: settings.hooks, receives: config.receives ?? { memory: true, skills: true, rules: true }, agents: Object.keys(manifest.agents ?? {}), notes });
  /* The session's own hook too, so a machine connected by an earlier client gets what this one writes. */
  if (manifest.agents?.omp) installOmpHook(ctx, manifest, ctx.agentDirs.omp, notes);
  for (const note of notes) say(`Note: ${note}`);
  try {
    await syncHookSettings(ctx, config, manifest, settings.hookSettings, { say });
  } catch (error) {
    say(`Hook settings were left as they are (${error.message}).`);
  }
  saveManifest(ctx, manifest);
  return states;
}

// ----- `vera folders`: which of this machine's folders belong to which client --------------------------------------------------------

/** Changes the folder mappings in the config file and reconciles the connectors at once (from the cached list, so it needs no network). */
function changeFolders(ctx, change) {
  const config = loadConfig(ctx);
  if (!config) throw new Error("This machine is not connected. Run the command from Connections, Machines in Vera.");
  const folders = {};
  for (const [client, paths] of Object.entries(config.folders ?? {})) folders[client] = Array.isArray(paths) ? paths.filter((path) => typeof path === "string") : [];
  const said = change(folders);
  for (const client of Object.keys(folders)) if (folders[client].length === 0) delete folders[client];
  const next = { ...config };
  if (Object.keys(folders).length > 0) next.folders = folders;
  else delete next.folders;
  saveJson(ctx.paths.config, next);
  ctx.out(said);
  for (const note of applyConnectors(ctx).notes) ctx.out(`Note: ${note}`);
}

/** Maps `path` on this machine to the client: that client's connectors are written there and into the git checkouts below it. */
export async function foldersAdd(ctx, client, path) {
  if (!CLIENT_SHORT.test(client ?? "") || !path) throw new Error("Usage: vera folders add <client> <path>  (<client> is the client's short name, such as acme)");
  const folder = resolve(path);
  let stat = null;
  try {
    stat = statSync(folder);
  } catch {
    /* reported below */
  }
  if (!stat?.isDirectory()) throw new Error(`${folder} is not a folder on this machine.`);
  await locked(ctx, () => changeFolders(ctx, (folders) => {
    const paths = (folders[client] ??= []);
    if (paths.includes(folder)) return `${folder} is already mapped to ${client}.`;
    paths.push(folder);
    return `Mapped ${folder} to ${client}.`;
  }));
}

/** Unmaps `path` from the client: what was written there for it is removed. */
export async function foldersRemove(ctx, client, path) {
  if (!CLIENT_SHORT.test(client ?? "") || !path) throw new Error("Usage: vera folders remove <client> <path>");
  const folder = resolve(path);
  await locked(ctx, () => changeFolders(ctx, (folders) => {
    const paths = folders[client] ?? [];
    if (!paths.includes(folder)) throw new Error(`${folder} is not mapped to ${client}. \`vera folders list\` shows what is.`);
    folders[client] = paths.filter((other) => other !== folder);
    return `Unmapped ${folder} from ${client}.`;
  }));
}

export function foldersList(ctx) {
  const config = loadConfig(ctx);
  if (!config) throw new Error("This machine is not connected. Run the command from Connections, Machines in Vera.");
  const rows = Object.entries(config.folders ?? {}).sort(([a], [b]) => a.localeCompare(b)).flatMap(([client, paths]) => (Array.isArray(paths) ? paths : []).map((path) => `${client}  ${path}`));
  if (rows.length === 0) ctx.out("No folders are mapped on this machine. `vera folders add <client> <path>` maps one.");
  for (const row of rows) ctx.out(row);
  return rows;
}

async function foldersCommand(ctx, [sub, client, path]) {
  if (sub === "list") foldersList(ctx);
  else if (sub === "add") await foldersAdd(ctx, client, path);
  else if (sub === "remove") await foldersRemove(ctx, client, path);
  else {
    ctx.out(HELP);
    return sub === undefined || sub === "help" ? 0 : 2;
  }
  return 0;
}

// ===== the timer ===================================================================================================================

/** A systemd user timer on Linux, a launchd agent on macOS, every ten minutes; anything else gets a sentence and no timer. */
function installTimer(ctx, manifest, notes) {
  if (findEntry(manifest, "timer:service") || findEntry(manifest, "timer:launchd")) return;
  const wrapper = ctx.paths.wrapper;
  if (platform() === "darwin") {
    const path = join(ctx.home, "Library", "LaunchAgents", `${TIMER_LABEL}.plist`);
    const text = `<?xml version="1.0" encoding="UTF-8"?>\n<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">\n<plist version="1.0"><dict>\n<key>Label</key><string>${TIMER_LABEL}</string>\n<key>ProgramArguments</key><array><string>${wrapper}</string><string>sync</string><string>--quiet</string></array>\n<key>StartInterval</key><integer>600</integer>\n<key>RunAtLoad</key><true/>\n</dict></plist>\n`;
    const uid = String(process.getuid?.() ?? 501);
    for (const made of ensureDir(dirname(path))) putEntry(manifest, { id: `dir:${made}`, agent: "timer", kind: "dir", path: made });
    writeFileAtomic(path, text, 0o644);
    const loaded = ctx.run("launchctl", ["bootstrap", `gui/${uid}`, path]);
    putEntry(manifest, { id: "timer:launchd", agent: "timer", kind: "file", path, sha256: sha256(text), undoBefore: [["launchctl", "bootout", `gui/${uid}/${TIMER_LABEL}`]] });
    if (loaded.status !== 0) notes.push("the launchd agent was written but could not be loaded now; it loads at the next login");
    return;
  }
  const works = platform() === "linux" && ctx.run("systemctl", ["--user", "show-environment"], { timeout: 3000 }).status === 0;
  if (!works) {
    notes.push("no systemd user session or launchd here, so there is no timer: skills and rules are updated when an agent session starts, or when you run `vera sync`");
    return;
  }
  const dir = join(ctx.home, ".config", "systemd", "user");
  const service = join(dir, "vera-sync.service");
  const timer = join(dir, "vera-sync.timer");
  const serviceText = `[Unit]\nDescription=Keep this machine's skills and rules in step with Vera\n\n[Service]\nType=oneshot\nExecStart=${wrapper} sync --quiet\n`;
  const timerText = "[Unit]\nDescription=Keep this machine's skills and rules in step with Vera every ten minutes\n\n[Timer]\nOnBootSec=2min\nOnUnitActiveSec=10min\nRandomizedDelaySec=30\n\n[Install]\nWantedBy=timers.target\n";
  for (const made of ensureDir(dir)) putEntry(manifest, { id: `dir:${made}`, agent: "timer", kind: "dir", path: made });
  writeFileAtomic(service, serviceText, 0o644);
  writeFileAtomic(timer, timerText, 0o644);
  putEntry(manifest, { id: "timer:service", agent: "timer", kind: "file", path: service, sha256: sha256(serviceText) });
  putEntry(manifest, { id: "timer:timer", agent: "timer", kind: "file", path: timer, sha256: sha256(timerText), undoBefore: [["systemctl", "--user", "disable", "--now", "vera-sync.timer"]], undoAfter: [["systemctl", "--user", "daemon-reload"]] });
  ctx.run("systemctl", ["--user", "daemon-reload"]);
  const enabled = ctx.run("systemctl", ["--user", "enable", "--now", "vera-sync.timer"]);
  if (enabled.status !== 0) notes.push("the timer was written but could not be started now; `systemctl --user enable --now vera-sync.timer` starts it");
}

/** The browser door as a user service next to the timer: it must be running whenever an agent opens a `http://127.0.0.1:<port>/<token>` address. */
function installDoor(ctx, manifest, notes) {
  if (findEntry(manifest, "door:service") || findEntry(manifest, "door:launchd")) return;
  const wrapper = ctx.paths.wrapper;
  if (platform() === "darwin") {
    const path = join(ctx.home, "Library", "LaunchAgents", `${DOOR_LABEL}.plist`);
    const text = `<?xml version="1.0" encoding="UTF-8"?>\n<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">\n<plist version="1.0"><dict>\n<key>Label</key><string>${DOOR_LABEL}</string>\n<key>ProgramArguments</key><array><string>${wrapper}</string><string>browser</string><string>door</string></array>\n<key>RunAtLoad</key><true/>\n<key>KeepAlive</key><true/>\n</dict></plist>\n`;
    const uid = String(process.getuid?.() ?? 501);
    for (const made of ensureDir(dirname(path))) putEntry(manifest, { id: `dir:${made}`, agent: "door", kind: "dir", path: made });
    writeFileAtomic(path, text, 0o644);
    const loaded = ctx.run("launchctl", ["bootstrap", `gui/${uid}`, path]);
    putEntry(manifest, { id: "door:launchd", agent: "door", kind: "file", path, sha256: sha256(text), undoBefore: [["launchctl", "bootout", `gui/${uid}/${DOOR_LABEL}`]] });
    if (loaded.status !== 0) notes.push("the browser door's launchd agent was written but could not be loaded now; it loads at the next login");
    return;
  }
  const works = platform() === "linux" && ctx.run("systemctl", ["--user", "show-environment"], { timeout: 3000 }).status === 0;
  if (!works) {
    notes.push("no systemd user session or launchd here, so the browser door does not start by itself: run `vera browser door` to use Vera's browsers from this machine");
    return;
  }
  const dir = join(ctx.home, ".config", "systemd", "user");
  const service = join(dir, "vera-browser-door.service");
  const text = `[Unit]\nDescription=Vera browser door: a local address for each of the person's Vera browsers\n\n[Service]\nExecStart=${wrapper} browser door\nRestart=always\nRestartSec=5\n\n[Install]\nWantedBy=default.target\n`;
  for (const made of ensureDir(dir)) putEntry(manifest, { id: `dir:${made}`, agent: "door", kind: "dir", path: made });
  writeFileAtomic(service, text, 0o644);
  putEntry(manifest, { id: "door:service", agent: "door", kind: "file", path: service, sha256: sha256(text), undoBefore: [["systemctl", "--user", "disable", "--now", "vera-browser-door.service"]], undoAfter: [["systemctl", "--user", "daemon-reload"]] });
  ctx.run("systemctl", ["--user", "daemon-reload"]);
  const enabled = ctx.run("systemctl", ["--user", "enable", "--now", "vera-browser-door.service"]);
  if (enabled.status !== 0) notes.push("the browser door was written but could not be started now; `systemctl --user enable --now vera-browser-door.service` starts it");
}

// ===== talking to the head =========================================================================================================

class RelayError extends Error {
  constructor(status, body, message) {
    super(message ?? `Vera answered ${status}`);
    this.status = status;
    this.body = body;
  }
}

async function call(ctx, origin, path, { method = "GET", body, raw, key, headers = {}, timeout = 30000, signal } = {}) {
  let response;
  try {
    response = await ctx.fetch(`${origin}/api/machines/remote${path}`, {
      method,
      redirect: "error",
      signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(timeout)]) : AbortSignal.timeout(timeout),
      headers: { accept: "application/json", ...(body === undefined ? {} : { "content-type": "application/json" }), ...(raw === undefined ? {} : { "content-type": "application/octet-stream" }), ...(key ? { authorization: `Bearer ${key}` } : {}), ...headers },
      body: raw ?? (body === undefined ? undefined : JSON.stringify(body)),
    });
  } catch (error) {
    throw new RelayError(0, null, `Could not reach ${origin}: ${error.cause?.code ?? error.message}`);
  }
  let json = null;
  if (response.status !== 304) {
    const text = await response.text();
    try {
      json = text ? JSON.parse(text) : null;
    } catch {
      /* not JSON */
    }
  }
  /* A key that ended for want of use: the head's one sentence says what to do, and nothing here is removed, as a 401 would have it. */
  if (response.status === 410 && json?.code === "MACHINE_KEY_ENDED" && typeof json.message === "string") throw new RelayError(410, json, json.message);
  return { status: response.status, json, etag: response.headers.get("etag") };
}

// ===== sync ========================================================================================================================

/**
 * The skills of a bundle this client will write: a name once (the first one wins; the head puts the product's first, as the voices load them),
 * a name and every path that cannot leave the skill's own folder. The rest are answered as `skipped` with the reason.
 */
export function selectSkills(skills) {
  const usable = [];
  const skipped = [];
  const taken = new Set();
  for (const skill of skills) {
    const name = String(skill?.name);
    if (!SKILL_NAME.test(name) || !Array.isArray(skill.files) || skill.files.length === 0) {
      skipped.push({ name, reason: "it is not in a form this client writes" });
    } else if (taken.has(name)) {
      skipped.push({ name, reason: "a skill of that name is already in this tree" });
    } else if (!skill.files.every((f) => typeof f.path === "string" && (typeof f.content === "string") !== (typeof f.contentBase64 === "string") && f.path.split("/").every((segment) => FILE_SEGMENT.test(segment) && !segment.startsWith(".")))) {
      skipped.push({ name, reason: "it is not in a form this client writes" });
    } else {
      taken.add(name);
      usable.push(skill);
    }
  }
  return { usable, skipped };
}

/** Writes `usable` (from `selectSkills`) and the rules as a new tree under the client's home; files read-only, directories 0555. */
function writeTree(ctx, body, usable) {
  const final = join(ctx.paths.clientHome, `tree.${body.revision}`);
  const temp = join(ctx.paths.clientHome, `tree.${body.revision}.tmp-${process.pid}`);
  removeTree(temp);
  mkdirSync(join(temp, "skills"), { recursive: true });
  const dirs = new Set([temp, join(temp, "skills")]);
  for (const skill of usable) {
    for (const file of skill.files) {
      const path = join(temp, "skills", skill.name, file.path);
      for (let at = dirname(path); at.length > temp.length; at = dirname(at)) dirs.add(at);
      mkdirSync(dirname(path), { recursive: true });
      // Read-only for everyone, and runnable for what a skill ships to be run: a file under scripts/.
      const mode = file.path.startsWith("scripts/") ? 0o555 : 0o444;
      writeFileSync(path, file.contentBase64 !== undefined ? Buffer.from(file.contentBase64, "base64") : file.content, { mode });
      chmodSync(path, mode);
    }
  }
  if (body.rules) {
    const sections = [["Profile", body.rules.profile], ["Rules", body.rules.rules], ["Writing", body.rules.writing], ["Notes for this machine", body.rules.notes]];
    const text = sections.filter(([, t]) => typeof t === "string" && t.trim() !== "").map(([title, t]) => `# ${title}\n\n${t.trim()}\n`).join("\n");
    writeFileSync(join(temp, "rules.md"), text, { mode: 0o444 });
  }
  for (const dir of [...dirs].sort((a2, b2) => b2.length - a2.length)) chmodSync(dir, 0o555);
  removeTree(final);
  renameSync(temp, final);
  return final;
}

/** Points `current` at `tree.<revision>` in one rename and removes every other tree. */
function swapCurrent(ctx, revision) {
  const target = `tree.${revision}`;
  const link = join(ctx.paths.clientHome, `current.${process.pid}`);
  rmSync(link, { force: true });
  symlinkSync(target, link);
  renameSync(link, ctx.paths.current);
  for (const entry of readdirSync(ctx.paths.clientHome)) {
    if (entry.startsWith("tree.") && entry !== target) removeTree(join(ctx.paths.clientHome, entry));
  }
}

const treeInPlace = (ctx, revision) => {
  try {
    return readlinkSync(ctx.paths.current) === `tree.${revision}`;
  } catch {
    return false;
  }
};

function countByOrigin(skills) {
  const counts = Object.fromEntries(ORIGINS.map((origin) => [origin, 0]));
  for (const skill of skills) {
    const origin = String(skill.origin ?? "authored").split(":")[0];
    counts[origin in counts ? origin : "authored"] += 1;
  }
  return counts;
}

// ===== the lock ===================================================================================================================

export const BUSY = Symbol("busy");
const LOCK_STALE_MS = 120000;
const TAKEOVER_STALE_MS = 10000;
const DEFAULT_LOCK_WAIT_MS = 60000;

/** `stale` for an old lock, one whose process is gone, or (unreadable) one whose file is old; `held` for a live one; `free` when it is gone. */
function lockState(ctx, lock) {
  const text = readText(lock);
  if (text === null) return "free";
  const found = /^(\d+) (\d+)$/.exec(text.trim());
  if (!found) return ctx.now() - (lstatOrNull(lock)?.mtimeMs ?? 0) > LOCK_STALE_MS ? "stale" : "held";
  if (ctx.now() - Number(found[2]) > LOCK_STALE_MS) return "stale";
  try {
    process.kill(Number(found[1]), 0);
  } catch (error) {
    if (error.code === "ESRCH") return "stale";
  }
  return "held";
}

/**
 * Takes a stale lock away. Only the process that makes `lock.takeover` (exclusively) may, and it looks again while it holds that, so two
 * processes that both saw the same stale lock cannot remove each other's fresh one.
 */
function takeOver(ctx, lock) {
  const gate = `${lock}.takeover`;
  try {
    closeSync(openSync(gate, "wx", 0o600));
  } catch (error) {
    if (error.code === "EEXIST" && ctx.now() - (lstatOrNull(gate)?.mtimeMs ?? ctx.now()) > TAKEOVER_STALE_MS) rmSync(gate, { force: true });
    return;
  }
  try {
    if (lockState(ctx, lock) === "stale") rmSync(lock, { force: true });
  } finally {
    rmSync(gate, { force: true });
  }
}

/**
 * Runs `fn` while holding the one lock every command that reads and writes the client's files takes (`<client home>/lock`, made exclusively,
 * holding `<pid> <time>`). Waits up to `waitMs` for another holder, then answers `BUSY` without running. Every manifest read-modify-write
 * happens inside one.
 */
export async function withLock(ctx, fn, { waitMs = 0 } = {}) {
  const lock = join(ctx.paths.clientHome, "lock");
  const deadline = ctx.now() + waitMs;
  const token = `${process.pid} ${ctx.now()}`;
  for (;;) {
    try {
      const fd = openSync(lock, "wx", 0o600);
      writeSync(fd, token);
      closeSync(fd);
      break;
    } catch (error) {
      if (error.code === "ENOENT") {
        // The client's home does not exist yet (the first connect): it is made here, and the manifest records it with the next save.
        (ctx.madeDirs ??= []).push(...ensureDir(ctx.paths.clientHome));
        continue;
      }
      if (error.code !== "EEXIST") throw error;
      const state = lockState(ctx, lock);
      if (state === "stale") takeOver(ctx, lock);
      else if (state === "held") {
        if (ctx.now() >= deadline) return BUSY;
        await ctx.sleep(Math.min(100, Math.max(1, deadline - ctx.now())));
      }
    }
  }
  try {
    return await fn();
  } finally {
    if (readText(lock) === token) rmSync(lock, { force: true });
    // Directories made for the lock that no manifest recorded (a command that failed before it saved one) are not left behind.
    for (const dir of [...(ctx.madeDirs ?? [])].reverse()) {
      try {
        rmdirSync(dir);
      } catch {
        /* in use, or gone */
      }
    }
    ctx.madeDirs = [];
  }
}

/**
 * The one code runner of this machine: a second would remove the first one's run containers and end its requests for work. Its own lock
 * (`code.lock`), kept fresh while the runner lives, so one left by a runner that was killed is taken over. The function that lets it go, or null
 * while another runner holds it.
 */
export function holdRunner(ctx) {
  const lock = join(ctx.paths.clientHome, "code.lock");
  const held = () => writeFileSync(lock, `${process.pid} ${ctx.now()}`, { mode: 0o600 });
  ensureDir(ctx.paths.clientHome);
  for (let tries = 0; tries < 2; tries += 1) {
    try {
      writeFileSync(lock, `${process.pid} ${ctx.now()}`, { flag: "wx", mode: 0o600 });
      const fresh = setInterval(held, LOCK_STALE_MS / 4);
      fresh.unref();
      return () => {
        clearInterval(fresh);
        if (readText(lock)?.startsWith(`${process.pid} `)) rmSync(lock, { force: true });
      };
    } catch (error) {
      if (error.code !== "EEXIST") throw error;
      // This very process id in the file is a runner of an earlier life (a container started again is process 1 again).
      if (readText(lock)?.startsWith(`${process.pid} `)) rmSync(lock, { force: true });
      else if (lockState(ctx, lock) === "held") return null;
      else takeOver(ctx, lock);
    }
  }
  return null;
}

const lockWait = (ctx) => ctx.lockWaitMs ?? DEFAULT_LOCK_WAIT_MS;
const busyError = () => new Error("Another vera command is running on this machine. Try again in a moment.");

/** Runs a command that changes the client's files under the lock, waiting for another one to finish. */
async function locked(ctx, fn) {
  const outcome = await withLock(ctx, fn, { waitMs: lockWait(ctx) });
  if (outcome === BUSY) throw busyError();
  return outcome;
}

/**
 * One GET of this machine's view. With the same ETag nothing moves; otherwise a new tree is written, `current` is swapped and the
 * agents' links follow. Then what was found and configured is reported. A 401 means the machine was removed in Vera: everything this client
 * changed is undone. A quiet sync (a hook, the timer) never waits for another command: it leaves it be.
 * @returns {Promise<{ changed: boolean, revision: string|null, disconnected?: boolean, offline?: boolean, busy?: boolean }>}
 */
export async function sync(ctx, options = {}) {
  const outcome = await withLock(ctx, () => syncLocked(ctx, options), { waitMs: options.quiet ? 0 : lockWait(ctx) });
  if (outcome === BUSY) {
    if (!options.quiet) throw busyError();
    return { changed: false, revision: null, busy: true };
  }
  return outcome;
}

/** What a quiet sync waits for the settings and the bundle together, and for the settings alone. */
const QUIET_BUDGET_MS = 8000;
const QUIET_SETTINGS_MS = 3000;

/** Writes `next` wherever this client put `old`: the files its manifest names and the manifest's own record of what it wrote. */
function rekey(ctx, old, next) {
  const manifest = loadManifest(ctx);
  for (const path of new Set(manifest.entries.map((entry) => entry.path ?? entry.file).filter(Boolean))) {
    const stat = lstatOrNull(path);
    if (!stat?.isFile()) continue;
    const text = readText(path);
    if (text?.includes(old)) writeFileAtomic(path, text.replaceAll(old, next));
  }
  saveManifest(ctx, JSON.parse(JSON.stringify(manifest).replaceAll(old, next)));
}

/**
 * Vera refuses the key: the person may have rotated it, and the rotation token collects the next one. `{ config }` with the new key,
 * `{ gone: true }` when there is nothing to collect (the machine was removed), `{ offline: true }` when Vera could not say.
 */
async function collectKey(ctx, config) {
  if (!config.rotationToken) return { gone: true };
  let answer;
  try {
    answer = await call(ctx, config.origin, "/rotate", { method: "POST", body: { rotationToken: config.rotationToken }, timeout: 8000 });
  } catch {
    return { offline: true };
  }
  if (answer.status === 409 || answer.status === 404) return { gone: true };
  if (answer.status !== 200 || !/^vm_[a-f0-9]{64}$/.test(answer.json?.key ?? "")) return { offline: true };
  // The new key is saved first: losing it would leave the machine with none.
  const next = { ...config, key: answer.json.key };
  saveJson(ctx.paths.config, next);
  rekey(ctx, config.key, next.key);
  return { config: next };
}

/**
 * Whether a refused key means the machine was removed: a rotated key is collected instead, wherever in a sync it is noticed, and the next
 * sync runs on it. False also when Vera cannot say.
 */
async function removedInVera(ctx) {
  return (await collectKey(ctx, loadConfig(ctx))).gone === true;
}

/**
 * Keeps the installed client at the version the installation serves. Asks `/connect/vera.mjs` with the ETag of the copy that is installed (the
 * ETag is the quoted sha256 of the text, so it is only sent while the installed file still hashes to it), and on a 200 checks that it is a
 * client (size, UTF-8, shebang, a `CLIENT_VERSION` export, `node --check` and a run of its `help` on a temp copy in the client's own directory) keeps
 * the one it replaces as `vera.mjs.prev` and renames it over `ctx.paths.script`. Nothing else is ever replaced: not the module this process runs from, and not a script that is not there or is a
 * link. A failure is one line (nothing in a quiet sync) and never fails the sync. The new client runs from the next invocation.
 */
async function updateClient(ctx, { origin, say }) {
  const refuse = (why) => say(`Client not updated: ${why}.`);
  try {
    const target = ctx.paths.script;
    const stat = lstatOrNull(target);
    if (stat === null || !stat.isFile()) return;
    const installed = readFileSync(target);
    const installedSha = sha256(installed);
    const state = loadState(ctx);
    const conditional = state.clientEtag === `"${installedSha}"` ? { "if-none-match": state.clientEtag } : {};
    let response;
    try {
      response = await ctx.fetch(`${origin}${CLIENT_PATH}`, { redirect: "error", signal: AbortSignal.timeout(30000), headers: conditional });
    } catch (error) {
      return refuse(`could not reach ${origin}: ${error.cause?.code ?? error.message}`);
    }
    if (response.status === 304) return;
    if (response.status !== 200) return refuse(`Vera answered ${response.status}`);
    if (Number(response.headers.get("content-length")) > CLIENT_MAX_BYTES) return refuse("the download is too large");
    const data = Buffer.from(await response.arrayBuffer());
    if (data.length > CLIENT_MAX_BYTES) return refuse("the download is too large");
    if (!isUtf8(data)) return refuse("the download is not text");
    const text = data.toString("utf8");
    if (!text.startsWith("#!/usr/bin/env node\n")) return refuse("the download is not a vera client (no node shebang)");
    if (!/^export const CLIENT_VERSION = /m.test(text)) return refuse("the download is not a vera client (no CLIENT_VERSION)");
    const sha = sha256(data);
    const etag = `"${sha}"`;
    if (sha !== installedSha) {
      const temp = join(dirname(target), `vera.update-${process.pid}.mjs`);
      try {
        rmSync(temp, { force: true });
        const fd = openSync(temp, "wx", 0o600);
        try {
          writeSync(fd, data);
          fchmodSync(fd, modeOf(target));
          fsyncSync(fd);
        } finally {
          closeSync(fd);
        }
        const checked = ctx.run(process.execPath, ["--check", temp], { timeout: 15000 });
        if (checked.status !== 0) return refuse(`the download does not parse (${String(checked.stderr).trim().split("\n")[0] || `node exited ${checked.status}`})`);
        // The timer runs this unattended: a client that parses but cannot start must not replace one that works.
        const smoke = ctx.run(process.execPath, [temp, "help"], { timeout: 15000 });
        if (smoke.status !== 0 || !String(smoke.stdout).startsWith("vera ")) return refuse("the download does not start");
        copyFileSync(target, `${target}.prev`);
        renameSync(temp, target);
      } finally {
        rmSync(temp, { force: true });
      }
      say(`Client updated to ${/^export const CLIENT_VERSION = "([^"]*)"/m.exec(text)?.[1] ?? "the installation's version"}.`);
    }
    saveState(ctx, { ...loadState(ctx), clientEtag: etag });
  } catch (error) {
    refuse(error.message);
  }
}

/**
 * A quiet sync says nothing, but for an ended key: the person has to act. Once a day for the session's hook, which they see, and
 * once a day for the timer, whose line goes to a journal, so the one does not silence the other.
 */
function sayEnded(ctx, sentence) {
  const from = ctx.env.VERA_SYNC_SESSION ? "session" : "timer";
  const state = loadState(ctx);
  if (ctx.now() - (state.endedSaid?.[from] ?? 0) < 24 * 60 * 60 * 1000) return;
  saveState(ctx, { ...state, endedSaid: { ...state.endedSaid, [from]: ctx.now() } });
  ctx.err(`vera: ${sentence}`);
}

async function syncLocked(ctx, { quiet = false, force = false }) {
  const paired = loadConfig(ctx);
  if (!paired) throw new Error("This machine is not connected. Run the command from Connections, Machines in Vera.");
  const { origin } = paired;
  const say = (line) => (quiet ? undefined : ctx.out(line));
  cleanUpOtherAgents(ctx, say);
  migrateLegacy(ctx, paired, say);
  // First, so the rest of this sync runs on the profile Vera holds now. A quiet sync runs as a session starts, in a hook that is given
  // 10 s: the settings and the bundle share one budget.
  const started = ctx.now();
  let settings = await fetchMachineSettings(ctx, paired, { quiet, timeout: quiet ? QUIET_SETTINGS_MS : 30000 });
  let current = paired;
  if (settings?.unauthorized) {
    const collected = await collectKey(ctx, paired);
    if (collected.offline) return { changed: false, revision: loadState(ctx).revision ?? null, offline: true };
    if (collected.config) {
      current = collected.config;
      say("Vera rotated this machine's key: the new one is in place.");
      settings = await fetchMachineSettings(ctx, current, { quiet });
    }
    if (settings?.unauthorized) settings = null;
  }
  const config = syncProfile(ctx, current, settings?.receives, say);
  const { key } = config;
  const state = loadState(ctx);
  const conditional = !force && state.etag && state.revision && treeInPlace(ctx, state.revision) ? { "if-none-match": state.etag } : {};
  let answer;
  try {
    answer = await call(ctx, origin, "/skills/bundle", { key, headers: conditional, timeout: quiet ? Math.max(QUIET_BUDGET_MS - (ctx.now() - started), 1000) : 30000 });
  } catch (error) {
    if (!quiet) throw error;
    if (error.status === 410) sayEnded(ctx, error.message);
    return { changed: false, revision: state.revision ?? null, offline: true };
  }
  if (answer.status === 401) {
    if (!(await removedInVera(ctx))) return { changed: false, revision: state.revision ?? null, offline: true };
    await cleanUpAfterRevocation(ctx, config);
    say("This machine was disconnected in Vera. What this client had set up here is removed.");
    return { changed: false, revision: null, disconnected: true };
  }
  let changed = false;
  let counts = state.skills ?? countByOrigin([]);
  let revision = state.revision ?? null;
  let library = state.library ?? null;
  // An installation with no skills service has no library to give any machine: that is not a failed sync.
  const noLibrary = answer.status === 404 && answer.json?.code === "SKILLS_NOT_CONFIGURED";
  if (answer.status === 403 || noLibrary) {
    say(noLibrary ? "This Vera keeps no skills or rules, so there is nothing to sync." : "This machine was not given skills or rules, so there is nothing to sync.");
  } else if (answer.status === 304) {
    say(`Already in step (revision ${state.revision}).`);
  } else if (answer.status === 200 && answer.json && REVISION.test(answer.json.revision) && Array.isArray(answer.json.skills)) {
    const body = answer.json;
    const { usable, skipped } = selectSkills(body.skills);
    if (!treeInPlace(ctx, body.revision) || force) {
      writeTree(ctx, body, usable);
      swapCurrent(ctx, body.revision);
      changed = true;
      for (const { name, reason } of skipped) say(`Skipped ${name}: ${reason}.`);
    }
    const leftOut = Array.isArray(body.skipped) ? body.skipped.filter((entry) => typeof entry?.name === "string" && typeof entry.reason === "string") : [];
    if (leftOut.length) say(`Left out by Vera: ${leftOut.map((entry) => `${entry.name} (${entry.reason})`).join(", ")}.`);
    revision = body.revision;
    library = typeof body.library === "string" && /^[0-9a-f]{7,64}$/.test(body.library) ? body.library : null;
    counts = countByOrigin(usable);
    saveState(ctx, { ...state, etag: answer.etag, revision, library, skills: counts });
    say(changed ? `Synced: revision ${revision}, ${usable.length} skills.` : `Already in step (revision ${revision}).`);
  } else {
    if (quiet) return { changed: false, revision };
    throw new RelayError(answer.status, answer.json, `Vera answered ${answer.status} to the sync.`);
  }
  const connectors = await syncConnectors(ctx, config, { quiet, say });
  if (connectors.revoked) {
    if (!(await removedInVera(ctx))) return { changed, revision, offline: true };
    await cleanUpAfterRevocation(ctx, config);
    say("This machine was disconnected in Vera. What this client had set up here is removed.");
    return { changed, revision, disconnected: true };
  }
  const hooks = await syncHooks(ctx, config, settings, { say });
  const manifest = loadManifest(ctx);
  const status = {
    clientVersion: CLIENT_VERSION,
    lastSyncAt: new Date(ctx.now()).toISOString(),
    agents: Object.entries(manifest.agents ?? {}).map(([name, agent]) => ({ name, ...(agent.version ? { version: agent.version } : {}), configured: agent.configured })),
    skills: counts,
    ...(hooks ? { hooks } : {}),
    // The revision the head compares against is the library's head commit, which the bundle names; the tree's own name is a hash of its content.
    ...(library ? { revision: library } : {}),
  };
  try {
    const posted = await call(ctx, origin, "/status", { method: "POST", key, body: status, timeout: 10000 });
    if (posted.status === 401) {
      if (!(await removedInVera(ctx))) return { changed, revision, offline: true };
      await cleanUpAfterRevocation(ctx, config);
      say("This machine was disconnected in Vera. What this client had set up here is removed.");
      return { changed, revision, disconnected: true };
    }
  } catch {
    /* the sync itself succeeded; the status goes with the next one */
  }
  saveState(ctx, { ...loadState(ctx), lastSyncAt: status.lastSyncAt });
  // Last, so nothing of this sync runs on a half-replaced client; the new one starts with the next invocation.
  if (answer.status === 200 || answer.status === 304) await updateClient(ctx, { origin, say });
  return { changed, revision };
}

// ===== connect =====================================================================================================================

const GLYPHS = {
  A: " ### |#   #|#####|#   #|#   #", B: "#### |#   #|#### |#   #|#### ", C: " ####|#    |#    |#    | ####", D: "#### |#   #|#   #|#   #|#### ",
  E: "#####|#    |#### |#    |#####", F: "#####|#    |#### |#    |#    ", G: " ####|#    |#  ##|#   #| ####", H: "#   #|#   #|#####|#   #|#   #",
  J: "  ###|   # |   # |#  # | ##  ", K: "#   #|#  # |###  |#  # |#   #", M: "#   #|## ##|# # #|#   #|#   #", N: "#   #|##  #|# # #|#  ##|#   #",
  P: "#### |#   #|#### |#    |#    ", Q: " ### |#   #|# # #|#  # | ## #", R: "#### |#   #|#### |#  # |#   #", S: " ####|#    | ### |    #|#### ",
  T: "#####|  #  |  #  |  #  |  #  ", U: "#   #|#   #|#   #|#   #| ### ", V: "#   #|#   #|#   #| # # |  #  ", W: "#   #|#   #|# # #|## ##|#   #",
  X: "#   #| # # |  #  | # # |#   #", Y: "#   #| # # |  #  |  #  |  #  ", Z: "#####|   # |  #  | #   |#####", 2: " ### |#   #|  ## | #   |#####",
  3: "#### |    #| ### |    #|#### ", 4: "#   #|#   #|#####|    #|    #", 5: "#####|#    |#### |    #|#### ", 6: " ### |#    |#### |#   #| ### ",
  7: "#####|    #|   # |  #  |  #  ", 8: " ### |#   #| ### |#   #| ### ", 9: " ### |#   #| ####|    #| ### ", "-": "     |     | ### |     |     ",
};

/** The code in large letters (five rows), then plainly, so it can be read aloud or compared by eye. */
export function bigCode(code) {
  const glyphs = [...code].map((c) => (GLYPHS[c] ?? GLYPHS["-"]).split("|"));
  const rows = [0, 1, 2, 3, 4].map((row) => glyphs.map((g) => g[row].replace(/#/g, "█")).join("  "));
  return [...rows.map((row) => `  ${row}`), "", `  ${code}`];
}

async function pair(ctx, { origin, ticket, name, agents }) {
  const body = { ticket, hostname: (name ?? hostname()).slice(0, 120), os: `${platform()} ${release()}`.slice(0, 64), agents: agents.map(({ name: n, version }) => ({ name: n, ...(version ? { version } : {}) })) };
  const asked = await call(ctx, origin, "/pair", { method: "POST", body });
  if (asked.status === 404) throw new Error("That command has expired or was already used. Make a new one in Connections, Machines in Vera.");
  if (asked.status === 429) throw new Error("Too many attempts. Wait a few minutes and try again.");
  if (asked.status !== 200 || !asked.json?.code || !asked.json?.pollToken) throw new Error(`Vera did not accept the request (${asked.status || "no answer"}).`);
  return asked.json;
}

/** Waits for the person's yes. The rotation token goes with each poll, so the machine the approval makes is the one that holds it. */
async function waitForApproval(ctx, origin, pollToken) {
  const rotationToken = `vr_${randomBytes(32).toString("hex")}`;
  const started = ctx.now();
  let failures = 0;
  while (ctx.now() - started < POLL_LIMIT_MS) {
    await ctx.sleep(POLL_MS);
    let answer;
    try {
      answer = await call(ctx, origin, "/pair/poll", { method: "POST", body: { pollToken, rotationToken }, timeout: 15000 });
      failures = 0;
    } catch (error) {
      failures += 1;
      if (failures >= 30) throw error;
      continue;
    }
    if (answer.status >= 500) {
      failures += 1;
      if (failures >= 30) throw new Error("Vera keeps answering with an error. Try again in a few minutes.");
      continue;
    }
    const status = answer.json?.status;
    if (status === "approved" && answer.json.key) return { ...answer.json, rotationToken };
    if (status === "refused") throw new Error("The request was refused in Vera.");
    if (status === "expired" || (answer.status !== 200 && answer.status !== 429)) throw new Error("The request expired before it was approved. Make a new command in Vera.");
  }
  throw new Error("Nobody approved the request within 10 minutes. Make a new command in Vera.");
}

/** Pairs this machine, stores its key, then syncs and installs. */
export async function connect(ctx, { origin: given, ticket, name, force = false }) {
  let origin;
  try {
    const url = new URL(given);
    if (url.protocol !== "https:" && url.protocol !== "http:") throw new Error("scheme");
    origin = url.origin;
  } catch {
    throw new Error("--origin must be the address of your Vera, such as https://vera.example.com");
  }
  if (!/^vt_[a-f0-9]{64}$/.test(ticket ?? "")) throw new Error("--ticket must be the ticket from the command Vera showed.");
  return locked(ctx, () => connectLocked(ctx, { origin, ticket, name, force }));
}

/**
 * A machine that is connected already is connecting again (a new ticket, a new key): the old setup is undone and the old key is revoked at
 * the head, but the client and its wrapper stay, since they are what is running now and `connect.sh` just wrote them.
 */
async function retire(ctx) {
  const config = loadConfig(ctx);
  if (config) {
    try {
      await call(ctx, config.origin, "/status", { method: "POST", key: config.key, body: { disconnected: true }, timeout: 15000 });
    } catch (error) {
      ctx.out(`Note: could not tell Vera to revoke the old key (${error.message}); remove the old machine in Connections, Machines.`);
    }
  }
  await disconnectLocal(ctx, { keepClient: true });
}

async function connectLocked(ctx, { origin, ticket, name, force }) {
  // The folder mappings are the person's choice on this machine, not part of one pairing: they survive a reconnect (only `disconnect` drops them).
  const folders = loadConfig(ctx)?.folders;
  if (existsSync(ctx.paths.manifest) || existsSync(ctx.paths.config)) {
    ctx.out("This machine was connected before: removing that first.");
    await retire(ctx);
  }
  const agents = detectAgents(ctx);
  ctx.out(agents.length ? `Found: ${agents.map((a) => `${a.name}${a.version ? ` ${a.version}` : ""}`).join(", ")}.` : "No coding agents found here yet; they are set up the next time you run `vera install`.");
  const asked = await pair(ctx, { origin, ticket, name, agents });
  ctx.out("");
  ctx.out("Check that this code matches the one Vera shows, then press Approve:");
  ctx.out("");
  for (const line of bigCode(asked.code)) ctx.out(line);
  ctx.out("");
  ctx.out(`Open ${origin}/connections?tab=machines to approve it. Waiting (up to 10 minutes)...`);
  const approved = await waitForApproval(ctx, origin, asked.pollToken);
  const receives = approved.receives && typeof approved.receives === "object" ? { memory: approved.receives.memory === true, skills: approved.receives.skills === true, rules: approved.receives.rules === true, connectors: approved.receives.connectors === true } : { memory: true, skills: true, rules: true, connectors: false };
  const made = [...ensureDir(ctx.paths.clientHome, 0o755), ...ensureDir(dirname(ctx.paths.config), 0o700)];
  const manifest = loadManifest(ctx);
  for (const dir of made) putEntry(manifest, { id: `dir:${dir}`, agent: "client", kind: "dir", path: dir });
  manifest.origin = origin;
  manifest.machineId = approved.machineId;
  saveManifest(ctx, manifest);
  saveJson(ctx.paths.config, { origin, machineId: approved.machineId, key: approved.key, rotationToken: approved.rotationToken, receives, ...(folders ? { folders } : {}) });
  ctx.out(`Approved. This machine is "${approved.machineId}".`);
  if (receives.skills || receives.rules || receives.connectors) await syncLocked(ctx, {});
  return installAll(ctx, agents, { force });
}

/** `install` after a sync: reads the key file, configures every agent found, and reports it to the head with a second sync. */
async function installAll(ctx, agents = detectAgents(ctx), { force = false } = {}) {
  const config = loadConfig(ctx);
  if (!config) throw new Error("This machine is not connected. Run the command from Connections, Machines in Vera.");
  const receives = config.receives ?? { memory: true, skills: true, rules: true };
  const result = install(ctx, { origin: config.origin, key: config.key, receives, agents, force });
  for (const [name, agent] of Object.entries(result.agents)) {
    const done = Object.entries(agent.configured).filter(([, on]) => on).map(([what]) => what);
    ctx.out(`${name}: ${done.length ? done.join(", ") : "nothing set up"}`);
  }
  for (const note of result.notes) ctx.out(`Note: ${note}`);
  await syncLocked(ctx, { quiet: true });
  return result;
}

// ===== status and disconnect =======================================================================================================

export function status(ctx) {
  const config = loadConfig(ctx);
  if (!config) {
    ctx.out("Not connected.");
    return null;
  }
  const state = loadState(ctx);
  const manifest = loadManifest(ctx);
  ctx.out(`Connected to ${config.origin} as "${config.machineId}" (client ${CLIENT_VERSION}).`);
  ctx.out(`Last sync: ${state.lastSyncAt ?? "never"}; revision: ${state.revision ?? "none"}.`);
  if (state.skills) ctx.out(`Skills: ${ORIGINS.map((o) => `${state.skills[o] ?? 0} ${o}`).join(", ")}.`);
  for (const [name, agent] of Object.entries(manifest.agents ?? {})) {
    const on = Object.entries(agent.configured ?? {}).filter(([, v]) => v).map(([k]) => k);
    ctx.out(`${name}${agent.version ? ` ${agent.version}` : ""}: ${on.length ? on.join(", ") : "nothing set up"}`);
  }
  for (const connector of connectorSummary(ctx, manifest)) {
    const where = [...(connector.user ? ["every project"] : []), ...(connector.folders.size ? [`${connector.folders.size} folder${connector.folders.size === 1 ? "" : "s"}`] : [])];
    ctx.out(`Connector: ${connector.name} (${where.join(", ")})`);
  }
  for (const [client, paths] of Object.entries(config.folders ?? {}).sort(([a], [b]) => a.localeCompare(b))) for (const path of Array.isArray(paths) ? paths : []) ctx.out(`Folder: ${client}  ${path}`);
  return { config, state, manifest };
}

/**
 * The person disconnected this machine in Vera, so its key is refused: undo everything locally, then tell Vera the files are gone
 * (`{ disconnected: true }`, which the head accepts from a revoked key and from nothing else), so the page stops saying they are not cleaned up.
 */
async function cleanUpAfterRevocation(ctx, config) {
  await disconnectLocal(ctx);
  try {
    await call(ctx, config.origin, "/status", { method: "POST", key: config.key, body: { disconnected: true }, timeout: 10000 });
  } catch {
    /* the cleanup is done; the row says so once the person removes it */
  }
}

/** Undoes everything in the manifest, removes the tree, the state and the key file, and the client itself. */
export async function disconnectLocal(ctx, { keepClient = false } = {}) {
  const manifest = loadManifest(ctx);
  const left = [];
  const undo = (entry) => {
    try {
      left.push(...revertEntry(ctx, entry));
    } catch (error) {
      left.push(`${tilde(ctx, entry.path ?? entry.id)}: ${error.message}`);
    }
  };
  for (const entry of [...manifest.entries].reverse()) if (entry.kind !== "dir") undo(entry);
  for (const entry of readdirSafe(ctx.paths.clientHome)) {
    if (entry === "runner" || entry.startsWith("tree.") || entry.startsWith("current")) removeTree(join(ctx.paths.clientHome, entry));
  }
  for (const path of [ctx.paths.manifest, ctx.paths.state, ctx.paths.config, ctx.paths.doorToken]) rmSync(path, { force: true });
  if (!keepClient) {
    // The client itself goes only when the machine is disconnected for good: a reconnect is running from these files.
    const wrapper = readText(ctx.paths.wrapper);
    if (wrapper !== null && wrapper.includes(".local/share/vera/vera.mjs")) rmSync(ctx.paths.wrapper, { force: true });
    rmSync(ctx.paths.script, { force: true });
    for (const lock of ["lock", "lock.takeover", "code.lock", "code.lock.takeover"]) rmSync(join(ctx.paths.clientHome, lock), { force: true });
    try {
      rmdirSync(ctx.paths.clientHome); // made by connect.sh when this client was installed, so not in the manifest
    } catch {
      /* something else lives there */
    }
  }
  // Directories last, innermost first, so the ones this client made are removed once what was in them is gone.
  for (const entry of [...manifest.entries].reverse()) {
    if (entry.kind !== "dir") continue;
    // A reconnect keeps the client's own directories (the next manifest records them again), so a later disconnect still removes them.
    if (keepClient && entry.agent === "client") (ctx.madeDirs ??= []).unshift(entry.path);
    else undo(entry);
  }
  for (const line of left) ctx.out(`Note: ${line}`);
  return left;
}

const readdirSafe = (dir) => {
  try {
    return readdirSync(dir);
  } catch {
    return [];
  }
};

export async function disconnect(ctx, options = {}) {
  return locked(ctx, () => disconnectLocked(ctx, options));
}

async function disconnectLocked(ctx, { local = false }) {
  const config = loadConfig(ctx);
  if (!config && !existsSync(ctx.paths.manifest)) {
    ctx.out("Nothing to disconnect: this machine is not connected.");
    return;
  }
  if (!local && config) {
    let told;
    try {
      told = await call(ctx, config.origin, "/status", { method: "POST", key: config.key, body: { disconnected: true }, timeout: 15000 });
    } catch (error) {
      throw new Error(`${error.message}. Nothing was removed; run \`vera disconnect --local\` to clean up here without telling Vera (the key stays valid until the machine is removed in Vera).`);
    }
    if (told.status !== 200 && told.status !== 401) throw new Error(`Vera answered ${told.status}. Nothing was removed here; run \`vera disconnect --local\` to clean up without telling Vera.`);
  }
  await disconnectLocal(ctx);
  ctx.out("Disconnected: everything this client set up on this machine is removed.");
}

// ===== the code runner =============================================================================================================

// A runner takes the tracker cards a person delegated to Vera and has them worked on this machine. It is off unless asked twice: the person
// switches "Code runner" on for this machine in Vera, and runs `vera code enable` here. It talks to the head's relay with this machine's key and
// listens on nothing. A card is run by the runner the run image carries (`/opt/vera/runner`), which this client takes out of the image the card's
// job names: a runner and its image are of one release.

export const MAX_RUNNER_CAPACITY = 16;
/** A request for work is held by the head; this waits a little longer. */
const POLL_TIMEOUT_MS = 45_000;
export const HEARTBEAT_MS = 30_000;
/** How long the runner waits after a head that is away, or a switch that is off. */
const RETRY_MS = 30_000;
const REFUSED_MS = 300_000;
const NO_EXECUTOR = "this client has nothing that runs a card yet";
/** A card whose run broke this often on this machine is given up, with what broke it: with the waits doubling, after some minutes of trying. */
const BROKEN_MAX = 5;
/** A claim is this long without a heartbeat before the service gives the card away (`board.mjs`); a claim says its own. */
const CLAIM_LEASE_MS = 90_000;

function configured(ctx) {
  const config = loadConfig(ctx);
  if (!config) throw new Error("This machine is not connected. Run the command from Connections, Machines in Vera.");
  return config;
}

/** One request of the runner: `{ status, json }`. */
const runnerCall = (ctx, config, op, body, options) => call(ctx, config.origin, `/code/${op}`, { method: "POST", key: config.key, body, ...options });

/** Why the head turns a runner away, or null. */
function runnerRefusal({ status, json }) {
  if (status === 200) return null;
  if (json?.code === "NOT_RECEIVED") return 'Switch "Code runner" on for this machine in Vera (Connections, Machines, What it can reach) first.';
  if (json?.code === "CODE_NOT_CONFIGURED" || status === 404) return "Vera Code is not on in this installation.";
  if (status === 401) return "Vera no longer takes this machine's key: connect it again.";
  return `Vera answered ${status}.`;
}

/** The runner as a user service of this person, next to the timer: up while they are logged in, started again when it ends. */
function installRunner(ctx, manifest, notes) {
  if (findEntry(manifest, "code:service") || findEntry(manifest, "code:launchd")) return;
  const wrapper = ctx.paths.wrapper;
  if (platform() === "darwin") {
    const path = join(ctx.home, "Library", "LaunchAgents", `${RUNNER_LABEL}.plist`);
    const text = `<?xml version="1.0" encoding="UTF-8"?>\n<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">\n<plist version="1.0"><dict>\n<key>Label</key><string>${RUNNER_LABEL}</string>\n<key>ProgramArguments</key><array><string>${wrapper}</string><string>code</string><string>run</string></array>\n<key>RunAtLoad</key><true/>\n<key>KeepAlive</key><true/>\n</dict></plist>\n`;
    const uid = String(process.getuid?.() ?? 501);
    for (const made of ensureDir(dirname(path))) putEntry(manifest, { id: `dir:${made}`, agent: "code", kind: "dir", path: made });
    writeFileAtomic(path, text, 0o644);
    const loaded = ctx.run("launchctl", ["bootstrap", `gui/${uid}`, path]);
    putEntry(manifest, { id: "code:launchd", agent: "code", kind: "file", path, sha256: sha256(text), undoBefore: [["launchctl", "bootout", `gui/${uid}/${RUNNER_LABEL}`]] });
    if (loaded.status !== 0) notes.push("the runner's launchd agent was written but could not be loaded now; it loads at the next login");
    return;
  }
  const works = platform() === "linux" && ctx.run("systemctl", ["--user", "show-environment"], { timeout: 3000 }).status === 0;
  if (!works) {
    notes.push("no systemd user session or launchd here, so the runner does not start by itself: run `vera code run`");
    return;
  }
  const dir = join(ctx.home, ".config", "systemd", "user");
  const service = join(dir, "vera-code.service");
  const text = `[Unit]\nDescription=Vera code runner: works the cards delegated to Vera on this machine\n\n[Service]\nExecStart=${wrapper} code run\nRestart=always\nRestartSec=5\n\n[Install]\nWantedBy=default.target\n`;
  for (const made of ensureDir(dir)) putEntry(manifest, { id: `dir:${made}`, agent: "code", kind: "dir", path: made });
  writeFileAtomic(service, text, 0o644);
  putEntry(manifest, { id: "code:service", agent: "code", kind: "file", path: service, sha256: sha256(text), undoBefore: [["systemctl", "--user", "disable", "--now", "vera-code.service"]], undoAfter: [["systemctl", "--user", "daemon-reload"]] });
  ctx.run("systemctl", ["--user", "daemon-reload"]);
  const enabled = ctx.run("systemctl", ["--user", "enable", "--now", "vera-code.service"]);
  if (enabled.status !== 0) notes.push("the runner was written but could not be started now; `systemctl --user enable --now vera-code.service` starts it");
}

/**
 * The number of cards this machine's owner lets it hold, or undefined where Settings alone says. A runner enabled before there was a choice
 * holds `capacity`, 1 when nothing was asked.
 */
const ceilingOf = ({ ceiling, capacity }) => ceiling ?? (capacity > 1 ? capacity : undefined);
const upTo = (ceiling) => (ceiling ? `up to ${ceiling} card(s) at once` : "as many cards at once as Settings, Code says");

export async function codeEnable(ctx, { capacity, browser = true, nested = true } = {}) {
  const wanted = capacity === undefined ? undefined : Number(capacity);
  if (wanted !== undefined && (!Number.isInteger(wanted) || wanted < 1 || wanted > MAX_RUNNER_CAPACITY)) throw new Error(`--capacity is a number of cards from 1 to ${MAX_RUNNER_CAPACITY}.`);
  await locked(ctx, async () => {
    const config = configured(ctx);
    // Asked of the head before anything is installed. A runner already here keeps what it holds.
    const refusal = runnerRefusal(await runnerCall(ctx, config, "check", {}));
    if (refusal) throw new Error(refusal);
    // Only what the machine does not take is written.
    saveJson(ctx.paths.config, { ...config, code: { ...(wanted ? { ceiling: wanted } : {}), ...(browser ? {} : { browser: false }), ...(nested ? {} : { nested: false }) } });
    const manifest = loadManifest(ctx);
    const notes = [];
    installRunner(ctx, manifest, notes);
    saveManifest(ctx, manifest);
    ctx.out(`This machine runs a Vera code runner for ${upTo(wanted)}${leftOut({ browser: browser, nested })}.`);
    if (!engineOf(ctx)) ctx.out("Note: it takes no card until a container engine (docker or podman) answers on this machine.");
    for (const note of notes) ctx.out(`Note: ${note}`);
  });
}

export async function codeDisable(ctx) {
  await locked(ctx, async () => {
    const config = configured(ctx);
    const manifest = loadManifest(ctx);
    const mine = manifest.entries.filter((entry) => entry.agent === "code");
    // The service goes first, so it cannot ask for work again, then the head is told to take back what it held.
    for (const entry of [...mine].reverse()) for (const note of revertEntry(ctx, entry)) ctx.out(`Note: ${note}`);
    manifest.entries = manifest.entries.filter((entry) => entry.agent !== "code");
    saveManifest(ctx, manifest);
    // The cards' clones stay where they are (`code/`): they may hold work that is not pushed.
    removeTree(join(ctx.paths.clientHome, "runner"));
    const { code: _gone, ...rest } = config;
    saveJson(ctx.paths.config, rest);
    try {
      await runnerCall(ctx, config, "forget", {}, { timeout: 15000 });
    } catch (error) {
      ctx.out(`Note: Vera was not told (${error.message}); what this runner held goes back to the queue by itself.`);
    }
    ctx.out("The code runner is removed from this machine.");
  });
}

function codeStatus(ctx) {
  const config = configured(ctx);
  if (!config.code) return ctx.out("No code runner on this machine. `vera code enable` adds one.");
  const service = loadManifest(ctx).entries.some((entry) => entry.id === "code:service" || entry.id === "code:launchd");
  ctx.out(`Code runner: ${upTo(ceilingOf(config.code))}${leftOut(config.code)}, ${service ? "running as a service" : "no service here (run `vera code run`)"}.`);
}

const engineOf = (ctx) => ["docker", "podman"].find((name) => ctx.run(name, ["--version"], { timeout: 3000 }).status === 0);

/** What `vera code enable` left out of this machine, said. */
function leftOut({ browser, nested }) {
  const out = [...(browser === false ? ["a browser"] : []), ...(nested === false ? ["containers inside a run"] : [])];
  return out.length ? `, none that needs ${out.join(" or ")}` : "";
}

/** How an engine names an architecture, where it is not as an image does. */
const ARCHITECTURES = Object.freeze({ x86_64: "amd64", aarch64: "arm64" });

/** How long what the engine said is taken as still so: an engine that stopped answering is noticed within it. */
const ENGINE_FACTS_MS = 60_000;

/**
 * The memory and architecture of the engine, which on a Mac are its virtual machine's and not the Mac's; null while it does not answer.
 * Either shape is read whatever the command is called, since `docker` may be podman.
 */
function engineFacts(ctx, engine) {
  if (ctx.engineFacts && ctx.now() - ctx.engineFacts.at < ENGINE_FACTS_MS) return ctx.engineFacts.facts;
  ctx.engineFacts = null;
  const asked = ctx.run(engine, ["info", "--format", "{{json .}}"], { timeout: 10_000 });
  if (asked.status !== 0) return null;
  let info = {};
  try {
    info = JSON.parse(asked.stdout) ?? {};
  } catch {
    // An engine that says nothing that can be read of itself is taken as it is.
  }
  // docker answers for itself when its daemon does not.
  if (info.ServerErrors?.length) return null;
  const arch = info.Architecture ?? info.host?.arch;
  ctx.engineFacts = { at: ctx.now(), facts: { memoryMb: Math.floor((info.MemTotal ?? info.host?.memTotal ?? 0) / 1048576) || undefined, arch: ARCHITECTURES[arch] ?? arch } };
  return ctx.engineFacts.facts;
}

/** What the runner says of itself on each request for work: what it has room for and what it can run. */
function runnerReport(ctx, code, execute) {
  const { browser, nested } = code;
  const ceiling = ceilingOf(code);
  const engine = engineOf(ctx);
  const facts = engine ? engineFacts(ctx, engine) : null;
  const reason = !engine ? "no container engine (docker or podman)" : !facts ? `${engine} does not answer` : execute ? undefined : NO_EXECUTOR;
  return {
    // With no number of its own the machine takes what Settings says; the 1 is for a service that does not know that yet.
    capacity: ceiling ?? 1,
    ...(ceiling ? {} : { followsSettings: true }),
    canRun: !reason,
    reason,
    ...facts,
    browser: browser !== false,
    // The run's container needs user 1000 for containers of its own (`runner/container.mjs`).
    nested: nested !== false && process.getuid?.() === 1000,
    freeMemoryMb: Math.round(freemem() / 1048576),
    platform: platform(),
    engine,
    version: CLIENT_VERSION,
  };
}

/** One command of the container engine, run to its end without holding the runner's loop. */
function engineRun(ctx, engine, args, timeout) {
  return new Promise((resolve) => {
    const child = ctx.spawn(engine, args, { stdio: ["ignore", "pipe", "pipe"], env: ctx.env });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk) => (stdout += chunk));
    child.stderr.on("data", (chunk) => (stderr = (stderr + chunk).slice(-2000)));
    const timer = setTimeout(() => child.kill("SIGKILL"), timeout);
    const done = (status) => {
      clearTimeout(timer);
      resolve({ status, stdout, stderr });
    };
    child.on("error", (error) => {
      stderr = error.message;
      done(127);
    });
    child.on("close", (code) => done(code ?? 1));
  });
}

/** Removes what a runner that was killed left running: every container of its runs (`runner/container.mjs`), never another runner's. */
export async function removeRunContainers(ctx, engine) {
  const { stdout } = await engineRun(ctx, engine, ["ps", "--all", "--quiet", "--filter", `label=vera.owner=${join(ctx.paths.clientHome, "code")}`], 30_000);
  const left = stdout.split("\n").filter(Boolean);
  if (left.length) await engineRun(ctx, engine, ["rm", "--force", ...left], 60_000);
}

/** How many runs work with each copy of a runner. One runner a machine (`holdRunner`), so this process knows them all. */
const inUse = new Map();

/** The image's repository, without its tag or digest. */
const imageName = (image) => image.replace(/@.*$/, "").replace(/:[^:/]*$/, "");

/** Removes the copies of earlier images of `name`, and the ones kept before copies had a name, that no run works with. */
function dropOldCopies(root, name, keep) {
  for (const entry of readdirSync(root)) {
    const dir = join(root, entry);
    if (dir === keep || inUse.has(dir) || entry.endsWith(".partial")) continue;
    const of = existsSync(join(dir, ".image")) ? readFileSync(join(dir, ".image"), "utf8") : null;
    if (of === null || of === name) removeTree(dir);
  }
}

/**
 * The runner the image carries, taken out of it once for each image and kept under the image's id, so a tag that moved is another copy:
 * `{ id, dir, release }`. The card runs in the image `id`, and calls `release` when it is over.
 */
export async function runnerCode(ctx, engine, image) {
  const must = async (args, timeout) => {
    const result = await engineRun(ctx, engine, args, timeout);
    if (result.status !== 0) throw new Error(`${engine} ${args[0]} of the run image failed: ${result.stderr.trim().split("\n").pop()}`);
    return result.stdout.trim();
  };
  const inspect = () => engineRun(ctx, engine, ["image", "inspect", "--format", "{{.Id}}", image], 30_000);
  // A digest names one image for good. A tag is asked again, and what is here serves where the registry does not answer or has none.
  if (!image.includes("@")) await engineRun(ctx, engine, ["pull", image], 30 * 60_000);
  let found = await inspect();
  if (found.status !== 0) {
    await must(["pull", image], 30 * 60_000);
    found = await inspect();
  }
  const id = found.stdout.trim();
  if (found.status !== 0 || !id) throw new Error(`${engine} does not say which image ${image} is`);
  const root = join(ctx.paths.clientHome, "runner");
  const dir = join(root, id.replace(/^sha256:/, "").slice(0, 32));
  inUse.set(dir, (inUse.get(dir) ?? 0) + 1);
  const release = () => {
    const left = inUse.get(dir) - 1;
    if (left) inUse.set(dir, left);
    else inUse.delete(dir);
  };
  try {
    if (!existsSync(join(dir, "executor.mjs"))) {
      const container = await must(["create", id], 60_000);
      // Two cards on a new image take it out side by side, each into a directory of its own; the first to finish is kept.
      const partial = `${dir}.${randomBytes(4).toString("hex")}.partial`;
      try {
        ensureDir(root, 0o700);
        await must(["cp", `${container}:/opt/vera/runner`, partial], 120_000);
        writeFileSync(join(partial, ".image"), imageName(image));
        try {
          renameSync(partial, dir);
        } catch (error) {
          if (!existsSync(join(dir, "executor.mjs"))) throw error;
        }
      } finally {
        removeTree(partial);
        await engineRun(ctx, engine, ["rm", "--force", container], 60_000);
      }
    }
    dropOldCopies(root, imageName(image), dir);
  } catch (error) {
    release();
    throw error;
  }
  return { id, dir, release };
}

/** Works one claimed card: the job from Vera, the runner out of its image, and that runner for the rest. */
function cardExecutor(ctx, engine) {
  return async (claim, api, signal) => {
    const answer = await api("job");
    if (answer.status !== 200) throw new Error(`Vera answered ${answer.status} for the card's job`);
    // What may pass (GitHub did not answer) gives the card back, counted like a run that broke.
    if (!answer.json.ok && answer.json.retry) throw new Error(answer.json.reason);
    if (!answer.json.ok) return api("failed", { reason: answer.json.reason });
    const { job } = answer.json;
    const code = await runnerCode(ctx, engine, job.image);
    let result;
    try {
      const { executeCard } = await import(pathToFileURL(join(code.dir, "executor.mjs")).href);
      // The containers are of the image the runner came out of, whatever its tag names by now.
      result = await executeCard({ job: { ...job, image: code.id }, claim, api, signal, engine, origin: configured(ctx).origin, root: join(ctx.paths.clientHome, "code"), log: (line) => ctx.err(`vera: ${line}`) });
    } finally {
      code.release();
    }
    ctx.out(`vera: the card ${claim.identifier ?? claim.id}: ${result.status}${result.reason ? ` (${result.reason})` : ""}`);
  };
}

/**
 * The runner's loop, until `signal` aborts: it asks for work, keeps the claim of each card it is given alive while `execute` works it, and
 * gives everything back when it stops. `execute(claim, api, signal)` works one card; `api(op, body)` asks the service under the claim.
 */
export async function runRunner(ctx, { signal, execute, heartbeatMs = HEARTBEAT_MS, retryMs = RETRY_MS, refusedMs = REFUSED_MS } = {}) {
  const running = new Map();
  /** A key that ended: Vera is not asked again with it. The process stays, since its service would only start it again. */
  let ended = null;
  /** How often each card's run broke here, and until when no work is asked for after one did. */
  const broken = new Map();
  let cooling = 0;
  const pause = (ms) => new Promise((resolve) => {
    if (signal?.aborted) return resolve();
    const timer = setTimeout(done, ms);
    function done() {
      clearTimeout(timer);
      signal?.removeEventListener("abort", done);
      resolve();
    }
    signal?.addEventListener("abort", done, { once: true });
  });

  function work(config, claim) {
    const stop = new AbortController();
    signal?.addEventListener("abort", () => stop.abort(), { once: true });
    // The same card again (the head was away past the lease): the run that had it ends before another touches its checkout and containers.
    const prior = running.get(claim.key);
    prior?.stop.abort();
    const api = async (op, body = {}) => {
      const answer = await runnerCall(ctx, config, op, { ...body, claim });
      // The card is no longer this runner's, or the runner no longer welcome: nothing more is done with it.
      if ([401, 403, 409].includes(answer.status)) stop.abort();
      return answer;
    };
    let heard = Date.now();
    const beat = setInterval(async () => {
      const answer = await api("heartbeat").catch(() => null);
      if (answer?.status === 200) {
        heard = Date.now();
        if (answer.json?.token) claim.token = answer.json.token;
      } else if (Date.now() - heard >= (claim.leaseMs ?? CLAIM_LEASE_MS)) {
        // Out of reach for a whole lease: the card is somebody else's by now, or will be.
        stop.abort();
      }
    }, heartbeatMs);
    const entry = { stop };
    entry.done = (async () => {
      try {
        await prior?.done;
        if (stop.signal.aborted) return;
        await execute(claim, api, stop.signal);
        broken.delete(claim.key);
      } catch (error) {
        ctx.err(`vera: the card ${claim.identifier ?? claim.id} stopped: ${error.message}`);
        if (stop.signal.aborted) return;
        const times = (broken.get(claim.key) ?? 0) + 1;
        broken.set(claim.key, times);
        cooling = Date.now() + retryMs * 2 ** (times - 1);
        await (times < BROKEN_MAX ? api("give-back") : api("failed", { reason: error.message })).catch(() => {});
      } finally {
        clearInterval(beat);
        if (running.get(claim.key) === entry) running.delete(claim.key);
      }
    })();
    running.set(claim.key, entry);
  }

  let config = configured(ctx);
  let said = null;
  while (!signal?.aborted) {
    config = configured(ctx);
    // `vera code disable` takes the block away.
    if (!config.code) break;
    if (config.key === ended) {
      await pause(refusedMs);
      continue;
    }
    if (Date.now() < cooling) {
      await pause(cooling - Date.now());
      continue;
    }
    let answer;
    try {
      // At capacity the request still goes, so the runner is seen; the service gives no more than the capacity.
      answer = await runnerCall(ctx, config, "poll", { report: runnerReport(ctx, config.code, execute) }, { timeout: POLL_TIMEOUT_MS, signal });
    } catch (error) {
      if (signal?.aborted) break;
      ctx.err(`vera: ${error.message}`);
      if (error.status === 410) ended = config.key;
      else await pause(retryMs);
      continue;
    }
    const refusal = runnerRefusal(answer);
    if (refusal) {
      if (refusal !== said) ctx.err(`vera: ${refusal}`);
      said = refusal;
      await pause(answer.status === 502 ? retryMs : refusedMs);
      continue;
    }
    said = null;
    const claim = answer.json?.claim;
    if (claim && execute) work(config, claim);
    // A head that answered at once with nothing is not asked again at once.
    else await pause(1000);
  }
  await Promise.all([...running.values()].map((entry) => entry.done));
  if (config.key === ended) return;
  try {
    await runnerCall(ctx, config, "stop", {}, { timeout: 15000 });
  } catch (error) {
    ctx.err(`vera: Vera was not told this runner stopped (${error.message}); what it held goes back to the queue by itself.`);
  }
}

async function codeRun(ctx) {
  const release = holdRunner(ctx);
  if (!release) {
    ctx.err("vera: a code runner is already running on this machine (`vera code status`).");
    return 1;
  }
  const stop = new AbortController();
  for (const name of ["SIGTERM", "SIGINT"]) process.once(name, () => stop.abort());
  // A newer client on disk: end, and the service starts that one.
  const fingerprint = () => (lstatOrNull(ctx.paths.script)?.isFile() ? sha256(readFileSync(ctx.paths.script)) : null);
  const started = fingerprint();
  const watch = setInterval(() => started !== null && fingerprint() !== started && stop.abort(), DOOR_UPDATE_CHECK_MS);
  watch.unref();
  const engine = engineOf(ctx);
  try {
    if (engine) await removeRunContainers(ctx, engine);
    await runRunner(ctx, { signal: stop.signal, execute: engine ? cardExecutor(ctx, engine) : undefined });
  } finally {
    release();
  }
  return 0;
}

async function codeCommand(ctx, [sub], flags) {
  if (sub === "enable") await codeEnable(ctx, { capacity: flags.capacity, browser: !flags["without-browser"], nested: !flags["without-nested"] });
  else if (sub === "disable") await codeDisable(ctx);
  else if (sub === "status") codeStatus(ctx);
  else if (sub === "run") return codeRun(ctx);
  else {
    ctx.out(HELP);
    return sub === undefined || sub === "help" ? 0 : 2;
  }
  return 0;
}

// ===== the browser door ============================================================================================================

// A person's Vera browsers are reachable from this machine's coding agents as Chrome DevTools endpoints: `vera browser url <profile>` prints
// `http://127.0.0.1:<port>/<token>`, which an agent puts where it takes a CDP URL (`app.cdp_url`). The door below listens on that port and forwards
// everything (JSON calls and WebSockets) to the head's `/api/machines/remote/browser/<profile>` with this machine's key, rewriting the addresses the
// answers carry back to the door's own. The token is the only thing a local program needs; the machine key never leaves this process.

const hash = (value) => createHash("sha256").update(value).digest();
/** Constant-time comparison of two strings of any length. */
const sameSecret = (a, b) => timingSafeEqual(hash(a), hash(b));
const doorRefusal = (why) => JSON.stringify({ error: `vera door: ${why}` });
const escapeRegExp = (text) => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
const HEAD_BROWSER = "/api/machines/remote/browser";

function readDoorToken(ctx) {
  const token = readText(ctx.paths.doorToken)?.trim();
  return token && /^[A-Za-z0-9_-]{32,}$/.test(token) ? token : null;
}

/** The machine's door token: made on first use, in a file only its owner reads. */
function doorToken(ctx) {
  const existing = readDoorToken(ctx);
  if (existing) return existing;
  const token = randomBytes(32).toString("base64url");
  ensureDir(dirname(ctx.paths.doorToken), 0o700);
  writeFileAtomic(ctx.paths.doorToken, `${token}\n`, 0o600);
  return token;
}

/** Every address the head's answer carries (WebSocket, frontend, relative) as the door's own: `local` is `127.0.0.1:<port>/<token>`. */
export function rewriteDoorUrls(text, profile, local) {
  const path = `${HEAD_BROWSER}/${escapeRegExp(encodeURIComponent(profile))}`;
  return text
    .replace(new RegExp(`(https?|wss?)://[^/"'\\s?#]+${path}`, "g"), (_, scheme) => `${scheme.startsWith("ws") ? "ws" : "http"}://${local}`)
    .replace(new RegExp(`([?&]wss?=)[^/"'\\s&]+${path}`, "g"), (_, lead) => `${lead}${local}`)
    .replace(new RegExp(`(?<=["'])${path}(?=[/"'?])`, "g"), `/${local.slice(local.indexOf("/") + 1)}`);
}

/** What a request to the door asks of the head, or the sentence that refuses it. */
function doorRoute(ctx, req, profile) {
  const config = loadConfig(ctx);
  if (!config) return { status: 503, why: "this machine is not connected to Vera" };
  const token = readDoorToken(ctx);
  if (!token) return { status: 503, why: "this machine has no door token yet; run `vera browser url <profile>`" };
  const host = String(req.headers.host ?? "").replace(/:\d+$/, "");
  if (host !== "127.0.0.1" && host !== "localhost" && host !== "[::1]") return { status: 403, why: "the door answers only to this machine's own address" };
  const url = new URL(req.url, "http://door.invalid");
  const [first, ...others] = url.pathname.slice(1).split("/");
  const bearer = /^Bearer (.+)$/.exec(String(req.headers.authorization ?? ""))?.[1];
  let rest;
  if (first && sameSecret(first, token)) rest = `/${others.join("/")}`;
  else if (bearer && sameSecret(bearer, token)) rest = url.pathname;
  else return { status: 401, why: "the door's token is missing or wrong (it is the first part of the address `vera browser url` prints)" };
  const target = new URL(`${config.origin}${HEAD_BROWSER}/${encodeURIComponent(profile)}${rest === "/" ? "" : rest}${url.search}`);
  const headers = { ...req.headers, host: target.host, authorization: `Bearer ${config.key}`, "accept-encoding": "identity" };
  for (const name of ["origin", "cookie", "proxy-authorization", "proxy-connection"]) delete headers[name];
  return { target, headers, token, rest };
}

function refuseHttp(res, { status, why }) {
  res.writeHead(status, { "content-type": "application/json", "cache-control": "no-store" });
  res.end(doorRefusal(why));
}

const HOP_HEADERS = new Set(["connection", "keep-alive", "transfer-encoding", "proxy-connection", "upgrade"]);

function forwardHttp(ctx, req, res, profile, port) {
  const route = doorRoute(ctx, req, profile);
  if (!route.target) return refuseHttp(res, route);
  const headers = { ...route.headers };
  delete headers.connection;
  const isJson = route.rest === "/json" || route.rest.startsWith("/json/");
  const upstream = (route.target.protocol === "https:" ? httpsRequest : httpRequest)(route.target, { method: req.method, headers });
  const timer = isJson ? setTimeout(() => upstream.destroy(new Error("Vera did not answer in time")), DOOR_JSON_TIMEOUT_MS) : null;
  const fail = (error) => {
    clearTimeout(timer);
    if (res.headersSent) return res.destroy();
    refuseHttp(res, { status: 502, why: `could not reach Vera (${error.cause?.code ?? error.code ?? error.message})` });
  };
  upstream.on("error", fail);
  req.on("aborted", () => upstream.destroy());
  upstream.on("response", (answer) => {
    const out = Object.fromEntries(Object.entries(answer.headers).filter(([name]) => !HOP_HEADERS.has(name)));
    if (!isJson || !String(answer.headers["content-type"] ?? "").includes("json")) {
      clearTimeout(timer);
      res.writeHead(answer.statusCode ?? 502, out);
      answer.pipe(res);
      return;
    }
    const chunks = [];
    answer.on("data", (chunk) => chunks.push(chunk));
    answer.on("error", fail);
    answer.on("end", () => {
      clearTimeout(timer);
      const body = Buffer.from(rewriteDoorUrls(Buffer.concat(chunks).toString("utf8"), profile, `${DOOR_HOST}:${port}/${route.token}`));
      res.writeHead(answer.statusCode ?? 502, { ...out, "content-length": body.length });
      res.end(body);
    });
  });
  req.pipe(upstream);
}

/** A WebSocket: the upgrade goes to the head with the machine's key and, once the head agrees, both sockets are one pipe (no frame is read or capped). */
function forwardUpgrade(ctx, req, socket, head, profile) {
  socket.on("error", () => socket.destroy());
  const refuse = ({ status, why }) => {
    const body = doorRefusal(why);
    socket.end(`HTTP/1.1 ${status} Refused\r\ncontent-type: application/json\r\ncontent-length: ${Buffer.byteLength(body)}\r\nconnection: close\r\n\r\n${body}`);
  };
  const route = doorRoute(ctx, req, profile);
  if (!route.target) return refuse(route);
  const upstream = (route.target.protocol === "https:" ? httpsRequest : httpRequest)(route.target, { method: "GET", headers: route.headers });
  upstream.on("error", (error) => refuse({ status: 502, why: `could not reach Vera (${error.cause?.code ?? error.code ?? error.message})` }));
  upstream.on("response", (answer) => {
    // The head refused the upgrade: its own answer goes back as it is.
    const lines = [`HTTP/1.1 ${answer.statusCode} ${answer.statusMessage ?? ""}`];
    for (let i = 0; i < answer.rawHeaders.length; i += 2) if (!HOP_HEADERS.has(answer.rawHeaders[i].toLowerCase())) lines.push(`${answer.rawHeaders[i]}: ${answer.rawHeaders[i + 1]}`);
    socket.write(`${lines.join("\r\n")}\r\nconnection: close\r\n\r\n`);
    answer.pipe(socket);
  });
  upstream.on("upgrade", (answer, upSocket, upHead) => {
    const lines = [`HTTP/1.1 101 ${answer.statusMessage || "Switching Protocols"}`];
    for (let i = 0; i < answer.rawHeaders.length; i += 2) lines.push(`${answer.rawHeaders[i]}: ${answer.rawHeaders[i + 1]}`);
    socket.write(`${lines.join("\r\n")}\r\n\r\n`);
    if (upHead.length) socket.write(upHead);
    if (head.length) upSocket.write(head);
    const close = () => {
      socket.destroy();
      upSocket.destroy();
    };
    socket.on("error", close);
    upSocket.on("error", close);
    socket.on("close", close);
    upSocket.on("close", close);
    socket.setNoDelay(true);
    upSocket.setNoDelay(true);
    upSocket.pipe(socket);
    socket.pipe(upSocket);
  });
  upstream.end();
}

/**
 * Listens on the port of every profile in the state file (and picks up the ones `vera browser url` adds later), forwarding to the head.
 * Answers `{ reconcile, ready, close }`; `close` stops the listeners, drops open connections and clears the timers.
 */
export function startDoor(ctx) {
  const open = new Map(); // port -> { profile, server }
  const sockets = new Set();
  const reported = new Set();
  const listen = (profile, port) => {
    const server = createServer((req, res) => forwardHttp(ctx, req, res, profile, port));
    server.on("upgrade", (req, socket, head) => {
      sockets.add(socket);
      socket.on("close", () => sockets.delete(socket));
      forwardUpgrade(ctx, req, socket, head, profile);
    });
    server.on("error", (error) => {
      open.delete(port);
      if (!reported.has(port)) ctx.out(`The browser door could not listen on ${DOOR_HOST}:${port} for ${profile} (${error.code ?? error.message}); it tries again.`);
      reported.add(port);
    });
    server.on("listening", () => reported.delete(port));
    open.set(port, { profile, server });
    server.listen(port, DOOR_HOST);
  };
  const reconcile = () => {
    const ports = loadState(ctx).browser?.ports ?? {};
    const wanted = new Map(Object.entries(ports).map(([profile, port]) => [port, profile]));
    for (const [port, entry] of open) {
      if (wanted.get(port) !== entry.profile) {
        entry.server.close();
        entry.server.closeAllConnections?.();
        open.delete(port);
      }
    }
    for (const [port, profile] of wanted) if (!open.has(port)) listen(profile, port);
  };
  reconcile();
  const timer = setInterval(reconcile, DOOR_RECONCILE_MS);
  return {
    reconcile,
    ready: () => Promise.all([...open.values()].map(({ server }) => (server.listening ? null : new Promise((resolve) => server.once("listening", resolve).once("error", resolve))))),
    close: async () => {
      clearInterval(timer);
      for (const socket of sockets) socket.destroy();
      await Promise.all([...open.values()].map(({ server }) => new Promise((resolve) => {
        server.close(() => resolve());
        server.closeAllConnections?.();
      })));
      open.clear();
    },
  };
}

/** `vera browser door`: runs until it is stopped, or until a sync replaces this client with a new one (the service manager starts the new one). */
async function runDoor(ctx) {
  doorToken(ctx);
  const door = startDoor(ctx);
  const fingerprint = () => (lstatOrNull(ctx.paths.script)?.isFile() ? sha256(readFileSync(ctx.paths.script)) : null);
  const started = fingerprint();
  await new Promise((resolve) => {
    process.once("SIGTERM", () => resolve());
    process.once("SIGINT", () => resolve());
    if (started !== null) {
      const watch = setInterval(() => {
        if (fingerprint() !== started) resolve();
      }, DOOR_UPDATE_CHECK_MS);
      watch.unref();
    }
  });
  await door.close();
}

function portFree(port) {
  return new Promise((resolve) => {
    const probe = createNetServer();
    probe.once("error", () => resolve(false));
    probe.listen(port, DOOR_HOST, () => probe.close(() => resolve(true)));
  });
}

/** This machine's stable port for a profile: the one in the state file, else the first in the range that no profile holds and nothing listens on. */
export async function browserPort(ctx, profile) {
  const state = loadState(ctx);
  const ports = state.browser?.ports ?? {};
  if (ports[profile]) return ports[profile];
  const [low, high] = ctx.doorPorts;
  const held = new Set(Object.values(ports));
  for (let port = low; port <= high; port += 1) {
    if (held.has(port) || !(await portFree(port))) continue;
    saveState(ctx, { ...state, browser: { ...state.browser, ports: { ...ports, [profile]: port } } });
    return port;
  }
  throw new Error(`No free port between ${low} and ${high} for the browser ${profile}.`);
}

/** The person's profiles from the head: `[{ name, purpose, state }]`. */
async function browserProfiles(ctx) {
  const config = loadConfig(ctx);
  if (!config) throw new Error("This machine is not connected. Run the command from Connections, Machines in Vera.");
  const answer = await call(ctx, config.origin, "/browser", { key: config.key });
  if (answer.status !== 200) throw new Error(`Vera refused the browser list (${answer.status})${answer.json?.message ? `: ${answer.json.message}` : answer.json?.code ? `: ${answer.json.code}` : ""}.`);
  const profiles = Array.isArray(answer.json) ? answer.json : answer.json?.profiles;
  if (!Array.isArray(profiles)) throw new Error("Vera answered the browser list in a form this client does not know; update it with `vera sync`.");
  return profiles;
}

export async function browserList(ctx) {
  const profiles = await browserProfiles(ctx);
  if (profiles.length === 0) ctx.out("No browsers in Vera for this person.");
  for (const profile of profiles) ctx.out([profile.name, profile.state ?? "", profile.purpose ?? ""].filter((part, at) => at === 0 || part).join("  "));
  return profiles;
}

/** Prints (and answers) the address an agent puts in `app.cdp_url` for one of the person's browsers. */
export async function browserUrl(ctx, profile) {
  if (!profile) throw new Error("Usage: vera browser url <profile>");
  const profiles = await browserProfiles(ctx);
  if (!profiles.some((candidate) => candidate.name === profile)) throw new Error(`There is no browser named ${profile} in Vera. \`vera browser list\` shows the person's.`);
  const port = await locked(ctx, () => browserPort(ctx, profile));
  const url = `http://${DOOR_HOST}:${port}/${doorToken(ctx)}`;
  ctx.out(url);
  return url;
}

const HANDOFF_USAGE = [
  'Usage: vera browser handoff <profile> "<site and what is needed, at most 90 characters>" [--step "<what to do>"]... [--page <url>] [--timeout-min N]',
  "       vera browser handoff --end <profile>",
];
const HANDOFF_MIN_MINUTES = 1;
const HANDOFF_MAX_MINUTES = 60;
/** Polls in a row that may fail before the wait gives up: the handoff itself goes on without us. */
const HANDOFF_POLL_FAILURES = 5;

/** What Vera's refusal of a handoff call says, or null when it is not one (a 5xx, a 401: the caller throws). */
function handoffRefusal(answer, profile) {
  if (answer.status === 403 || answer.status === 404) return `There is no browser named ${profile} in Vera. \`vera browser list\` shows the person's.`;
  if (answer.status === 400) return answer.json?.reason ?? answer.json?.code ?? "Vera did not accept the request.";
  return null;
}

function handoffFailure(answer, what) {
  return new Error(`Vera could not ${what} (${answer.status || "no answer"})${answer.json?.code ? `: ${answer.json.code}` : ""}.`);
}

/**
 * Asks Vera to hand one of the person's browsers over to them (a login wall, a one-time code, a CAPTCHA, a confirmation the agent may
 * not give itself) and waits until they are done: their phone is notified and the screen opens in the app, like any other handoff.
 * Exit codes are `worker-handoff`'s: 0 the handoff ended (answered or closed), 2 refused or a usage error, 3 it expired with no answer.
 * `end` closes the one this machine opened.
 */
export async function browserHandoff(ctx, { profile, reason, steps = [], page, timeoutMin, end = false }) {
  const usage = (line) => {
    if (line) ctx.err(line);
    for (const text of HANDOFF_USAGE) ctx.err(text);
    return 2;
  };
  if (!profile || (!end && !reason)) return usage();
  let minutes;
  if (timeoutMin !== undefined) {
    minutes = Number(timeoutMin);
    if (!(minutes >= HANDOFF_MIN_MINUTES && minutes <= HANDOFF_MAX_MINUTES)) return usage(`--timeout-min is a number of minutes from ${HANDOFF_MIN_MINUTES} to ${HANDOFF_MAX_MINUTES}.`);
  }
  if (page !== undefined && !/^https?:\/\/\S+$/.test(page)) return usage("--page must be an http(s) address.");
  const config = loadConfig(ctx);
  if (!config) throw new Error("This machine is not connected. Run the command from Connections, Machines in Vera.");
  const path = `/browser/${encodeURIComponent(profile)}/handoff`;

  if (end) {
    const closed = await call(ctx, config.origin, path, { method: "DELETE", key: config.key });
    const refusal = handoffRefusal(closed, profile);
    if (refusal) {
      ctx.err(refusal);
      return 2;
    }
    if (closed.status !== 200 || typeof closed.json?.closed !== "boolean") throw handoffFailure(closed, "close the handoff");
    if (!closed.json.closed) {
      ctx.err(`Nothing was closed: ${closed.json.reason ?? "no handoff of this machine is open"}.`);
      return 2;
    }
    ctx.out(`Handoff on ${profile} closed. Take a new snapshot before going on.`);
    return 0;
  }

  let asked;
  try {
    // Longer than the head gives the escalation service, which starts the profile's browser before it answers.
    asked = await call(ctx, config.origin, path, { method: "POST", key: config.key, body: { reason, ...(steps.length ? { steps } : {}), ...(page === undefined ? {} : { page }), ...(minutes === undefined ? {} : { timeoutMin: minutes }) }, timeout: 110000 });
  } catch (error) {
    asked = { status: 0, json: null, error };
  }
  // No answer says nothing about the handoff: it may be open and on the person's phone, so look before saying it failed.
  if (asked.status === 0 || asked.status >= 500) {
    const status = await call(ctx, config.origin, path, { key: config.key, timeout: 15000 }).catch(() => null);
    if (status?.status === 200 && status.json?.open === true && status.json.heldBy === "machine") asked = { status: 200, json: { granted: true, deadline: status.json.deadline } };
    else if (asked.error) throw asked.error;
  }
  const refusal = handoffRefusal(asked, profile);
  if (refusal) {
    ctx.err(`handoff refused: ${refusal}`);
    return 2;
  }
  if (asked.status !== 200 || typeof asked.json?.granted !== "boolean") throw handoffFailure(asked, "ask for the handoff");
  if (!asked.json.granted) {
    ctx.err(`handoff refused: ${asked.json.reason ?? "Vera gave no reason"}`);
    return 2;
  }
  ctx.err(`Handoff open on ${profile}: the owner was notified and opens the screen in the app. Waiting for them${asked.json.deadline ? ` (until ${asked.json.deadline})` : ""}.`);

  let failures = 0;
  for (;;) {
    await ctx.sleep(POLL_MS);
    let status;
    try {
      status = await call(ctx, config.origin, path, { key: config.key, timeout: 15000 });
    } catch (error) {
      status = { status: 0, json: null, error };
    }
    if (status.status !== 200 || typeof status.json?.open !== "boolean") {
      failures += 1;
      if (failures >= HANDOFF_POLL_FAILURES) throw new Error(`Vera stopped answering while waiting${status.error ? ` (${status.error.message})` : ` (${status.status})`}. The handoff may still be open: \`vera browser handoff --end ${profile}\` closes it.`);
      continue;
    }
    failures = 0;
    // Still ours while a machine holds it; another holder on the profile means ours is over (a profile holds one handoff).
    if (status.json.open && status.json.heldBy === "machine") continue;
    // After its deadline the head no longer shows it open, so an end at or past the deadline is an expiry. Both times are the head's own.
    const deadline = Date.parse(asked.json.deadline ?? "");
    const now = Date.parse(status.json.now ?? "");
    if (Number.isFinite(deadline) && Number.isFinite(now) && now >= deadline) {
      ctx.err(`Handoff on ${profile} expired with no answer. Leave the work as it is and say what is still waiting on the owner.`);
      return 3;
    }
    ctx.out(`Handoff on ${profile} ended. Take a new snapshot before going on.`);
    return 0;
  }
}

// ===== vera ask ====================================================================================================================

const ASK_USAGE = [
  'Usage: vera ask "<question>" [--option "<answer>"]... [--context "<what it is about>"] [--expires-min N]',
  "       vera ask --wait <id>",
];
/** How often the answer is asked for while the command waits. */
const ASK_POLL_MS = 5000;

function askFailure(answer, what) {
  return new Error(`Vera could not ${what} (${answer.status || "no answer"})${answer.json?.code ? `: ${answer.json.code}` : ""}.`);
}

/** Waits for the answer of question `id`, printing it: 0 answered, 3 it expired with no answer. */
async function awaitAnswer(ctx, config, id) {
  let failures = 0;
  for (;;) {
    let status;
    try {
      status = await call(ctx, config.origin, `/ask/${id}`, { key: config.key, timeout: 15000 });
    } catch (error) {
      status = { status: 0, json: null, error };
    }
    if (status.status === 200 && status.json?.status === "answered") {
      ctx.out(status.json.answer);
      return 0;
    }
    if (status.status === 200 && status.json?.status === "expired") {
      ctx.err("The question expired with no answer. Do not take that as a yes: leave the work as it is and say what is still waiting.");
      return 3;
    }
    if (status.status === 200 && status.json?.status === "pending") failures = 0;
    else {
      if (status.status === 401 || status.status === 403 || status.status === 404) throw askFailure(status, "read the answer");
      failures += 1;
      if (failures >= HANDOFF_POLL_FAILURES) throw new Error(`Vera stopped answering while waiting. The question stays open: \`vera ask --wait ${id}\` waits for it again.`);
    }
    await ctx.sleep(ASK_POLL_MS);
  }
}

/**
 * Asks the person this machine belongs to a question: it reaches their phone and a card in the app, and the command waits and prints what
 * they answered (one of the options when some were given). The answer is for the agent to read; it approves nothing by itself.
 */
export async function askCommand(ctx, words, { options = [], context, expiresMin, wait } = {}) {
  const usage = (line) => {
    if (line) ctx.err(line);
    for (const text of ASK_USAGE) ctx.err(text);
    return 2;
  };
  const question = words.join(" ").trim();
  if (!question && !wait) return usage();
  const config = loadConfig(ctx);
  if (!config) throw new Error("This machine is not connected. Run the command from Connections, Machines in Vera.");
  if (wait) return /^gate-[0-9a-f-]{36}$/.test(wait) ? awaitAnswer(ctx, config, wait) : usage("--wait takes the id the question was given.");
  const minutes = expiresMin === undefined ? undefined : Number(expiresMin);
  if (minutes !== undefined && !(minutes >= 1 && minutes <= 2880)) return usage("--expires-min is a number of minutes from 1 to 2880.");
  const asked = await call(ctx, config.origin, "/ask", { method: "POST", key: config.key, body: { question, ...(options.length ? { options } : {}), ...(context ? { context } : {}), ...(minutes === undefined ? {} : { expiresMin: minutes }) } });
  if (asked.status === 400 || asked.status === 429) {
    ctx.err(`question refused: ${asked.json?.reason ?? asked.json?.code}`);
    return 2;
  }
  if (asked.status === 403) {
    ctx.err("question refused: this machine may not ask (Connections, Machines in Vera switches it).");
    return 2;
  }
  if (asked.status !== 200 || typeof asked.json?.id !== "string") throw askFailure(asked, "ask the question");
  ctx.err(`Question sent (${asked.json.id}), open until ${asked.json.deadline}. Waiting for the answer.`);
  return awaitAnswer(ctx, config, asked.json.id);
}

// ===== vera notify, vera artifact ===================================================================================================

const NOTIFY_USAGE = ['Usage: vera notify "<title>" [--class progress|done|problem] [--link <page of the app>]'];
const ARTIFACT_USAGE = [
  'Usage: vera artifact publish <page.html> --title "<title>" [--slug <id>] [--project <name>]',
  "       vera artifact list",
  "       vera artifact get <id> [--html]",
];

/** What the head refused, in its own words where it gives them; `what` names the profile's switch for a 403. */
function refused(ctx, answer, what) {
  if (answer.status === 403) ctx.err(`refused: this machine may not ${what} (Connections, Machines in Vera switches it).`);
  else ctx.err(`refused: ${answer.json?.reason ?? answer.json?.error?.message ?? answer.json?.code ?? `Vera answered ${answer.status}`}`);
  return 2;
}

function connected(ctx) {
  const config = loadConfig(ctx);
  if (!config) throw new Error("This machine is not connected. Run the command from Connections, Machines in Vera.");
  return config;
}

// ===== a folder into a project ======================================================================================================

const PROJECT_USAGE = ["vera project import <folder> [--project <name>] [--dry-run] [--archive]"];
/** The head's limits, so a file it would refuse is listed instead of sent (`src/services/projects/store.mjs`, the head's instructions). */
const PROJECT_PAGE_BYTES = 1024 * 1024;
const PROJECT_DOCUMENT_BYTES = 20 * 1024 * 1024;
const PROJECT_INSTRUCTIONS_CHARS = 16000;
const PROJECT_FILES = 2000;
const PROJECT_DEPTH = 6;
const PAGE_NAME = /\.(md|txt)$/i;
const DOCUMENT_NAME = /\.(pdf|docx?|odt|rtf|xlsx?|ods|pptx?|odp|eml|png|jpe?g|gif|webp|svg)$/i;
const DATA_NAME = /\.(csv|tsv|jsonl?|ndjson|parquet|sqlite3?|db|sql|dump|bak|mbox|zip|tar|gz|7z|rar)$/i;
const IMPORT_SECRET_NAME = /(^|[._ -])(secrets?|credentials?|passwords?|passwd|tokens?|private[._ -]?key|id_(rsa|ed25519|ecdsa))([._ -]|$)|\.(env|pem|key|pat|p12|pfx|jks|kdbx|ovpn)$|^\.env/i;
/** A value that reads as a key, whatever the file is called: it stays on the machine. */
const SECRET_TEXT = /-----BEGIN [A-Z ]*PRIVATE KEY-----|\b(sk-[A-Za-z0-9_-]{20,}|gh[pousr]_[A-Za-z0-9]{36}|github_pat_[A-Za-z0-9_]{40,}|lin_api_[A-Za-z0-9]{32,}|AKIA[0-9A-Z]{16}|xox[baprs]-[A-Za-z0-9-]{10,}|AIza[0-9A-Za-z_-]{35}|vm_[a-f0-9]{64}|[sr]k_(live|test)_[A-Za-z0-9]{16,})|\b[a-z][a-z0-9+.-]*:\/\/[^\s/:@]+:[^\s/@]+@/;
const SKIPPED_FOLDERS = new Set(["node_modules", "__pycache__"]);

/**
 * What of a folder goes into a project and what stays: `{ instructions, files: [{ from, path }], skipped: [{ path, why }] }`. The
 * agent instructions at its root become the project's instructions, its status file the status page, the rest keeps its paths.
 * Secrets, data files, hidden files, links and what is over a limit stay on the machine, each listed with why.
 */
export function planImport(root) {
  const skipped = [];
  const files = [];
  let instructions = null;
  const skip = (path, why) => void skipped.push({ path, why });
  const walk = (dir, prefix) => {
    for (const entry of readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
      const path = `${prefix}${entry.name}`;
      const from = join(dir, entry.name);
      if (entry.name.startsWith(".")) {
        skip(path, IMPORT_SECRET_NAME.test(entry.name) ? "a secrets file" : "hidden");
      } else if (entry.isSymbolicLink()) {
        skip(path, "a link");
      } else if (entry.isDirectory()) {
        if (SKIPPED_FOLDERS.has(entry.name)) skip(`${path}/`, "not the project's own content");
        else if (IMPORT_SECRET_NAME.test(entry.name)) skip(`${path}/`, "a folder of secrets");
        else walk(from, `${path}/`);
      } else if (entry.isFile()) {
        take(from, path, entry.name);
      }
    }
  };
  const take = (from, path, name) => {
    const page = PAGE_NAME.test(name);
    if (IMPORT_SECRET_NAME.test(name)) return skip(path, "a secrets file");
    if (DATA_NAME.test(name)) return skip(path, "a data file");
    if (!page && !DOCUMENT_NAME.test(name)) return skip(path, "not a page or a document");
    if (path.split("/").length > PROJECT_DEPTH) return skip(path, `more than ${PROJECT_DEPTH} folders deep`);
    if (path.length > 240 || path.split("/").some((part) => part !== part.trim())) return skip(path, "its name cannot be a page path");
    const size = statSync(from).size;
    if (size > (page ? PROJECT_PAGE_BYTES : PROJECT_DOCUMENT_BYTES)) return skip(path, `over ${page ? "1" : "20"} MiB`);
    if (page && SECRET_TEXT.test(readFileSync(from, "utf8"))) return skip(path, "it holds what reads as a key");
    files.push({ from, path });
  };
  walk(root, "");

  const atRoot = (name) => files.findIndex((file) => file.path.toLowerCase() === name);
  const agents = atRoot("agents.md") >= 0 ? atRoot("agents.md") : atRoot("claude.md");
  if (agents >= 0) {
    const text = readFileSync(files[agents].from, "utf8").trim();
    if (text.length <= PROJECT_INSTRUCTIONS_CHARS) {
      instructions = { path: files[agents].path, text };
      files.splice(agents, 1);
      const twin = instructions.path.toLowerCase() === "agents.md" ? atRoot("claude.md") : -1;
      if (twin >= 0) skip(files.splice(twin, 1)[0].path, "the instructions are taken from AGENTS.md");
    }
  }
  const status = atRoot("status.md");
  if (status >= 0) files[status] = { ...files[status], path: "status.md" };
  for (const file of files.splice(PROJECT_FILES)) skip(file.path, `a project holds at most ${PROJECT_FILES} files`);
  return { instructions, files, skipped };
}

/** Sends a folder of this machine into one of the person's projects, and says what stayed behind. */
export async function projectCommand(ctx, [sub, folder], { project, dryRun = false, archive = false } = {}) {
  if (sub !== "import" || !folder) {
    for (const line of PROJECT_USAGE) ctx.err(line);
    return 2;
  }
  const root = resolve(folder);
  if (!statSync(root, { throwIfNoEntry: false })?.isDirectory()) throw new Error(`${folder} is not a folder`);
  const name = (project ?? basename(root)).trim().slice(0, 100);
  const plan = planImport(root);
  const report = (sent, word = "imported") => {
    for (const { path } of sent) ctx.out(`${word}\t${path}`);
    for (const { path, why } of plan.skipped) ctx.out(`skipped\t${path}\t${why}`);
  };
  if (dryRun) {
    ctx.out(`project: ${name}`);
    if (plan.instructions) ctx.out(`instructions\t${plan.instructions.path}`);
    report(plan.files, "would import");
    return 0;
  }
  const config = connected(ctx);
  const opened = await call(ctx, config.origin, "/projects", { method: "POST", key: config.key, body: { name, instructions: plan.instructions?.text } });
  if (opened.status !== 200) return refused(ctx, opened, "import into projects");
  const { id, pages } = opened.json;
  if (plan.instructions) {
    if (opened.json.instructions === "set") ctx.out(`instructions\t${plan.instructions.path}`);
    else {
      /** Instructions are written only for a project this import makes: the file goes in as a page. */
      plan.files.unshift({ from: join(root, plan.instructions.path), path: plan.instructions.path });
    }
  }
  const held = new Map(pages.map((page) => [page.path, page]));
  const sent = [];
  let failed = 0;
  let lost = null;
  for (const file of plan.files) {
    const there = held.get(file.path);
    /** A starting page nobody has written is replaced; anything else of that name is the project's own. */
    if (there && there.op !== "frame") {
      plan.skipped.push({ path: file.path, why: "already in the project" });
      continue;
    }
    const query = new URLSearchParams({ path: file.path, ...(there ? { base: there.version } : {}) });
    let answer = null;
    if (!lost) {
      try {
        answer = await call(ctx, config.origin, `/projects/${id}/file?${query}`, { method: "PUT", key: config.key, raw: readFileSync(file.from), timeout: 120000 });
      } catch (error) {
        /** The network is gone: the rest is not tried, and everything is still listed. */
        lost = error.message;
      }
    }
    if (answer?.status === 200) sent.push(file);
    else {
      failed += 1;
      plan.skipped.push({ path: file.path, why: answer ? (answer.json?.error ?? answer.json?.code ?? `Vera answered ${answer.status}`) : `not sent: ${lost}` });
    }
  }
  report(sent);
  ctx.out(`${sent.length} imported into "${name}", ${plan.skipped.length} left on this machine: ${config.origin}/projects/${id}`);
  if (failed > 0) {
    ctx.err("Some files were not sent. Running the import again is safe: it adds what is missing.");
    return 1;
  }
  if (archive) await archiveFolder(ctx, root);
  return 0;
}

/** After an import, the folder is moved aside beside itself, on the person's yes at the terminal; nothing is deleted. */
async function archiveFolder(ctx, root) {
  if (!ctx.stdinIsTTY()) {
    ctx.err("Not archived: moving the folder asks for a yes at a terminal.");
    return;
  }
  let to = `${root}.imported`;
  for (let n = 2; existsSync(to); n += 1) to = `${root}.imported-${n}`;
  ctx.out(`Move ${root} to ${to}? Vera then holds the copy you work on. Type yes:`);
  if ((await ctx.readLine()).trim().toLowerCase() !== "yes") {
    ctx.out("Left where it was.");
    return;
  }
  renameSync(root, to);
  ctx.out(`Moved to ${to}`);
}

/** One push to the phone of the person this machine belongs to. */
export async function notifyCommand(ctx, words, { kind, link } = {}) {
  const title = words.join(" ").trim();
  if (!title) {
    for (const line of NOTIFY_USAGE) ctx.err(line);
    return 2;
  }
  const config = connected(ctx);
  // An address of this installation is taken as its page; any other is refused by the head.
  const page = link?.startsWith(`${config.origin}/`) ? link.slice(config.origin.length) : link;
  const answer = await call(ctx, config.origin, "/notify", { method: "POST", key: config.key, body: { title, ...(kind ? { class: kind } : {}), ...(page ? { link: page } : {}) } });
  if (answer.status !== 200) return refused(ctx, answer, "notify");
  ctx.err("Sent.");
  return 0;
}

/** Publishes, lists and reads the person's artifacts. */
export async function artifactCommand(ctx, [sub, target], { title, slug, project, html = false } = {}) {
  const usage = () => {
    for (const line of ARTIFACT_USAGE) ctx.err(line);
    return 2;
  };
  if (sub === "list") {
    const config = connected(ctx);
    const answer = await call(ctx, config.origin, "/artifacts", { key: config.key });
    if (answer.status !== 200) return refused(ctx, answer, "read artifacts");
    for (const item of answer.json.items ?? []) ctx.out(`${item.slug}\t${item.title}\t${item.url ?? ""}`);
    return 0;
  }
  if (sub === "get" && target) {
    if (!/^[a-z0-9][a-z0-9-]{1,62}$/.test(target)) return usage();
    const config = connected(ctx);
    const answer = await call(ctx, config.origin, `/artifacts/${target}${html ? "?html=1" : ""}`, { key: config.key });
    if (answer.status !== 200) return refused(ctx, answer, "read artifacts");
    ctx.out(html ? (answer.json.html ?? "") : JSON.stringify(answer.json, null, 2));
    return 0;
  }
  if (sub !== "publish" || !target || !title) return usage();
  const page = readFileSync(target, "utf8");
  const id = slug ?? title.normalize("NFKD").replace(/[\u0300-\u036f]/g, "").toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 63).replace(/-+$/, "");
  const config = connected(ctx);
  const answer = await call(ctx, config.origin, "/artifacts", { method: "POST", key: config.key, timeout: 120000, body: { slug: id, title, project: project ?? basename(process.cwd()).slice(0, 64), html: page, by: config.machineId } });
  if (answer.status !== 201) return refused(ctx, answer, "publish artifacts");
  ctx.out(answer.json.url ?? answer.json.slug);
  return 0;
}

async function browserCommand(ctx, [sub, profile, ...words], flags = {}, steps = []) {
  if (sub === "list") await browserList(ctx);
  else if (sub === "url") await browserUrl(ctx, profile);
  else if (sub === "door") await runDoor(ctx);
  else if (sub === "handoff") {
    const end = flags.end !== undefined;
    return await browserHandoff(ctx, { profile: end ? flags.end : profile, reason: words.join(" ").trim() || undefined, steps, page: flags.page, timeoutMin: flags["timeout-min"], end });
  } else {
    ctx.out(HELP);
    return sub === undefined || sub === "help" ? 0 : 2;
  }
  return 0;
}

// ===== keys =============================================================================================================

const SECRET_NAME = /^[a-z][a-z0-9-]{0,62}$/;
const ENV_KEY = /^[A-Za-z_][A-Za-z0-9_]*$/;
/** Variables a key may not set in a child: the ones that change what it loads, runs or where it looks, whatever a head, a name or a `.env` says. */
const ENV_REFUSED = /^(PATH|HOME|SHELL|IFS|PROMPT_COMMAND|BASH_ENV|BASH_FUNC_.*|ENV|NODE_OPTIONS|NODE_PATH|LD_[A-Z0-9_]+|DYLD_[A-Z0-9_]+|PYTHON(?:PATH|STARTUP|HOME|SAFEPATH)|PERL5(?:OPT|LIB)|RUBY(?:OPT|LIB)|JAVA_TOOL_OPTIONS|_JAVA_OPTIONS|JDK_JAVA_OPTIONS|GIT_(?:SSH|SSH_COMMAND|CONFIG.*|EXEC_PATH|ASKPASS)|SSH_ASKPASS)$/;
/** The file name of a key's .env: `.env`, `.env.local`, `secrets.env`, `.dev.vars`. A path the head names for anything else is not written. */
const ENV_FILE_NAME = /^(\.env(\..+)?|.+\.env|\.dev\.vars)$/;
const SECRET_MAX_BYTES = 16 * 1024;
const SIGNALS = ["SIGINT", "SIGTERM", "SIGHUP", "SIGQUIT", "SIGUSR2"];
/** How long `env with` waits for a child to end after a signal before it kills it, so the file does not outlive the signal by long. */
const KILL_AFTER_MS = 10000;

/** The types a key can be made with (`src/secrets/secret-schema.mjs`); the head refuses any other. */
const SECRET_TYPES = ["token", "env", "ssh-key", "dsn", "cloud", "aws", "file"];
const SECRET_TYPE_WIDTH = Math.max(...SECRET_TYPES.map((type) => type.length));

const SECRET_USAGE = [
  "usage:",
  "  vera secret list",
  "  vera secret get <name> [--show]            the value on standard output (refused on a terminal unless --show)",
  "  vera secret run <name>... -- <command>      run the command with each key in its environment (nothing is written to disk); each key is leased for the command and given back when it ends",
  "  vera secret file <name> <path>              write the value to a file only you can read",
  "  vera secret set <name> [--note <text>] [--type <type>] [--path <file>]   the value is read from standard input",
  "  vera env with <name> -- <command> [--force] write the key's .env, run the command, remove the file when it ends",
];

function connectedConfig(ctx) {
  const config = loadConfig(ctx);
  if (!config) throw new Error("This machine is not connected. Run the command from Connections, Machines in Vera.");
  return config;
}

/** The sentence for a refusal of the head's key routes: what it says is about a name or a rule, never a value. */
function secretFailure(answer, what, name) {
  const code = answer.json?.code;
  const message = typeof answer.json?.message === "string" ? ` ${answer.json.message}` : "";
  if (answer.status === 401) return new Error("Vera refused this machine's key: the machine may have been removed. `vera status` says what is set up.");
  if (code === "SECRETS_NOT_CONFIGURED") return new Error("This installation does not serve keys.");
  if (answer.status === 404 && name) return new Error(`No key named "${name}" is granted to this machine.`);
  if (code === "NOT_SET") return new Error(`The key "${name}" has no value yet.`);
  if (answer.status === 403 || answer.status === 409 || answer.status === 422) return new Error(`Vera refused to ${what}.${message}`);
  return new Error(`Vera could not ${what} (${answer.status || "no answer"})${code ? `: ${code}` : ""}.`);
}

function checkSecretName(name) {
  if (typeof name !== "string" || !SECRET_NAME.test(name)) throw new Error(`"${name ?? ""}" is not a key name: lowercase letters, digits and hyphens.`);
}

/**
 * One key from the head, under a lease: `{ name, type, path, value, leaseId }`. The head's answer to `POST /secrets/<name>/lease` is the value and the id of the lease it
 * was read under, which is given back with `giveBack` once the command that needed the key has ended. Nothing is kept: the value lives in the caller's locals until it is used.
 */
async function readSecret(ctx, config, name) {
  checkSecretName(name);
  const ask = () => call(ctx, config.origin, `/secrets/${name}/lease`, { method: "POST", key: config.key, body: {} });
  let answer = await ask();
  // A key that asks first: the owner has a question on their phone, and the read is made again once they answered it.
  if (answer.status === 409 && answer.json?.code === "APPROVAL_REQUIRED" && /^gate-[0-9a-f-]{36}$/.test(answer.json.ask ?? "")) {
    ctx.err(`Asked the owner to allow ${name}. Waiting for the answer.`);
    await awaitLeaseAnswer(ctx, config, answer.json.ask, name);
    answer = await ask();
  }
  if (answer.status !== 200 || typeof answer.json?.value !== "string") throw secretFailure(answer, `read ${name}`, name);
  const leaseId = typeof answer.json.lease?.id === "string" && /^ls_[0-9a-f]{24}$/.test(answer.json.lease.id) ? answer.json.lease.id : null;
  return { name, type: typeof answer.json.type === "string" ? answer.json.type : "token", path: typeof answer.json.path === "string" && answer.json.path !== "" ? answer.json.path : null, value: answer.json.value, leaseId };
}

/** Waits until the question `id` about the key `name` is answered; throws when it expires with no answer or cannot be followed. */
async function awaitLeaseAnswer(ctx, config, id, name) {
  let failures = 0;
  for (;;) {
    const answer = await call(ctx, config.origin, `/secrets/asks/${id}`, { key: config.key, timeout: 15000 }).catch(() => ({ status: 0, json: null }));
    if (answer.status === 200 && answer.json?.status === "answered") return;
    if (answer.status === 200 && answer.json?.status === "expired") throw new Error(`Nobody answered, so ${name} was not read.`);
    if (answer.status === 200) failures = 0;
    else if (answer.status === 401 || answer.status === 403 || answer.status === 404 || (failures += 1) >= HANDOFF_POLL_FAILURES) throw secretFailure(answer, `wait for the answer about ${name}`, name);
    await ctx.sleep(ASK_POLL_MS);
  }
}

/** Gives the leases back, each on its own and whatever happens to the others. A head that does not answer leaves the lease to its own end (a minute or two): the command already ran. */
async function giveBack(ctx, config, secrets) {
  for (const secret of secrets) {
    if (!secret.leaseId) continue;
    try {
      await call(ctx, config.origin, `/secrets/leases/${secret.leaseId}`, { method: "DELETE", key: config.key, timeout: 5000 });
    } catch {
      /* the lease ends by itself */
    }
  }
}

/** `KEY=value` lines of a .env value: `export` allowed, `#` comments and blank lines skipped, one pair of quotes stripped, no expansion. */
export function parseEnv(text) {
  const vars = {};
  let skipped = 0;
  for (const raw of String(text).split(/\r?\n/)) {
    const line = raw.trim();
    if (line === "" || line.startsWith("#")) continue;
    const match = /^(?:export\s+)?([^=\s]+)\s*=\s*(.*)$/.exec(line);
    if (!match || !ENV_KEY.test(match[1])) {
      skipped += 1;
      continue;
    }
    let value = match[2];
    if (value.length >= 2 && value.startsWith('"') && value.endsWith('"')) value = value.slice(1, -1).replace(/\\(n|"|\\)/g, (_, c) => (c === "n" ? "\n" : c));
    else if (value.length >= 2 && value.startsWith("'") && value.endsWith("'")) value = value.slice(1, -1);
    vars[match[1]] = value;
  }
  return { vars, skipped };
}

/** The environment variable a plain key becomes: `linear-vortex` is `LINEAR_VORTEX`. */
export const envNameOf = (name) => name.toUpperCase().replace(/-/g, "_");

/** The variables of some keys, later ones over earlier: a plain key is one variable by its name, an env key is its lines. */
function envOfSecrets(ctx, secrets) {
  const env = {};
  for (const secret of secrets) {
    let pairs;
    if (secret.type === "env") {
      const parsed = parseEnv(secret.value);
      if (parsed.skipped > 0) ctx.err(`vera: ${parsed.skipped} line(s) of ${secret.name} are not KEY=value and were left out.`);
      pairs = parsed.vars;
    } else pairs = { [envNameOf(secret.name)]: secret.value };
    for (const [key, value] of Object.entries(pairs)) {
      if (ENV_REFUSED.test(key)) throw new Error(`${secret.name} would set ${key}, which a key may not set.`);
      env[key] = value;
    }
  }
  return env;
}

/**
 * Passes SIGINT, SIGTERM, SIGHUP, SIGQUIT and SIGUSR2 on to a child, from the moment it is made (a signal that comes before the child exists is held, and the
 * child is never started). Made before anything is written to disk, so no signal can end this process with the file still there. With `killAfterMs` a child
 * that has not ended that long after a signal is killed (`env with`); without, it is left to end in its own time (`secret run`, a service with a long shutdown).
 */
function signalRelay({ killAfterMs = null } = {}) {
  let child = null;
  let pending = null;
  let killTimer = null;
  const forward = (signal) => {
    try {
      child?.kill(signal);
    } catch {
      /* already gone */
    }
    if (killAfterMs === null) return;
    killTimer ??= setTimeout(() => {
      try {
        child?.kill("SIGKILL");
      } catch {
        /* already gone */
      }
    }, killAfterMs);
    killTimer.unref?.();
  };
  const handlers = SIGNALS.map((signal) => {
    const handler = () => {
      pending ??= signal;
      if (child) forward(signal);
    };
    process.on(signal, handler);
    return [signal, handler];
  });
  return {
    /** The signal that came before there was a child, or null. */
    get pending() {
      return pending;
    },
    attach(next) {
      child = next;
      if (pending) forward(pending);
    },
    dispose() {
      for (const [signal, handler] of handlers) process.off(signal, handler);
      if (killTimer) clearTimeout(killTimer);
    },
  };
}

/**
 * Runs a command with this terminal and these variables and resolves with its exit code (a signal that ended it is 128 plus its number). A signal sent to
 * this process is passed on to the child, and `cleanup` runs once the child is gone, however it ended, before the code is returned.
 */
function runChild(ctx, argv, { env, cleanup = () => {}, relay = signalRelay() }) {
  return new Promise((resolveCode) => {
    let finished = false;
    const done = (code) => {
      if (finished) return;
      finished = true;
      relay.dispose();
      try {
        cleanup();
      } finally {
        resolveCode(code);
      }
    };
    if (relay.pending) return done(128 + (osConstants.signals[relay.pending] ?? 0));
    let child;
    try {
      child = ctx.spawn(argv[0], argv.slice(1), { stdio: "inherit", env });
    } catch (error) {
      ctx.err(`vera: could not run ${argv[0]}: ${error.message}`);
      return done(127);
    }
    relay.attach(child);
    child.on("error", (error) => {
      ctx.err(`vera: could not run ${argv[0]}: ${error.code === "ENOENT" ? "no such command" : error.message}`);
      done(127);
    });
    child.on("exit", (code, signal) => done(code ?? (signal ? 128 + (osConstants.signals[signal] ?? 0) : 1)));
  });
}

const expandHome = (ctx, path) => (path === "~" ? ctx.home : path.startsWith("~/") ? join(ctx.home, path.slice(2)) : path);

function requireFolder(path) {
  const stat = lstatOrNull(dirname(path));
  if (!stat || !(stat.isDirectory() || stat.isSymbolicLink())) throw new Error(`The folder ${dirname(path)} does not exist.`);
}

const withNewline = (value) => (value.endsWith("\n") ? value : `${value}\n`);

async function secretList(ctx, config) {
  const answer = await call(ctx, config.origin, "/secrets", { key: config.key });
  if (answer.status !== 200 || !Array.isArray(answer.json?.secrets)) throw secretFailure(answer, "list the keys", null);
  const rows = answer.json.secrets.filter((row) => typeof row?.name === "string");
  if (rows.length === 0) {
    ctx.out("No keys are granted to this machine.");
    return 0;
  }
  const width = Math.max(...rows.map((row) => row.name.length));
  for (const row of rows) ctx.out(`${row.name.padEnd(width)}  ${(typeof row.type === "string" ? row.type : "token").padEnd(SECRET_TYPE_WIDTH)}  ${typeof row.note === "string" ? row.note : ""}`.trimEnd());
  return 0;
}

async function secretSet(ctx, config, name, flags) {
  checkSecretName(name);
  const type = flags.type === undefined ? undefined : String(flags.type);
  if (type !== undefined && !SECRET_TYPES.includes(type)) {
    ctx.err(`vera: --type is ${SECRET_TYPES.slice(0, -1).join(", ")} or ${SECRET_TYPES.at(-1)}.`);
    return 2;
  }
  if (flags.path !== undefined && type !== "env") {
    ctx.err("vera: --path is for an env key: add --type env.");
    return 2;
  }
  if (ctx.stdinIsTTY()) {
    ctx.err("vera: the value is read from standard input, never from the command line or a prompt that echoes it. Pipe it in, for example `vera secret set <name> < file`.");
    return 2;
  }
  const value = (await ctx.readStdin()).replace(/\r?\n$/, "");
  if (value.trim() === "") {
    ctx.err("vera: nothing was read from standard input.");
    return 2;
  }
  if (Buffer.byteLength(value, "utf8") > SECRET_MAX_BYTES) {
    ctx.err(`vera: a value is at most ${SECRET_MAX_BYTES / 1024} KB.`);
    return 2;
  }
  const body = { value, ...(flags.note === undefined ? {} : { note: String(flags.note) }), ...(type === undefined ? {} : { type }), ...(flags.path === undefined ? {} : { path: String(flags.path) }) };
  const answer = await call(ctx, config.origin, `/secrets/${name}`, { method: "PUT", key: config.key, body });
  if ((answer.status !== 200 && answer.status !== 201) || typeof answer.json?.created !== "boolean") throw secretFailure(answer, `set ${name}`, null);
  ctx.out(answer.json.created ? `${name}: made and granted to this machine.` : `${name}: value replaced.`);
  return 0;
}

export async function secretCommand(ctx, [sub, ...words], flags = {}, after = []) {
  const usage = (line) => {
    if (line) ctx.err(`vera: ${line}`);
    for (const text of SECRET_USAGE) ctx.err(text);
    return 2;
  };
  if (!["list", "get", "run", "file", "set"].includes(sub)) {
    for (const text of SECRET_USAGE) (sub === undefined || sub === "help" ? ctx.out : ctx.err)(text);
    return sub === undefined || sub === "help" ? 0 : 2;
  }
  if (sub === "get" && words.length !== 1) return usage("get takes one key name.");
  if (sub === "run" && (words.length === 0 || after.length === 0)) return usage("run takes key names, then -- and a command.");
  if (sub === "file" && words.length !== 2) return usage("file takes a key name and a path.");
  if (sub === "set" && words.length !== 1) return usage("set takes one key name.");
  if (sub === "list" && words.length !== 0) return usage("list takes no arguments.");
  const config = connectedConfig(ctx);
  if (sub === "list") return await secretList(ctx, config);
  if (sub === "set") return await secretSet(ctx, config, words[0], flags);
  if (sub === "get") {
    if (ctx.stdoutIsTTY() && flags.show !== true) {
      ctx.err("vera: refusing to print a key to a terminal, where it would stay in the scrollback and in any transcript. Use it in a command, `$(vera secret get <name>)`, or pass --show.");
      return 2;
    }
    const secret = await readSecret(ctx, config, words[0]);
    try {
      ctx.stdout(withNewline(secret.value));
    } finally {
      await giveBack(ctx, config, [secret]);
    }
    return 0;
  }
  if (sub === "file") {
    const secret = await readSecret(ctx, config, words[0]);
    try {
      const path = resolve(expandHome(ctx, words[1]));
      requireFolder(path);
      if (lstatOrNull(path)?.isDirectory()) throw new Error(`${path} is a folder.`);
      writeFileAtomic(path, withNewline(secret.value), 0o600);
      ctx.out(`Wrote ${tilde(ctx, path)} (only you can read it).`);
    } finally {
      await giveBack(ctx, config, [secret]);
    }
    return 0;
  }
  // run: every key is read before the command starts, so a refusal stops it with nothing run.
  const secrets = [];
  try {
    for (const name of words) secrets.push(await readSecret(ctx, config, name));
    return await runChild(ctx, after, { env: { ...ctx.env, ...envOfSecrets(ctx, secrets) } });
  } finally {
    // The command has ended, or never started: every lease taken is given back.
    await giveBack(ctx, config, secrets);
  }
}

/** `vera env with <name> -- <command>`: the key's .env at its path for the time of the command, and gone when it ends, whatever ended it. */
export async function envCommand(ctx, [sub, name, ...extra], flags = {}, after = []) {
  if (sub !== "with" || name === undefined || extra.length > 0 || after.length === 0) {
    for (const text of SECRET_USAGE) ctx.err(text);
    return sub === undefined || sub === "help" ? 0 : 2;
  }
  const config = connectedConfig(ctx);
  const secret = await readSecret(ctx, config, name);
  try {
    return await envWithSecret(ctx, secret, flags, after);
  } finally {
    // The command has ended, or the file was never written: the lease is given back.
    await giveBack(ctx, config, [secret]);
  }
}

/** The part of `vera env with` that has the key in hand: writes its .env, runs the command, removes the file. */
async function envWithSecret(ctx, secret, flags, after) {
  const { name } = secret;
  if (secret.type !== "env") throw new Error(`"${name}" is not an env key (it is a ${secret.type}), so it has no .env to write.`);
  if (secret.path === null) throw new Error(`"${name}" has no path set in Vera, so there is nowhere to write its .env.`);
  if (!isAbsolute(secret.path) && !secret.path.startsWith("~/")) throw new Error(`The path of "${name}" is not absolute.`);
  const wanted = resolve(expandHome(ctx, secret.path));
  if (!ENV_FILE_NAME.test(basename(wanted))) throw new Error(`The path of "${name}" (${tilde(ctx, wanted)}) is not an env file (.env, .env.*, *.env or .dev.vars); it is not written. \`vera secret file\` writes any path you name.`);
  requireFolder(wanted);
  // The folder is followed to where it really is before it is judged, so a link inside the home folder cannot lead the write out of it.
  const folder = realpathSync(dirname(wanted));
  const inside = relative(realpathSync(ctx.home), folder);
  if (inside.startsWith("..") || isAbsolute(inside)) throw new Error(`The path of "${name}" is outside your home folder (${tilde(ctx, wanted)}); it is not written.`);
  const target = join(folder, basename(wanted));
  const text = withNewline(secret.value);
  const existing = lstatOrNull(target);
  if (existing) {
    if (existing.isSymbolicLink() || !existing.isFile()) throw new Error(`${tilde(ctx, target)} exists and is not a plain file; it is not replaced.`);
    // What an earlier run killed without a chance to clean up left is the same text, and is taken over; anything else is the person's.
    if (readText(target) !== text && flags.force !== true) throw new Error(`${tilde(ctx, target)} already exists and is not what Vera holds. Move it away, or pass --force to replace it (it is removed when the command ends).`);
  }
  let written = false;
  const remove = () => {
    if (!written) return;
    written = false;
    rmSync(target, { force: true });
  };
  // The signals are watched before the file exists, and the last resort for an exit nothing else catches (an uncaught error, process.exit) removes it on the way out.
  const relay = signalRelay({ killAfterMs: KILL_AFTER_MS });
  process.on("exit", remove);
  try {
    writeFileAtomic(target, text, 0o600);
    written = true;
    return await runChild(ctx, after, { env: { ...ctx.env }, cleanup: remove, relay });
  } finally {
    remove();
    relay.dispose();
    process.off("exit", remove);
  }
}

// ===== the command line ============================================================================================================

/** Every value a repeated flag was given, in order. */
const allOf = (argv, flag) =>
  argv.flatMap((arg, at) => (arg === flag && argv[at + 1] !== undefined ? [argv[at + 1]] : arg.startsWith(`${flag}=`) ? [arg.slice(flag.length + 1)] : []));

function parseArgs(argv) {
  const flags = {};
  const rest = [];
  /** What follows a bare `--`: a command the key commands run, whose own flags are not ours. */
  let after = [];
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--") {
      after = argv.slice(i + 1);
      break;
    }
    if (arg.startsWith("--")) {
      const at = arg.indexOf("=");
      const [name, inline] = at === -1 ? [arg.slice(2), undefined] : [arg.slice(2, at), arg.slice(at + 1)];
      const takes = ["origin", "ticket", "name", "page", "timeout-min", "end", "note", "type", "path", "option", "step", "context", "expires-min", "wait", "class", "link", "title", "slug", "project", "capacity"].includes(name);
      flags[name] = takes ? (inline ?? argv[(i += 1)]) : true;
    } else rest.push(arg);
  }
  return { flags, rest, after };
}

const HELP = `vera ${CLIENT_VERSION}

  vera connect --origin <url> --ticket <ticket> [--name <name>] [--force]   connect this machine
  vera sync [--quiet] [--force]                                   fetch skills, rules and connectors now
  vera install [--force]                                          set up the coding agents found here again (--force replaces an omp setting you already have)
  vera status                                                     what is set up and when it last synced
  vera disconnect [--local]                                       remove everything this client set up
  vera browser list                                               the browsers Vera keeps for the person
  vera browser url <profile>                                      the address a coding agent uses to drive that browser
  vera browser door                                               the local door those addresses open on (installed as a service)
  vera browser handoff <profile> "<reason>" [--step "<what to do>"]... [--page <url>] [--timeout-min N]
                                                                  ask the owner to take that browser (a login, a code, a CAPTCHA) and wait for them:
                                                                  exit 0 when it ends, 2 when it is refused, 3 when it expires with no answer
  vera browser handoff --end <profile>                            close the handoff this machine opened
  vera ask "<question>" [--option "<answer>"]... [--context "<text>"] [--expires-min N]
                                                                  ask the owner a question on their phone and wait: prints the answer,
                                                                  exit 2 when it is refused, 3 when nobody answers in time
  vera ask --wait <id>                                            wait again for a question already sent
  vera notify "<title>" [--class progress|done|problem] [--link <page>]
                                                                  a notification on the owner's phone
  vera artifact publish <page.html> --title "<title>" [--slug <id>] [--project <name>]
                                                                  publish a page the owner opens in Vera; prints its address
  vera artifact list | get <id> [--html]                          the owner's artifacts
  vera project import <folder> [--project <name>] [--dry-run] [--archive]
                                                                  send a folder into a project (AGENTS.md as a new project's
                                                                  instructions, STATUS.md as its status page); secrets and data
                                                                  files stay here; --archive moves the folder aside after a yes
  vera folders add <client> <path>                                connect a folder of this machine to a client: that client's connectors are written there
                                                                  and in the git checkouts below it (never into your user files)
  vera folders remove <client> <path>                             undo that
  vera folders list                                               the folders mapped on this machine
  vera code enable [--capacity <n>] [--without-browser] [--without-nested]
                                                                  run a code runner on this machine (switch it on in Vera first); it works
                                                                  as many cards at once as Settings, Code says, or at most <n>
  vera code disable                                               remove it
  vera code status                                                what is set up here
  vera secret list                                                the keys Vera grants this machine (names only)
  vera secret get <name> [--show]                                 a key's value on standard output; refused on a terminal unless --show
  vera secret run <name>... -- <command>                          run a command with the keys in its environment (LINEAR_VORTEX for linear-vortex;
                                                                  an env key adds its KEY=value lines); nothing is written to disk
  vera secret file <name> <path>                                  write a key to a file only you can read, for a tool that reads a file
  vera secret set <name> [--note <text>] [--type <type>] [--path <file>]
                                                                  make or replace a key; the value is read from standard input, never from an argument
  vera env with <name> -- <command> [--force]                     write an env key to its path, run the command, remove the file when it ends
                                                                  (also on a signal; it refuses a file that is not Vera's unless --force)
`;

export async function main(argv, ctx = makeContext()) {
  const { flags, rest, after } = parseArgs(argv);
  const [command] = rest;
  try {
    if (command === "connect") await connect(ctx, { origin: flags.origin, ticket: flags.ticket, name: flags.name, force: flags.force === true });
    else if (command === "sync") {
      const result = await sync(ctx, { quiet: flags.quiet === true, force: flags.force === true });
      if (result.disconnected) return 3;
    } else if (command === "install") await locked(ctx, () => installAll(ctx, detectAgents(ctx), { force: flags.force === true }));
    else if (command === "status") status(ctx);
    else if (command === "ask") return await askCommand(ctx, rest.slice(1), { options: allOf(argv, "--option"), context: flags.context, expiresMin: flags["expires-min"], wait: flags.wait });
    else if (command === "notify") return await notifyCommand(ctx, rest.slice(1), { kind: flags.class, link: flags.link });
    else if (command === "artifact") return await artifactCommand(ctx, rest.slice(1), { title: flags.title, slug: flags.slug, project: flags.project, html: flags.html === true });
    else if (command === "browser") return await browserCommand(ctx, rest.slice(1), flags, allOf(argv, "--step"));
    else if (command === "project") return await projectCommand(ctx, rest.slice(1), { project: flags.project, dryRun: flags["dry-run"] === true, archive: flags.archive === true });
    else if (command === "folders") return await foldersCommand(ctx, rest.slice(1));
    else if (command === "code") return await codeCommand(ctx, rest.slice(1), flags);
    else if (command === "secret") return await secretCommand(ctx, rest.slice(1), flags, after);
    else if (command === "env") return await envCommand(ctx, rest.slice(1), flags, after);
    else if (command === "disconnect") await disconnect(ctx, { local: flags.local === true });
    else if (command === "auth-header") {
      const config = loadConfig(ctx);
      if (!config) return 1;
      process.stdout.write(`Bearer ${config.key}`);
    } else {
      ctx.out(HELP);
      return command === undefined || command === "help" || flags.help ? 0 : 2;
    }
    return 0;
  } catch (error) {
    process.stderr.write(`vera: ${error.message}\n`);
    return 1;
  }
}

// ===== the hooks' sources (generated by embed-hooks.mjs from hooks/; do not edit here) =====
const HOOK_SOURCES = {
  "gmail-format-guard.ts": [
    "// Installed by the vera client (`vera disconnect` removes it). Pre-execution guard for Gmail drafts and",
    "// sends made through an MCP server.",
    "//",
    "// Why it exists: a draft created with body_format \"plain\" is a text/plain-only message, so Gmail opens it",
    "// in plain-text mode and hard-wraps every line at about 70 columns when it is sent. Outlook and phone",
    "// clients then show sentences broken mid-line. A draft created with body_format \"html\" comes out",
    "// multipart/alternative with the Gmail signature as HTML.",
    "//",
    "// It also refuses a body that types the closing (a sign-off line and then a name), since the account's",
    "// Gmail signature adds the closing again. include_signature false does not change that: Gmail's compose",
    "// window puts the signature back when the draft is opened, so the closing still comes out twice. A server",
    "// whose signature carries no name (a shared mailbox signed with a logo) is named in",
    "// ~/.config/vera/hooks.json, {\"gmail\": {\"typedClosingServers\": [\"<server>\"]}}, and may type its closing.",
    "//",
    "// Fails open on anything unexpected: a guard that throws would block the call it inspects.",
    "",
    "import { readFileSync } from \"node:fs\";",
    "import { homedir } from \"node:os\";",
    "import { join } from \"node:path\";",
    "",
    "type ToolCallEvent = { toolName?: unknown; input?: unknown };",
    "type ToolCallResult = { block: true; reason: string } | undefined;",
    "type HookApi = {",
    "\ton(event: \"tool_call\", handler: (event: ToolCallEvent) => Promise<ToolCallResult>): void;",
    "};",
    "",
    "const GMAIL_TOOL = /(draft|send)_gmail_message$/;",
    "/** Whether a Gmail tool name belongs to a listed server, in either naming: `mcp__<server>__<tool>`, or omp's `mcp__<server with _ for ->_<tool>`. */",
    "function listedServer(name: string, servers: Set<string>): boolean {",
    "\tfor (const server of servers) {",
    "\t\tif (name.startsWith(`mcp__${server}__`) || name.startsWith(`mcp__${server.replace(/-/g, \"_\")}_`)) return true;",
    "\t}",
    "\treturn false;",
    "}",
    "const DEVICE_PATH = /^xd:\\/\\/(mcp__[\\w-]+)$/;",
    "const BREAKS = /<br\\s*\\/?>|<\\/(?:p|div|li|h[1-6])>/gi;",
    "const TAGS = /<[^>]*>/g;",
    "const SIGNOFF_LINE = /^(a presto|grazie|cordiali saluti|un saluto|saluti|best regards|kind regards|regards|thanks|best|cheers)$/i;",
    "",
    "const FORMAT_REASON =",
    "\t'Gmail body must be HTML: pass body_format \"html\" with paragraphs in <p> and lists in <ol>/<ul>. ' +",
    "\t\"A plain-text draft is hard-wrapped at about 70 columns when sent from Gmail, so the recipient sees broken lines.\";",
    "const SIGNOFF_REASON =",
    "\t\"Do not type the closing: the account's Gmail signature adds it, and Gmail puts the signature back when a draft is opened \" +",
    "\t\"even with include_signature false. End the body on its last content sentence.\";",
    "",
    "/** The servers whose signature carries no name, from the machine's hooks.json; none when it is absent or unreadable. */",
    "function typedClosingServers(): Set<string> {",
    "\ttry {",
    "\t\tconst config = join(homedir(), \".config\", \"vera\", \"hooks.json\");",
    "\t\tconst servers = asRecord(asRecord(JSON.parse(readFileSync(config, \"utf8\")))?.gmail)?.typedClosingServers;",
    "\t\treturn new Set(Array.isArray(servers) ? servers.map(String) : []);",
    "\t} catch {",
    "\t\treturn new Set();",
    "\t}",
    "}",
    "",
    "function asRecord(value: unknown): Record<string, unknown> | undefined {",
    "\treturn typeof value === \"object\" && value !== null ? (value as Record<string, unknown>) : undefined;",
    "}",
    "",
    "function decode(text: string): string {",
    "\treturn text",
    "\t\t.replace(/&nbsp;/gi, \" \")",
    "\t\t.replace(/&amp;/gi, \"&\")",
    "\t\t.replace(/&lt;/gi, \"<\")",
    "\t\t.replace(/&gt;/gi, \">\")",
    "\t\t.replace(/&#39;|&apos;/gi, \"'\")",
    "\t\t.replace(/&quot;/gi, '\"')",
    "\t\t.replace(/\\u00a0/g, \" \");",
    "}",
    "",
    "/** True when the body ends on a sign-off line followed by a short name line. */",
    "function typesTheClosing(body: string): boolean {",
    "\tconst lines = body",
    "\t\t.replace(BREAKS, \"\\n\")",
    "\t\t.replace(TAGS, \"\")",
    "\t\t.split(\"\\n\")",
    "\t\t.map((line) => decode(line).trim())",
    "\t\t.filter(Boolean);",
    "\tif (lines.length < 2) return false;",
    "\tconst closing = lines[lines.length - 2].replace(/^[ ,.!]+|[ ,.!]+$/g, \"\");",
    "\tconst name = lines[lines.length - 1];",
    "\tconst words = name.split(/\\s+/).length;",
    "\treturn SIGNOFF_LINE.test(closing) && name.length <= 40 && words >= 1 && words <= 3;",
    "}",
    "",
    "/** The tool name and arguments of a Gmail call, whether made directly or written to its xd:// device. */",
    "function gmailCall(event: ToolCallEvent): { name: string; args: Record<string, unknown> } | undefined {",
    "\tconst tool = typeof event.toolName === \"string\" ? event.toolName : \"\";",
    "\tconst input = asRecord(event.input);",
    "\tif (!input) return undefined;",
    "\tif (GMAIL_TOOL.test(tool)) return { name: tool, args: input };",
    "\tif (tool !== \"write\") return undefined;",
    "\tconst device = typeof input.path === \"string\" ? DEVICE_PATH.exec(input.path) : null;",
    "\tif (!device || !GMAIL_TOOL.test(device[1]) || typeof input.content !== \"string\") return undefined;",
    "\tconst args = asRecord(JSON.parse(input.content));",
    "\treturn args ? { name: device[1], args } : undefined;",
    "}",
    "",
    "export default function gmailFormatGuard(pi: HookApi): void {",
    "\tpi.on(\"tool_call\", async (event) => {",
    "\t\ttry {",
    "\t\t\tconst call = gmailCall(event);",
    "\t\t\tif (!call) return undefined;",
    "\t\t\tif (call.args.body_format !== \"html\") return { block: true, reason: FORMAT_REASON };",
    "\t\t\tconst body = typeof call.args.body === \"string\" ? call.args.body : \"\";",
    "\t\t\tif (!listedServer(call.name, typedClosingServers()) && typesTheClosing(body)) {",
    "\t\t\t\treturn { block: true, reason: SIGNOFF_REASON };",
    "\t\t\t}",
    "\t\t\treturn undefined;",
    "\t\t} catch {",
    "\t\t\treturn undefined; // fail open",
    "\t\t}",
    "\t});",
    "}",
    "",
  ].join("\n"),
  "reflect-gate.ts": [
    "// Installed by the vera client (`vera disconnect` removes it). The omp half of the reflect gate: notice",
    "// when a run hit friction, and once per process remind the agent to put the lesson in the person's Vera",
    "// skills before it finishes.",
    "//",
    "// Why friction and not every run: a nudge on a clean run buys a library full of obvious lessons that then",
    "// have to be deduplicated by hand. Friction is the evidence that a skill was missing or wrong.",
    "//",
    "// Why the `context` event and not `agent_end`: `agent_end` fires after streaming ends and documents no",
    "// return value, so nothing injected there is seen. A `context` handler rewrites the message list for a",
    "// single LLM call, which is exactly a transient nudge: the model reads it before it decides to stop, and",
    "// nothing is written into the session file.",
    "//",
    "// Never blocks, never throws: a reminder is not worth failing a call over.",
    "",
    "type TextChunk = { type: \"text\"; text: string };",
    "type Message = { role: string; content?: unknown; customType?: string };",
    "",
    "type ToolResultEvent = { toolName?: unknown; isError?: unknown; input?: unknown; content?: unknown };",
    "type ContextEvent = { messages?: unknown };",
    "",
    "type HookApi = {",
    "\ton(event: \"tool_result\", handler: (event: ToolResultEvent) => Promise<undefined>): void;",
    "\ton(event: \"context\", handler: (event: ContextEvent) => Promise<{ messages: unknown[] } | undefined>): void;",
    "};",
    "",
    "/** Two of the same failure, or three of the same call, is friction. One of either is a bad afternoon. */",
    "const TOOL_ERROR_THRESHOLD = 2;",
    "const REPEAT_THRESHOLD = 3;",
    "/** A real correction is short. Long prose that happens to contain the words is quoted material. */",
    "const CORRECTION_MAX_CHARS = 400;",
    "",
    "/** A command that exits non-zero is NOT a tool error: `isError` covers tool-level failures (bad arguments,",
    " * a crashed tool), and a failing command is a successful call reporting a failure, so the text is read too. */",
    "const FAILED_COMMAND = /(^|\\n)Command exited with code [1-9]/;",
    "",
    "/** A correction from the human is friction on its own: something in the library let it happen. */",
    "const CORRECTION =",
    "\t/\\b(no,|no\\.|sbagliat|non è|non e'|non funziona|riprova|actually|that's wrong|thats wrong|non va|rifai|ti avevo detto|as i said|come ti ho detto)/i;",
    "/** An explicit request always fires, thresholds or not. */",
    "const EXPLICIT =",
    "\t/\\b(impara|learn this|scrivilo nella skill|write this down as a skill|ricorda|ricordati|ricordatelo|ricordalo|d['’]ora in poi|da ora in poi|remember this|remember that)\\b/i;",
    "",
    "const NUDGE = [",
    "\t\"[reflect-gate] This run hit friction:\",",
    "\t\"%s.\",",
    "\t\"Before you finish, decide where the lesson belongs and put it there in this turn:\",",
    "\t\"this repository's AGENTS.md if it is about this repository;\",",
    "\t\"a skill in the person's Vera library through the `skills` MCP tools (edit_skill on the skill that should have covered this, write_skill only when none does) if it holds anywhere;\",",
    "\t\"propose_rule_change with the exact before and after text if it is a rule for the always-on text.\",",
    "\t\"If it is a preference, a standing instruction or a fact about the person, a client or someone else, save it to long-term memory when you have a memory tool, instead of or as well as a skill.\",",
    "\t\"If nothing generalises beyond this one run, say so in one line and stop.\",",
    "\t\"Do not repeat this nudge back to the user.\",",
    "].join(\" \");",
    "",
    "function textOf(content: unknown): string {",
    "\tif (typeof content === \"string\") return content;",
    "\tif (!Array.isArray(content)) return \"\";",
    "\tlet out = \"\";",
    "\tfor (const chunk of content) {",
    "\t\tif (chunk && typeof chunk === \"object\" && (chunk as TextChunk).type === \"text\") {",
    "\t\t\tout += String((chunk as TextChunk).text ?? \"\");",
    "\t\t}",
    "\t}",
    "\treturn out;",
    "}",
    "",
    "export default function reflectGate(omp: HookApi): void {",
    "\t// Kill switch for automated passes: they are not work sessions and must not be asked to reflect on themselves.",
    "\tif (process.env.VERA_REFLECT_OFF) return;",
    "\tlet fired = false;",
    "\tlet toolErrors = 0;",
    "\tlet explicit = false;",
    "\tlet corrections = 0;",
    "\tconst calls = new Map<string, number>();",
    "\tlet repeats = 0;",
    "\tconst seenUserText = new Set<string>();",
    "",
    "\tomp.on(\"tool_result\", async (event) => {",
    "\t\ttry {",
    "\t\t\tconst tool = typeof event.toolName === \"string\" ? event.toolName : \"\";",
    "\t\t\tif (event.isError === true || FAILED_COMMAND.test(textOf(event.content))) toolErrors += 1;",
    "\t\t\t// The same tool with the same arguments three times is a search or retry loop.",
    "\t\t\tconst key = `${tool}:${JSON.stringify(event.input ?? {})}`;",
    "\t\t\tconst n = (calls.get(key) ?? 0) + 1;",
    "\t\t\tcalls.set(key, n);",
    "\t\t\tif (n === REPEAT_THRESHOLD) repeats += 1;",
    "\t\t} catch {",
    "\t\t\t/* fail open */",
    "\t\t}",
    "\t\treturn undefined;",
    "\t});",
    "",
    "\tomp.on(\"context\", async (event) => {",
    "\t\ttry {",
    "\t\t\tconst messages = Array.isArray(event.messages) ? (event.messages as Message[]) : [];",
    "\t\t\tif (!messages.length) return undefined;",
    "",
    "\t\t\t// Read only the user turns, and only ones not already scored, so a growing context does not",
    "\t\t\t// re-count the same correction on every call. A correction is a SHORT turn and never the FIRST",
    "\t\t\t// one (the first user turn is the task). An explicit request is exempt: it is legitimate on the",
    "\t\t\t// first turn.",
    "\t\t\tfor (const message of messages) {",
    "\t\t\t\tif (message?.role !== \"user\") continue;",
    "\t\t\t\tconst text = textOf(message.content);",
    "\t\t\t\tif (!text || seenUserText.has(text)) continue;",
    "\t\t\t\tconst isFirstUserTurn = seenUserText.size === 0;",
    "\t\t\t\tseenUserText.add(text);",
    "\t\t\t\tif (EXPLICIT.test(text)) explicit = true;",
    "\t\t\t\telse if (!isFirstUserTurn && text.length <= CORRECTION_MAX_CHARS && CORRECTION.test(text)) corrections += 1;",
    "\t\t\t}",
    "",
    "\t\t\tif (fired) return undefined;",
    "\t\t\tconst signals: string[] = [];",
    "\t\t\tif (explicit) signals.push(\"you were asked to write this down\");",
    "\t\t\tif (toolErrors >= TOOL_ERROR_THRESHOLD) signals.push(`${toolErrors} tool errors`);",
    "\t\t\tif (corrections > 0) signals.push(`${corrections} correction(s) from the human`);",
    "\t\t\tif (repeats > 0) signals.push(`${repeats} repeated identical tool call(s)`);",
    "\t\t\tif (!signals.length) return undefined;",
    "",
    "\t\t\tfired = true;",
    "\t\t\tconst nudge: Message & { content: TextChunk[] } = {",
    "\t\t\t\trole: \"user\",",
    "\t\t\t\tcontent: [{ type: \"text\", text: NUDGE.replace(\"%s\", signals.join(\", \")) }],",
    "\t\t\t};",
    "\t\t\treturn { messages: [...messages, nudge] };",
    "\t\t} catch {",
    "\t\t\treturn undefined; // fail open",
    "\t\t}",
    "\t});",
    "}",
    "",
  ].join("\n"),
  "ui-render-reminder.ts": [
    "// Installed by the vera client (`vera disconnect` removes it). The UI render reminder: appends it to the tool result the model reads.",
    "// Fires once per process, on the first write/edit of a UI file. Never blocks, never throws:",
    "// a reminder is not worth failing a tool call over.",
    "",
    "type TextChunk = { type: \"text\"; text: string };",
    "",
    "/** The subset of omp's `tool_result` event this hook reads. */",
    "type ToolResultEvent = {",
    "\ttoolName?: unknown;",
    "\tisError?: unknown;",
    "\tinput?: unknown;",
    "\tcontent?: unknown;",
    "};",
    "",
    "type HookResult = { content: unknown[] } | undefined;",
    "",
    "/** The subset of omp's HookAPI this hook uses. */",
    "type HookApi = {",
    "\ton(event: \"tool_result\", handler: (event: ToolResultEvent) => Promise<HookResult>): void;",
    "};",
    "",
    "const UI_FILE = /\\.(svelte|tsx|jsx|vue|astro|css|scss|pcss)$/i;",
    "",
    "// Leading blank line on purpose: the chunk is concatenated onto the tool result with no separator.",
    "const REMINDER = [",
    "\t\"\\n\\nUI file touched (%s). A UI change ends with a render you have looked at, not with a description:\",",
    "\t\"render the page at phone, tablet and desktop widths in every theme the app has, check it for accessibility,\",",
    "\t\"and attach the screenshots before any claim that this works.\",",
    "].join(\" \");",
    "",
    "function readString(source: unknown, key: string): string | undefined {",
    "\tif (typeof source !== \"object\" || source === null || !(key in source)) return undefined;",
    "\tconst value = (source as Record<string, unknown>)[key];",
    "\treturn typeof value === \"string\" && value.length > 0 ? value : undefined;",
    "}",
    "",
    "/** `write` carries the path directly; `edit` carries it inside the patch's [path#TAG] headers. */",
    "function pathsFrom(input: unknown): string[] {",
    "\tconst direct = readString(input, \"path\") ?? readString(input, \"file_path\");",
    "\tif (direct) return [direct];",
    "\tconst patch = readString(input, \"input\");",
    "\tif (!patch) return [];",
    "\tconst found: string[] = [];",
    "\tfor (const match of patch.matchAll(/^\\[([^\\]\\n#]+)#[0-9A-Fa-f]{4}\\]/gm)) found.push(match[1]);",
    "\treturn found;",
    "}",
    "",
    "export default function (pi: HookApi): void {",
    "\tlet fired = false;",
    "\tpi.on(\"tool_result\", async (event) => {",
    "\t\ttry {",
    "\t\t\tif (fired || event.isError === true) return undefined;",
    "\t\t\tconst tool = typeof event.toolName === \"string\" ? event.toolName.toLowerCase() : \"\";",
    "\t\t\tif (tool !== \"write\" && tool !== \"edit\") return undefined;",
    "\t\t\tconst hit = pathsFrom(event.input).find((candidate) => UI_FILE.test(candidate));",
    "\t\t\tif (!hit) return undefined;",
    "\t\t\tfired = true;",
    "\t\t\tconst chunk: TextChunk = { type: \"text\", text: REMINDER.replace(\"%s\", hit) };",
    "\t\t\tconst existing = Array.isArray(event.content) ? event.content : [];",
    "\t\t\treturn { content: [...existing, chunk] };",
    "\t\t} catch {",
    "\t\t\treturn undefined; // fail open",
    "\t\t}",
    "\t});",
    "}",
    "",
  ].join("\n"),
};
// ===== end of the hooks' sources =====

if (process.argv[1] && fileURLToPath(import.meta.url) === realpathSync(process.argv[1])) {
  process.exitCode = await main(process.argv.slice(2));
}
