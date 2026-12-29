// The artifacts store: one directory per artifact under one root, the layout the head's
// Artifacts page (fork `api/server/services/publishedArtifacts.js`) and the push for a new one
// (`src/services/escalation/artifacts-watch.mjs`) already read:
//
//   <root>/<slug>/index.html        the page, stored as written
//   <root>/<slug>/artifact.json     { slug, title, project, question, by, createdAt, seenAt?, userId? }
//   <root>/<slug>/thumb.png         optional, 640x400
//   <root>/<slug>/<other files>     whatever index.html references by relative path
//
// This module is the only writer. Mutations of the store (the existence check and rename that end a
// publish, `close`, `seen`, `sweep`) run one at a time (a promise chain), so a replace never races a
// close or a seen. The slow part of a publish, staging the files and rendering the thumbnail, runs
// OUTSIDE that chain in a `.tmp-*` directory of its own beside the artifacts, so a 60 s render holds up
// nothing; the staged directory is renamed into place in one step, so the watcher and the head never
// see a half-written artifact. Everything a caller sends is data: ids are validated, file paths are checked segment by
// segment, and nothing here executes or fetches what an artifact holds. The html is never rendered
// here; the head serves it inside a sandboxed frame.
//
// Whose it is: an artifact carries the `userId` it was published for (the signed identity
// of the caller, `access.stamp`), and a manifest with none is nobody's: nothing is published without one, and the ones an
// earlier release wrote are given to the owner as the service starts (`../../erasure/unowned.mjs`). It is private by default. The person it belongs to may share it (// `share`) with chosen people of the installation or with everyone in it: they find it in their list and open it read only.
// `roleOf` is the one rule every call goes by: owner (writes, answers, shares, closes), reader (reads, records their own
// opening), or nobody, for whom the artifact is "not found" in every call. A publish over another person's id, or over one
// that is only shared with the caller, is refused as taken. Every method that serves a caller takes it last; the in-process
// sweep names none and sees everything. `artifact.json` also holds, written only here: `share?`, `seenBy?`, `publicToken?` (the view-only link anyone holding it may open, the owner's to turn on and off), `publicExpiresAt?` (when that link stops opening, the artifact kept; absent is a link with no end of its own).
import { mkdtempSync } from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";
import { randomBytes } from "node:crypto";
import { SEEN_BY_MAX, SHARE_MAX_USERS, USER_ID, readShare, sharedWith, sharedWithTeam } from "../../tenant/artifact-share.mjs";
import { ownedBy } from "../../tenant/scope.mjs";

/** A public link's secret: 24 random bytes, base64url (32 characters, 192 bits). What the head compares a request's against, so a stored value of any other shape is never a link. */
export const PUBLIC_TOKEN = /^[A-Za-z0-9_-]{32}$/;
export const SLUG = /^[a-z0-9][a-z0-9-]{1,62}$/;
/** A dispatch run's identifier (`lor-731`, `task-4f2a1c`): what an artifact a run published is filed under, so the run's card can show it. */
export const STAGING_PREFIX = ".tmp-";
export const MANIFEST_MAX_BYTES = 16 * 1024;
export const LIMITS = Object.freeze({ title: 120, project: 64, question: 300, by: 64, files: 1000, pathChars: 1024, segmentChars: 255, segments: 16, questions: 6, questionId: 32, options: 6, option: 80, answer: 600 });
const STAGING_MAX_AGE_MS = 24 * 3600 * 1000;
/** A question's id inside one artifact (`q1`, `budget`): what an answer is filed under. */
export const QUESTION_ID = /^[a-z0-9][a-z0-9_-]{0,31}$/;
export const QUESTION_KINDS = Object.freeze(["choice", "open"]);
/** The shape of a conversation id the head's routes accept (`api/server/routes/tenant.js`), the one an artifact's answers are posted back into. */
export const CONVERSATION_ID = /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,126}$/;
const PNG_MAGIC = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const THUMB_MAX_BYTES = 2 * 1024 * 1024;
const EXTERNAL_URL = /(?:src|href)\s*=\s*["']?\s*(?:https?:)?\/\/|url\(\s*["']?\s*(?:https?:)?\/\/|@import\s+["']?(?:https?:)?\/\//i;
// eslint-disable-next-line no-control-regex
const CONTROL = /[\u0000-\u001f\u007f]/;
// eslint-disable-next-line no-control-regex
const CONTROL_G = /[\u0000-\u001f\u007f]/g;
const RESERVED = new Set(["index.html", "artifact.json"]);

/** An error a caller caused or can act on: `status` is the HTTP status the API answers with. */
export class ArtifactError extends Error {
  constructor(status, code, message) {
    super(message);
    this.status = status;
    this.code = code;
  }
}
const fail = (status, code, message) => new ArtifactError(status, code, message);

export function checkSlug(slug) {
  if (typeof slug !== "string" || !SLUG.test(slug)) throw fail(400, "invalid_id", `invalid id: it must match ${SLUG.source}`);
  return slug;
}

/** What the head's relay says of a publish from a connected machine: its name, and whether it may push about it. */
function cleanMachine(value) {
  if (value === undefined) return null;
  if (value === null || typeof value !== "object" || typeof value.push !== "boolean") throw fail(400, "invalid_field", "machine must be { name, push }");
  return { name: cleanText("machine.name", value.name, 60), push: value.push };
}

function cleanText(name, value, limit) {
  if (typeof value !== "string") throw fail(400, "invalid_field", `${name} is required and must be a string`);
  const v = value.replace(CONTROL_G, " ").trim();
  if (!v) throw fail(400, "invalid_field", `${name} is required and must not be empty`);
  if (v.length > limit) throw fail(400, "invalid_field", `${name} is ${v.length} characters, the limit is ${limit}`);
  return v;
}

/**
 * The `questions` of a publish, validated: at most `LIMITS.questions`, each `{ id?, text, kind?, options? }`. A `choice` carries 2 to
 * `LIMITS.options` distinct options, an `open` none; `kind` defaults to `choice` when options are given and to `open` otherwise, and
 * `id` to `q<position>`. An answer is never accepted here: it comes from the page, through `answer`.
 */
export function cleanQuestions(value) {
  if (value === undefined || value === null) return [];
  if (!Array.isArray(value)) throw fail(400, "invalid_field", "questions must be an array");
  if (value.length > LIMITS.questions) throw fail(400, "invalid_field", `${value.length} questions, the limit is ${LIMITS.questions}`);
  const ids = new Set();
  return value.map((q, i) => {
    const at = `questions[${i}]`;
    if (!q || typeof q !== "object" || Array.isArray(q)) throw fail(400, "invalid_question", `${at} must be an object`);
    const extra = Object.keys(q).filter((k) => !["id", "text", "kind", "options", "optional"].includes(k));
    if (extra.length) throw fail(400, "invalid_question", `${at} has unknown field(s): ${extra.map((k) => k.slice(0, 32)).join(", ")}`);
    const id = q.id === undefined ? `q${i + 1}` : q.id;
    if (typeof id !== "string" || !QUESTION_ID.test(id)) throw fail(400, "invalid_question", `${at}.id must match ${QUESTION_ID.source}`);
    if (ids.has(id)) throw fail(400, "invalid_question", `${at}.id is used twice: ${id}`);
    ids.add(id);
    const text = cleanText(`${at}.text`, q.text, LIMITS.question);
    if (q.optional !== undefined && typeof q.optional !== "boolean") throw fail(400, "invalid_question", `${at}.optional must be true or false`);
    const optional = q.optional === true ? { optional: true } : {};
    const kind = q.kind ?? (q.options === undefined ? "open" : "choice");
    if (!QUESTION_KINDS.includes(kind)) throw fail(400, "invalid_question", `${at}.kind must be one of ${QUESTION_KINDS.join(", ")}`);
    if (kind === "open") {
      if (q.options !== undefined) throw fail(400, "invalid_question", `${at} is open and cannot have options`);
      return { id, text, kind, ...optional };
    }
    if (!Array.isArray(q.options) || q.options.length < 2 || q.options.length > LIMITS.options) throw fail(400, "invalid_question", `${at}.options must be 2 to ${LIMITS.options} strings`);
    const options = q.options.map((o, j) => cleanText(`${at}.options[${j}]`, o, LIMITS.option));
    if (new Set(options).size !== options.length) throw fail(400, "invalid_question", `${at}.options has a duplicate`);
    return { id, text, kind, options, ...optional };
  });
}

/** A conversation id to post answers back into, or undefined when none is named. */
function cleanConversationId(value) {
  if (value === undefined || value === null || value === "") return undefined;
  if (typeof value !== "string" || !CONVERSATION_ID.test(value)) throw fail(400, "invalid_field", `conversationId must match ${CONVERSATION_ID.source}`);
  return value;
}

/** An open answer as stored: line breaks kept, every other control character dropped, trimmed. */
// eslint-disable-next-line no-control-regex
const OPEN_CONTROL = /[\u0000-\u0009\u000b-\u001f\u007f]/g;

/**
 * `answers` (`{ <question id>: <value> }`) checked against `questions`, and the stored answer for each: a choice must be one of its
 * options exactly, an open answer a non-empty text of at most `LIMITS.answer` characters.
 */
function checkAnswers(questions, answers, at) {
  const out = new Map();
  for (const [id, value] of Object.entries(answers)) {
    const q = questions.find((candidate) => candidate.id === id);
    if (!q) throw fail(400, "unknown_question", `no such question: ${id.slice(0, 40)}`);
    if (typeof value !== "string") throw fail(400, "invalid_answer", `the answer to ${id} must be a string`);
    if (q.kind === "choice") {
      if (!q.options.includes(value)) throw fail(400, "invalid_answer", `the answer to ${id} must be one of its options`);
      out.set(id, value);
      continue;
    }
    const text = value.replace(/\r\n?/g, "\n").replace(OPEN_CONTROL, "").trim();
    if (!text) throw fail(400, "invalid_answer", `the answer to ${id} must not be empty`);
    if (text.length > LIMITS.answer) throw fail(400, "invalid_answer", `the answer to ${id} is ${text.length} characters, the limit is ${LIMITS.answer}`);
    out.set(id, text);
  }
  return new Map([...out].map(([id, value]) => [id, { value, at }]));
}

/** The questions of a stored manifest, as they are shown: anything that is not a well-formed question or answer is left out, never trusted. */
function questionsOf(stored) {
  if (!Array.isArray(stored)) return [];
  const out = [];
  for (const q of stored) {
    if (!q || typeof q !== "object" || typeof q.id !== "string" || !QUESTION_ID.test(q.id) || typeof q.text !== "string" || !q.text) continue;
    const choice = q.kind === "choice" && Array.isArray(q.options) && q.options.every((o) => typeof o === "string");
    const entry = { id: q.id, text: q.text, kind: choice ? "choice" : "open", ...(choice ? { options: q.options } : {}), ...(q.optional === true ? { optional: true } : {}) };
    const atMs = Date.parse(q.answer?.at);
    if (typeof q.answer?.value === "string" && q.answer.value && Number.isFinite(atMs) && (!choice || q.options.includes(q.answer.value))) entry.answer = { value: q.answer.value, at: new Date(atMs).toISOString() };
    out.push(entry);
  }
  return out;
}

/**
 * The relative path of a file inside an artifact, or an error. No empty or dot-leading segment (`.`,
 * `..`, `.git`), no separator other than `/`, no control character; the same rules the head applies
 * when it serves a file, so what is stored here is always servable and nothing climbs out.
 */
export function cleanFilePath(value) {
  if (typeof value !== "string" || !value || value.length > LIMITS.pathChars) throw fail(400, "invalid_path", "a file path must be a non-empty string of at most 1024 characters");
  const segments = value.split("/");
  if (segments.length > LIMITS.segments) throw fail(400, "invalid_path", `file path has more than ${LIMITS.segments} segments: ${value.slice(0, 80)}`);
  for (const s of segments) {
    if (!s || s.length > LIMITS.segmentChars || s.startsWith(".") || s.includes("\\") || CONTROL.test(s)) throw fail(400, "invalid_path", `file path is not allowed: ${value.slice(0, 80)}`);
  }
  return segments.join("/");
}

function decodeFile(entry, index) {
  if (!entry || typeof entry !== "object") throw fail(400, "invalid_file", `files[${index}] must be an object`);
  const rel = cleanFilePath(entry.path);
  if (RESERVED.has(rel)) throw fail(400, "invalid_path", `${rel} is written by the service and cannot be sent`);
  const hasText = typeof entry.content === "string";
  const hasB64 = typeof entry.contentBase64 === "string";
  if (hasText === hasB64) throw fail(400, "invalid_file", `files[${index}] needs exactly one of content (text) or contentBase64`);
  if (hasB64 && !/^[A-Za-z0-9+/]*={0,2}$/.test(entry.contentBase64.replace(/\s+/g, ""))) throw fail(400, "invalid_file", `files[${index}].contentBase64 is not base64`);
  const bytes = hasText ? Buffer.from(entry.content, "utf8") : Buffer.from(entry.contentBase64, "base64");
  return { rel, bytes };
}

const isoSeconds = (ms) => new Date(Math.floor(ms / 1000) * 1000).toISOString().replace(".000Z", "Z");

/** `seenBy` as stored (`{ <user id>: <time> }`), bounded and well-formed, or null when empty. */
function seenByOf(value) {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const out = {};
  for (const [id, at] of Object.entries(value).slice(0, SEEN_BY_MAX)) {
    const ms = Date.parse(at);
    if (USER_ID.test(id) && Number.isFinite(ms)) out[id] = new Date(ms).toISOString();
  }
  return Object.keys(out).length ? out : null;
}

/** A regular, non-symlink file's bytes, or null. Refuses anything over `max`. */
async function readRegular(file, max) {
  try {
    const st = await fs.lstat(file);
    if (!st.isFile() || st.size > max) return null;
    return await fs.readFile(file);
  } catch {
    return null;
  }
}

/**
 * @param {object} opts
 * @param {string} opts.dir the artifacts root (absolute)
 * @param {number} [opts.retentionDays] the age `sweep` removes by default
 * @param {number} [opts.maxBytes] the most one publish may carry, decoded
 * @param {(stageDir: string) => Promise<string|null>} [opts.thumbnail] renders `thumb.png` into a staged artifact; resolves an error text, or null on success
 * @param {() => number} [opts.now]
 * @param {{ owns: (record: { userId?: string }, caller: object) => boolean, stamp: (caller: object) => object }} opts.access who owns what (`serviceAccess`)
 */
export function createArtifactStore({ dir, retentionDays = 14, linkDays = 90, maxBytes = 32 * 1024 * 1024, thumbnail = null, now = Date.now, access, records = null }) {
  if (!path.isAbsolute(dir)) throw new Error("the artifacts directory must be an absolute path");
  let chain = Promise.resolve();
  /** One mutation at a time. A failed one does not poison the chain. */
  const exclusive = (fn) => {
    const run = chain.then(fn, fn);
    chain = run.catch(() => {});
    return run;
  };

  async function ensureRoot() {
    await fs.mkdir(dir, { recursive: true });
    return fs.realpath(dir);
  }

  /** The directory of `slug` when it is a real directory directly under the root, else null. */
  async function dirOf(slug) {
    if (typeof slug !== "string" || !SLUG.test(slug)) return null;
    try {
      const d = path.join(dir, slug);
      const st = await fs.lstat(d);
      return st.isDirectory() && !st.isSymbolicLink() ? d : null;
    } catch {
      return null;
    }
  }

  async function readManifest(slug) {
    const d = await dirOf(slug);
    if (!d) return null;
    const raw = await readRegular(path.join(d, "artifact.json"), MANIFEST_MAX_BYTES);
    if (!raw) return null;
    let m;
    try {
      m = JSON.parse(raw.toString("utf8"));
    } catch {
      return null;
    }
    const createdMs = Date.parse(m?.createdAt);
    if (m?.slug !== slug || typeof m.title !== "string" || !m.title || !Number.isFinite(createdMs)) return null;
    const seenMs = Date.parse(m.seenAt);
    const hasThumb = Boolean(await readRegular(path.join(d, "thumb.png"), THUMB_MAX_BYTES));
    const questions = questionsOf(m.questions);
    const required = questions.filter((q) => !q.optional);
    const optionalQuestions = questions.filter((q) => q.optional);
    const answered = required.filter((q) => q.answer).length;
    const optionalAnswered = optionalQuestions.filter((q) => q.answer).length;
    const postedMs = Date.parse(m.posted?.at);
    const conversationId = typeof m.conversationId === "string" && CONVERSATION_ID.test(m.conversationId) ? m.conversationId : undefined;
    // An explicit `expiresAt` (a date, or null for never); a manifest with none is older and expires at createdAt + retentionDays.
    const expiresMs = Date.parse(m.expiresAt);
    const explicitExpiry = m.expiresAt === null || Number.isFinite(expiresMs);
    return {
      slug,
      title: m.title,
      project: String(m.project ?? ""),
      question: String(m.question ?? ""),
      by: String(m.by ?? ""),
      createdAt: new Date(createdMs).toISOString(),
      expiresAt: m.expiresAt === null ? null : Number.isFinite(expiresMs) ? new Date(expiresMs).toISOString() : new Date(createdMs + retentionDays * 86400 * 1000).toISOString(),
      legacyExpiry: !explicitExpiry,
      seen: Number.isFinite(seenMs),
      seenAt: Number.isFinite(seenMs) ? new Date(seenMs).toISOString() : null,
      hasThumb,
      questions,
      answered,
      total: required.length,
      optionalAnswered,
      optionalTotal: optionalQuestions.length,
      /** Every required question is answered (and there is at least one question): the answers can be posted. */
      complete: questions.length > 0 && answered === required.length,
      /** Every question, optional ones too: the answers are posted by themselves. */
      allAnswered: questions.length > 0 && answered + optionalAnswered === questions.length,
      ...(conversationId ? { conversationId } : {}),
      ...(Number.isFinite(postedMs) ? { postedAt: new Date(postedMs).toISOString() } : {}),
      /** The answers are in, a conversation is named and nothing was posted there yet: the head owes the post. */
      postDue: questions.length > 0 && answered + optionalAnswered === questions.length && Boolean(conversationId) && !Number.isFinite(postedMs),
      ...(typeof m.userId === "string" && m.userId ? { userId: m.userId } : {}),
      ...(readShare(m.share) ? { share: readShare(m.share) } : {}),
      ...(typeof m.publicToken === "string" && PUBLIC_TOKEN.test(m.publicToken) ? { publicToken: m.publicToken } : {}),
      ...(typeof m.publicExpiresAt === "string" ? { publicExpiresAt: m.publicExpiresAt } : {}),
      ...(seenByOf(m.seenBy) ? { seenBy: seenByOf(m.seenBy) } : {}),
    };
  }

  /**
   * How `caller` stands to a manifest: "owner" (the person it belongs to, or the in-process caller that names none), "reader" (it is
   * shared with everyone, with this person's user id or with a team of theirs, `caller.teams`, which no identity carries yet) or null (no access: "not found"). The one rule every call below goes by.
   */
  function roleOf(m, caller) {
    if (caller === undefined || access.owns(m, caller)) return "owner";
    if (m.share?.everyone || sharedWith(m.share, caller?.userId) || sharedWithTeam(m.share, caller?.teams)) return "reader";
    return null;
  }

  /** What a caller is shown: the manifest without the stamp, with its `role`. The owner also sees `share` (always) and `seenBy`; a reader sees neither, nor the conversation it was made from, and `seen`/`seenAt` are the reader's own. */
  /** Whether the public link opens now: on, and not past its own end. */
  const opens = (token, end) => Boolean(token) && !(end && !(Date.parse(end) > now()));

  function viewFor({ userId: _userId, share: shared, seenBy, publicToken, publicExpiresAt, legacyExpiry: _legacy, ...rest }, caller) {
    if (roleOf({ userId: _userId, share: shared }, caller) === "owner") {
      return { ...rest, role: "owner", public: opens(publicToken, publicExpiresAt), ...(publicToken ? { publicToken, ...(publicExpiresAt ? { publicExpiresAt } : {}) } : {}), share: shared ?? { everyone: false, users: [] }, ...(seenBy ? { seenBy } : {}) };
    }
    // The owner's conversation is theirs: a reader gets the artifact, not where it came from.
    const { conversationId: _conversation, postDue: _due, ...visible } = rest;
    const mine = typeof caller?.userId === "string" ? seenBy?.[caller.userId] : undefined;
    return { ...visible, role: "reader", public: opens(publicToken, publicExpiresAt), seen: Boolean(mine), seenAt: mine ?? null };
  }

  /** `{ manifest, role }` of `slug` when `caller` may read it (every artifact when no caller is named), else null: "not found". */
  async function located(slug, caller) {
    const manifest = await readManifest(slug);
    const role = manifest && roleOf(manifest, caller);
    return role ? { manifest, role } : null;
  }

  async function readAll() {
    let names;
    try {
      names = await fs.readdir(dir);
    } catch {
      return [];
    }
    return (await Promise.all(names.filter((n) => SLUG.test(n)).map(readManifest))).filter(Boolean);
  }

  async function list(caller) {
    return (await readAll())
      .filter((m) => roleOf(m, caller))
      .map((m) => viewFor(m, caller))
      // The list never carries a secret: `public` says whether the link is on, the owner's own `GET /artifacts/:id` has the token.
      .map(({ publicToken: _secret, ...item }) => item)
      .sort((a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt) || a.slug.localeCompare(b.slug));
  }

  /** Every file of an artifact, `[{ path, size }]`, symlinks and dot names left out. */
  async function filesOf(d) {
    const out = [];
    const walk = async (rel) => {
      for (const e of await fs.readdir(path.join(d, rel), { withFileTypes: true })) {
        if (e.name.startsWith(".")) continue;
        const r = rel ? `${rel}/${e.name}` : e.name;
        if (e.isDirectory()) await walk(r);
        else if (e.isFile()) out.push({ path: r, size: (await fs.stat(path.join(d, r))).size });
      }
    };
    await walk("");
    return out.filter((f) => f.path !== "artifact.json").sort((a, b) => a.path.localeCompare(b.path));
  }

  async function get(slug, { html = false } = {}, caller) {
    const found = await located(checkSlug(slug), caller);
    if (!found) throw fail(404, "not_found", `no such artifact: ${slug}`);
    const d = path.join(dir, slug);
    const out = { ...viewFor(found.manifest, caller), files: await filesOf(d) };
    if (html) out.html = (await readRegular(path.join(d, "index.html"), maxBytes))?.toString("utf8") ?? "";
    return out;
  }

  async function thumb(slug, caller) {
    const d = (await located(slug, caller)) && (await dirOf(slug));
    if (!d) return null;
    const png = await readRegular(path.join(d, "thumb.png"), THUMB_MAX_BYTES);
    return png && png.length > PNG_MAGIC.length && png.subarray(0, 8).equals(PNG_MAGIC) ? png : null;
  }

  async function writeManifestAtomic(d, manifest) {
    const body = `${JSON.stringify(manifest, null, 2)}\n`;
    // The head and the push watcher read a manifest only up to this size and treat a larger one as no artifact at all.
    if (Buffer.byteLength(body) > MANIFEST_MAX_BYTES) throw fail(413, "too_large", `the manifest would be over ${MANIFEST_MAX_BYTES} bytes: fewer or shorter questions and answers`);
    const tmp = path.join(d, `.artifact.json.${process.pid}.tmp`);
    await fs.writeFile(tmp, body, { mode: 0o644 });
    await fs.rename(tmp, path.join(d, "artifact.json"));
  }

  /**
   * Publish `html` (and `files`, `sheet`) as `slug`, for `caller`. Returns `{ slug, createdAt, warnings }`.
   * An existing slug is refused unless `replace` is true, and one that is another person's is refused whatever `replace` says.
   * `questions` (`cleanQuestions`) are answered on the artifact's page and each may be `optional`; `question` is an optional one-line caption (none by default; with
   * questions it defaults to the first question). An artifact may have neither: it then only shows something. The conversation the answers are posted back into is `ctx.conversationId` (what the head told the service the
   * call came from, never an argument) or else `input.conversationId`.
   */
  async function publish(input, caller, ctx = {}) {
    if (!input || typeof input !== "object" || Array.isArray(input)) throw fail(400, "invalid_body", "the body must be a JSON object");
    const slug = checkSlug(input.slug);
    const title = cleanText("title", input.title, LIMITS.title);
    const project = cleanText("project", input.project, LIMITS.project);
    const questions = cleanQuestions(input.questions);
    const question = input.question === undefined ? (questions.length ? questions[0].text : "") : cleanText("question", input.question, LIMITS.question);
    const by = cleanText("by", input.by ?? "agent", LIMITS.by);
    const machine = cleanMachine(input.machine);
    const conversationId = cleanConversationId(ctx?.conversationId ?? input.conversationId);
    if (input.thumbnail !== undefined && typeof input.thumbnail !== "boolean") throw fail(400, "invalid_field", "thumbnail must be true or false");
    if (typeof input.html !== "string" || !input.html) throw fail(400, "invalid_field", "html is required and must be a non-empty string");
    if (input.files != null && !Array.isArray(input.files)) throw fail(400, "invalid_field", "files must be an array");
    const files = (input.files ?? []).map(decodeFile);
    if (input.sheet != null) {
      if (typeof input.sheet !== "string") throw fail(400, "invalid_field", "sheet must be a base64 PNG string");
      files.push(decodeFile({ path: "sheet.png", contentBase64: input.sheet }, "sheet"));
      const sheet = files[files.length - 1].bytes;
      if (sheet.length <= PNG_MAGIC.length || !sheet.subarray(0, 8).equals(PNG_MAGIC)) throw fail(400, "invalid_field", "sheet is not a PNG");
    }
    if (files.length > LIMITS.files) throw fail(400, "too_many_files", `${files.length} files, the limit is ${LIMITS.files}`);
    // A path that is a file and also a directory of another (`a` and `a/b`, or `index.html/x`) cannot both be written.
    const seenPaths = new Set(["index.html"]);
    let total = Buffer.byteLength(input.html);
    for (const f of files) {
      if (seenPaths.has(f.rel)) throw fail(400, "invalid_path", `file sent twice: ${f.rel}`);
      seenPaths.add(f.rel);
      total += f.bytes.length;
    }
    for (const rel of seenPaths) {
      const parts = rel.split("/");
      for (let i = 1; i < parts.length; i += 1) {
        const parent = parts.slice(0, i).join("/");
        if (seenPaths.has(parent)) throw fail(400, "invalid_path", `${parent} is a file and also the folder of ${rel}`);
      }
    }
    if (total > maxBytes) throw fail(413, "too_large", `the artifact is ${total} bytes, the limit is ${maxBytes}`);
    const custom = files.find((f) => f.rel === "thumb.png");
    if (custom && (custom.bytes.length > THUMB_MAX_BYTES || !custom.bytes.subarray(0, 8).equals(PNG_MAGIC))) throw fail(400, "invalid_field", "thumb.png must be a PNG of at most 2 MiB");
    // days until it clears itself (1 to 365), null for never, omitted for the installation default.
    const days = input.expiresInDays === undefined ? retentionDays : input.expiresInDays;
    if (days !== null && !(typeof days === "number" && Number.isInteger(days) && days >= 1 && days <= 365)) throw fail(400, "invalid_field", "expiresInDays must be a whole number of days from 1 to 365, or null for never");

    const root = await ensureRoot();
    const final = path.join(root, slug);
    const taken = async () => Boolean(await fs.lstat(final).catch(() => null));
    // Fail before the render when it is plain that this will be refused; the check that counts is the one under the lock.
    if (!input.replace && (await taken())) throw fail(409, "exists", `${slug} already exists; close it first or publish with replace`);
    // Refused before the work: an artifact is always somebody's. The operator key has no id to publish under until the owner's is recorded.
    if (!caller?.userId) throw fail(409, "no_owner_id", "this installation does not know the account id to publish this under (access.ownerUserId): nothing was published");
    const stamp = access.stamp(caller);
    const warnings = [];
    if (EXTERNAL_URL.test(input.html)) warnings.push("index.html references an external URL; an artifact must be self-contained and the head may block it");

    const stage = mkdtempSync(path.join(root, STAGING_PREFIX));
    let staged = true;
    try {
      await fs.writeFile(path.join(stage, "index.html"), input.html, { mode: 0o644 });
      for (const f of files) {
        const out = path.join(stage, f.rel);
        await fs.mkdir(path.dirname(out), { recursive: true });
        await fs.writeFile(out, f.bytes, { flag: "wx", mode: 0o644 });
      }
      if (!custom && thumbnail && input.thumbnail !== false) {
        const err = await thumbnail(stage).catch((e) => String(e?.message ?? e));
        if (err) warnings.push(`no thumb.png: ${err}`);
      }
      await fs.chmod(stage, 0o755);
      return await exclusive(async () => {
        const exists = await taken();
        if (exists && !input.replace) throw fail(409, "exists", `${slug} already exists; close it first or publish with replace`);
        // A directory with no readable manifest names no one, so nobody publishes over it.
        if (exists && !access.owns((await readManifest(slug)) ?? {}, caller)) throw fail(409, "exists", `${slug} is taken: publish under another id`);
        const createdAt = isoSeconds(now());
        const expiresAt = days === null ? null : isoSeconds(now() + days * 86400 * 1000);
        await writeManifestAtomic(stage, { slug, title, project, question, createdAt, expiresAt, by, ...(machine ? { machine } : {}), ...(questions.length ? { questions } : {}), ...(conversationId ? { conversationId } : {}), ...stamp });
        let old = null;
        if (exists) {
          old = path.join(root, `${STAGING_PREFIX}old-${slug}-${process.pid}`);
          await fs.rename(final, old);
        }
        await fs.rename(stage, final);
        staged = false;
        if (old) await fs.rm(old, { recursive: true, force: true });
        await records?.open(slug, questions, stamp.userId);
        const drawn = await fs.lstat(path.join(final, "thumb.png")).then(() => true, () => false);
        return { slug, createdAt, expiresAt, warnings, thumbnail: drawn, toAnswer: questions.filter((q) => !q.optional).length };
      });
    } finally {
      if (staged) await fs.rm(stage, { recursive: true, force: true });
    }
  }

  function close(slug, caller) {
    checkSlug(slug);
    return exclusive(async () => {
      const found = await located(slug, caller);
      if (!found) throw fail(404, "not_found", `no such artifact: ${slug}`);
      if (found.role !== "owner") throw fail(403, "read_only", `${slug} is shared with you to read: only the person it belongs to can close it`);
      await fs.rm(await dirOf(slug), { recursive: true });
      await records?.settle(slug, { action: "cancel" });
      return { slug, closed: true };
    });
  }

  /**
   * Mark an artifact as opened. Idempotent: the first time is kept. The owner's opening is `seenAt`; a person it is shared with is
   * recorded once under `seenBy` (at most `SEEN_BY_MAX` people and what the manifest's size allows: the oldest openings are dropped to make room, so a reader's opening is always recorded), and a reader who
   * carries no user id is answered without a write. `seenAt` of the answer is the caller's own.
   */
  function seen(slug, caller) {
    checkSlug(slug);
    return exclusive(async () => {
      const found = await located(slug, caller);
      if (!found) throw fail(404, "not_found", `no such artifact: ${slug}`);
      const d = await dirOf(slug);
      const raw = d && (await readRegular(path.join(d, "artifact.json"), MANIFEST_MAX_BYTES));
      let manifest = null;
      try {
        manifest = raw ? JSON.parse(raw.toString("utf8")) : null;
      } catch {
        manifest = null;
      }
      if (!manifest || manifest.slug !== slug) throw fail(404, "not_found", `no such artifact: ${slug}`);
      if (found.role === "owner") {
        if (!Number.isFinite(Date.parse(manifest.seenAt))) {
          manifest.seenAt = isoSeconds(now());
          await writeManifestAtomic(d, manifest);
        }
        return { slug, seen: true, seenAt: manifest.seenAt };
      }
      const uid = caller?.userId;
      if (typeof uid !== "string" || !USER_ID.test(uid)) return { slug, seen: false, seenAt: null };
      const book = manifest.seenBy && typeof manifest.seenBy === "object" && !Array.isArray(manifest.seenBy) ? manifest.seenBy : {};
      if (Number.isFinite(Date.parse(book[uid]))) return { slug, seen: true, seenAt: book[uid] };
      // A reader's first opening is always recorded. The book is bounded two ways, `SEEN_BY_MAX` people and the manifest's own size,
      // and when either is full the oldest openings go first, so the person who opens it now is never the one left out.
      const at = isoSeconds(now());
      const older = Object.entries(book)
        .filter(([id, when]) => USER_ID.test(id) && Number.isFinite(Date.parse(when)))
        .sort((x, y) => Date.parse(x[1]) - Date.parse(y[1]))
        .slice(-(SEEN_BY_MAX - 1));
      for (;;) {
        manifest.seenBy = Object.fromEntries([...older, [uid, at]]);
        try {
          await writeManifestAtomic(d, manifest);
          return { slug, seen: true, seenAt: at };
        } catch (error) {
          // Over the manifest cap: make room by dropping the oldest. With nobody left to drop the manifest is full of something else.
          if (!(error instanceof ArtifactError && error.status === 413) || older.length === 0) {
            if (error instanceof ArtifactError && error.status === 413) return { slug, seen: false, seenAt: null };
            throw error;
          }
          older.shift();
        }
      }
    });
  }

  /**
   * `change(manifest)` applied under the lock to the stored manifest of `slug`, parsed as written so a field this version does not know
   * survives, for the person it belongs to alone: a reader is refused (403 `read_only`, "only the person it belongs to can `verb`") and
   * a person with no access at all gets "not found". A change returns true when the manifest must be written back. Resolves the
   * artifact as `readManifest` shows it to the caller.
   */
  function mutate(slug, caller, verb, change) {
    checkSlug(slug);
    return exclusive(async () => {
      const found = await located(slug, caller);
      if (!found) throw fail(404, "not_found", `no such artifact: ${slug}`);
      if (verb && found.role !== "owner") throw fail(403, "read_only", `${slug} is shared with you to read: only the person it belongs to can ${verb}`);
      const d = await dirOf(slug);
      const raw = d && (await readRegular(path.join(d, "artifact.json"), MANIFEST_MAX_BYTES));
      let manifest = null;
      try {
        manifest = raw ? JSON.parse(raw.toString("utf8")) : null;
      } catch {
        manifest = null;
      }
      if (!manifest || manifest.slug !== slug) throw fail(404, "not_found", `no such artifact: ${slug}`);
      if (change(manifest)) await writeManifestAtomic(d, manifest);
      return viewFor(await readManifest(slug), caller);
    });
  }

  /**
   * Record the person's answers (`{ <question id>: <value> }`, one or several, each checked against its question: a choice is one of
   * its options, an open answer a non-empty text). All of them or none. A question can be answered again until the answers were
   * posted into the conversation (`markPosted`); after that they are final (409). Answering also counts as having opened it. Only the
   * person the artifact belongs to answers: a reader is refused (403).
   * Resolves the artifact with `answered`, `total` (required questions), `optionalAnswered`, `optionalTotal`, `complete`, `allAnswered` and `postDue`.
   */
  function answer(slug, answers, caller) {
    if (!answers || typeof answers !== "object" || Array.isArray(answers) || Object.keys(answers).length === 0) throw fail(400, "invalid_field", "answers must be an object of question id to answer, with at least one");
    return mutate(slug, caller, "answer it", (manifest) => {
      const questions = questionsOf(manifest.questions);
      if (questions.length === 0) throw fail(409, "no_questions", `${slug} asks no question`);
      if (Number.isFinite(Date.parse(manifest.posted?.at))) throw fail(409, "already_posted", "the answers were already sent to the conversation and are final");
      const at = isoSeconds(now());
      const given = checkAnswers(questions, answers, at);
      manifest.questions = questions.map((q) => (given.has(q.id) ? { ...q, answer: given.get(q.id) } : q));
      if (!Number.isFinite(Date.parse(manifest.seenAt))) manifest.seenAt = at;
      return true;
    });
  }

  /**
   * Record that the answers were posted into the conversation (`messageId`, the message they went out as), once all are in. Idempotent:
   * the first time is kept and a second call changes nothing, so a retry of the post cannot make a second record. Owner only.
   */
  function markPosted(slug, { messageId } = {}, caller) {
    if (messageId !== undefined && (typeof messageId !== "string" || !/^[A-Za-z0-9._-]{1,64}$/.test(messageId))) throw fail(400, "invalid_field", "messageId must be 1 to 64 characters of letters, digits, dot, dash or underscore");
    let sent = null;
    const marked = mutate(slug, caller, "mark its answers as posted", (manifest) => {
      const questions = questionsOf(manifest.questions);
      if (questions.length === 0 || !questions.filter((q) => !q.optional).every((q) => q.answer)) throw fail(409, "not_complete", "every required question must be answered first");
      if (Number.isFinite(Date.parse(manifest.posted?.at))) return false;
      manifest.posted = { at: isoSeconds(now()), ...(messageId ? { messageId } : {}) };
      sent = Object.fromEntries(questions.filter((q) => q.answer).map((q) => [q.id, q.answer.value]));
      return true;
    });
    return marked.then(async (result) => {
      if (sent !== null) await records?.settle(slug, { action: "accept", content: sent });
      return result;
    });
  }

  /**
   * Replace who the artifact is shared with, wholesale: `{ everyone?: boolean, users?: string[], teams?: string[] }` (`everyone` and `users`
   * omitted mean false and none). Owner only. The owner's own id is dropped from `users`; sharing with nobody removes the `share` field, so a private artifact has
   * none. Readers whose share was taken back lose their `seenBy` record, so the cap is not eaten by people who can no longer open it.
   * `teams` names the teams that keep it, out of those it has: a team can be taken away here and not given, and omitted they all stay.
   * While one stays, so does every mark, since who is in it is not known here.
   * Resolves the owner's view.
   */
  function share(slug, input, caller) {
    if (!input || typeof input !== "object" || Array.isArray(input)) throw fail(400, "invalid_body", "the body must be a JSON object");
    if (input.everyone !== undefined && typeof input.everyone !== "boolean") throw fail(400, "invalid_field", "everyone must be true or false");
    if (input.users !== undefined && !Array.isArray(input.users)) throw fail(400, "invalid_field", "users must be an array of user ids");
    const given = input.users ?? [];
    const keeps = input.teams;
    if (keeps !== undefined && (!Array.isArray(keeps) || keeps.some((id) => typeof id !== "string"))) throw fail(400, "invalid_field", "teams must be an array of team ids");
    for (const id of given) if (typeof id !== "string" || !USER_ID.test(id)) throw fail(400, "invalid_field", `every user id must match ${USER_ID.source}`);
    const everyone = input.everyone === true;
    return mutate(slug, caller, "share it", (manifest) => {
      const owners = new Set([typeof manifest.userId === "string" ? manifest.userId : null, typeof caller?.userId === "string" ? caller.userId : null]);
      const users = [...new Set(given)].filter((id) => !owners.has(id));
      if (users.length > SHARE_MAX_USERS) throw fail(400, "invalid_field", `at most ${SHARE_MAX_USERS} people: ${users.length} were given`);
      const held = readShare(manifest.share)?.teams ?? [];
      if (keeps?.some((id) => !held.includes(id))) throw fail(400, "invalid_field", "a team can only be taken away");
      const left = keeps === undefined ? held : held.filter((id) => keeps.includes(id));
      const teams = left.length ? left : undefined;
      if (everyone || users.length || teams) manifest.share = { everyone, users, ...(teams ? { teams } : {}) };
      else delete manifest.share;
      if (manifest.seenBy && typeof manifest.seenBy === "object" && !everyone && !teams) {
        const kept = Object.entries(manifest.seenBy).filter(([id]) => users.includes(id));
        if (kept.length) manifest.seenBy = Object.fromEntries(kept);
        else delete manifest.seenBy;
      }
      return true;
    });
  }

  /**
   * Turn the public view-only link of `slug` on or off, `{ enabled: boolean, expires?: boolean }`. Owner only, like `share`: the signed
   * identity decides, never a field of the body. On mints a token the first time and keeps it while it is on (asking again does not rotate
   * the link); off removes it, so the old address is a 404 at once and a later "on" is a new address. A new link ends after `linkDays`;
   * on a link that is on, `expires: true` renews that end (one that had passed included) and `false` removes it. Resolves the owner's view, whose
   * `publicToken` is what the head builds the address from. A reader sees only `public` (whether it is on), never the token.
   */
  function setPublic(slug, input, caller) {
    if (!input || typeof input !== "object" || Array.isArray(input)) throw fail(400, "invalid_body", "the body must be a JSON object");
    if (typeof input.enabled !== "boolean") throw fail(400, "invalid_field", "enabled must be true or false");
    if (input.expires !== undefined && typeof input.expires !== "boolean") throw fail(400, "invalid_field", "expires must be true or false");
    return mutate(slug, caller, "publish it", (manifest) => {
      if (!input.enabled) {
        delete manifest.publicExpiresAt;
        return delete manifest.publicToken;
      }
      const on = typeof manifest.publicToken === "string" && PUBLIC_TOKEN.test(manifest.publicToken);
      if (on && input.expires === undefined) return false;
      if (!on) manifest.publicToken = randomBytes(24).toString("base64url");
      if (input.expires === false) delete manifest.publicExpiresAt;
      else manifest.publicExpiresAt = isoSeconds(now() + linkDays * 86400 * 1000);
      return true;
    });
  }

  /**
   * Erases one person from the store, by their account id alone (an unstamped artifact is never matched). One of theirs that somebody
   * else can read is passed on to `heir`, the installation owner's account id, the same people keep reading it, and what was only the person's (the public link, the
   * conversation, their answers, their opening, their machine's name) goes. One of theirs shared with nobody is removed. Their id leaves every other
   * artifact's readers and openings. Answers `{ removed, passedOn, unnamed }`.
   */
  function erase(userId, heir) {
    if (typeof userId !== "string" || !USER_ID.test(userId)) throw fail(400, "invalid_field", "erasing needs an account id");
    return exclusive(async () => {
      const result = { removed: 0, passedOn: 0, unnamed: 0 };
      for (const { slug } of await readAll()) {
        const d = await dirOf(slug);
        const raw = d && (await readRegular(path.join(d, "artifact.json"), MANIFEST_MAX_BYTES));
        if (!raw) continue;
        const manifest = JSON.parse(raw.toString("utf8"));
        const shared = readShare(manifest.share);
        const users = (shared?.users ?? []).filter((id) => id !== userId);
        const theirs = manifest.userId === userId;
        const teams = shared?.teams;
        if (theirs && !shared?.everyone && users.length === 0 && !teams) {
          await fs.rm(d, { recursive: true, force: true });
          await records?.settle(slug, { action: "cancel" });
          result.removed += 1;
          continue;
        }
        const listed = shared !== null && users.length !== shared.users.length;
        const opened = manifest.seenBy?.[userId] !== undefined;
        if (!theirs && !listed && !opened) continue;
        if (shared?.everyone || users.length || teams) manifest.share = { everyone: shared.everyone, users, ...(teams ? { teams } : {}) };
        else delete manifest.share;
        if (opened) delete manifest.seenBy[userId];
        if (theirs) {
          Object.assign(manifest, ownedBy(heir));
          for (const field of ["publicToken", "publicExpiresAt", "conversationId", "posted", "machine", "seenAt"]) delete manifest[field];
          if (Array.isArray(manifest.questions)) manifest.questions = manifest.questions.map(({ answer: _theirs, ...question }) => question);
          await records?.settle(slug, { action: "cancel" });
          result.passedOn += 1;
        } else result.unnamed += 1;
        await writeManifestAtomic(d, manifest);
      }
      return result;
    });
  }

  /** How many artifacts still name this account id: as their publisher, as a reader, or as someone who opened them. */
  async function countOf(userId) {
    let count = 0;
    for (const { slug } of await readAll()) {
      const d = await dirOf(slug);
      const raw = d && (await readRegular(path.join(d, "artifact.json"), MANIFEST_MAX_BYTES));
      if (!raw) continue;
      const manifest = JSON.parse(raw.toString("utf8"));
      if (manifest.userId === userId || readShare(manifest.share)?.users.includes(userId) || manifest.seenBy?.[userId] !== undefined) count += 1;
    }
    return count;
  }

  /** Remove the artifacts whose expiry has passed (one with `expiresAt: null` never; one with no `expiresAt` at all, `days` after it was created), and stale staging directories. With a `caller`, only that caller's own artifacts are considered (one shared with them is never theirs to delete); the hourly sweep names none and covers every person's. */
  function sweep({ days = retentionDays, dryRun = false } = {}, caller) {
    if (!(typeof days === "number" && days > 0 && days <= 3650)) throw fail(400, "invalid_field", "days must be a number between 0 and 3650");
    return exclusive(async () => {
      const cutoff = now() - days * 86400 * 1000;
      const removed = [];
      let kept = 0;
      for (const m of await readAll()) {
        if (caller !== undefined && !access.owns(m, caller)) continue;
        const due = m.legacyExpiry ? Date.parse(m.createdAt) < cutoff : m.expiresAt !== null && Date.parse(m.expiresAt) <= now();
        if (due) {
          if (!dryRun) {
            await fs.rm(path.join(dir, m.slug), { recursive: true, force: true });
            await records?.settle(m.slug, { action: "cancel" });
          }
          removed.push(m.slug);
        } else kept += 1;
      }
      const staging = [];
      let names = [];
      try {
        names = await fs.readdir(dir);
      } catch {
        /** No root yet: nothing to sweep. */
      }
      for (const n of names) {
        if (!n.startsWith(STAGING_PREFIX)) continue;
        const st = await fs.lstat(path.join(dir, n)).catch(() => null);
        if (st?.isDirectory() && now() - st.mtimeMs > STAGING_MAX_AGE_MS) {
          if (!dryRun) await fs.rm(path.join(dir, n), { recursive: true, force: true });
          staging.push(n);
        }
      }
      return { removed, kept, staging, dryRun, days };
    });
  }

  /** The files of one artifact (`export.mjs`, which has already asked whose it is). */
  const files = (slug) => filesOf(path.join(dir, checkSlug(slug)));

  return { dir, retentionDays, maxBytes, list, get, thumb, publish, close, seen, answer, markPosted, share, setPublic, sweep, erase, countOf, files };
}
