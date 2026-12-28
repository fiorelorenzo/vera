// The gate every skill write passes, whoever wrote it. There is no human approval in this loop
// (that is the point of it), so this file and the scope rules in store.mjs are the whole of the
// control: a write that fails here is refused with the reasons, and the writer (a model) gets
// to fix it and try again.
//
// Two kinds of rule live here. Shape rules keep a skill cheap and findable: a skill competes
// for the same context every other skill and the conversation itself needs, so its description
// is a trigger and its body is bounded. Safety rules keep the one place an injected instruction
// could outlive its conversation from being written: a skill is re-read by the model in every
// later chat, so text that tells the model to skip its own approval gates, to hide something
// from the user, or that carries a credential must never reach disk. These are pattern checks
// and will not catch a paraphrase; what they buy is that the crude, copy-pasted payloads never
// land, and the per-voice scope, the git history and the revert tool bound the rest.
import { SKILL_FILE, REFERENCES_DIR } from "./skill-format.mjs";
import { isMachineId, skillFilePathProblem } from "../../tenant/library-layout.mjs";
import { fileKind } from "./library-files.mjs";

/** The most characters of a skill's free-text `source` note. */
const MAX_SOURCE_CHARS = 4000;

/** The most characters of a skill description the head shows the model: its catalog cuts every entry there (`SKILL_CATALOG_MAX_ENTRY_CHARS` in the fork's
 * `agents/skills.ts`), so a trigger phrase or an exclusion past it never reaches the model. Every writer's description is held to it. */
export const SKILL_DESCRIPTION_MAX_CHARS = 250;

export const DEFAULT_LIMITS = Object.freeze({
  perVoice: 30,
  bodyChars: 8000,
  bodyLines: 200,
  descriptionMin: 24,
  descriptionMax: SKILL_DESCRIPTION_MAX_CHARS,
  referenceChars: 20000,
  references: 5,
});

/** A person's library holds skills written for coding agents as well as voices, so its sizes are the corpus's
 * that the library replaces, not a learned skill's; the counts and budgets bound how much one person and one agent write. */
export const LIBRARY_LIMITS = Object.freeze({
  ...DEFAULT_LIMITS,
  bodyChars: 20000,
  bodyLines: 400,
  // A description for coding agents alone (no voice in its audience) never reaches the head's catalog, and Claude Code and omp show up to 1024; a skill a voice gets is held to `SKILL_DESCRIPTION_MAX_CHARS` in `lintLibrarySkill`.
  descriptionMax: 1024,
  referenceChars: 60000,
  references: 20,
  perPerson: 300,
  sourcesPerPerson: 20,
  rulesTokens: 8000,
  // A skill's folder: its files besides SKILL.md, all of them together with SKILL.md in bytes, and how many characters of one text file the scans read.
  files: 40,
  bytes: 2_000_000,
  fileChars: 100_000,
  // One file of a skill, in bytes: the machine bundle carries a file up to this and leaves a bigger one out, so a stored skill must never hold one.
  fileBytes: 512 * 1024,
  depth: 4,
});

/** What an external source's skills are held to: they are someone else's text, so the sizes and the two style rules of
 * this repo's own writing (the `Use when` opening, no em dash) are accepted, but not without bound: the safety scans do not run on
 * a text over its limit (their cost is not linear in the length), so these are a ceiling well above any real skill, and a text over
 * one is refused. A source brings a skill's whole folder, so the files and the bytes are raised to what a published skill
 * carries with room to spare (the largest we know: about 320 files, or about 7 MB of images and fixtures in 190 files); the ceiling stays a
 * bound because every text of a folder is scanned synchronously under the store's lock, a pass over a folder at the byte ceiling taking
 * about a second. One file stays at the library's own size, the most the machine bundle carries. */
export const VENDORED_LIMITS = Object.freeze({
  bodyChars: 100000,
  bodyLines: 3000,
  descriptionMin: 1,
  descriptionMax: 1024,
  referenceChars: 100000,
  references: 50,
  files: 600,
  bytes: 12_000_000,
  // The scans read a whole text file up to one file's bytes (a published skill carries a 230 KB script or a 450 KB data file); every one of them is linear.
  fileChars: 512 * 1024,
});

const ORIGIN = /^(?:authored|agent|learned|app:[a-z0-9-]{1,32}|vendored:[a-z0-9][a-z0-9.-]{0,40})$/;

const NAME = /^[a-z][a-z0-9]*(?:-[a-z0-9]+){0,5}$/;

/** The one definition of a well-formed skill name. Every store entry point (read, edit, delete,
 * history, not only write) checks it before the name touches a path, because a name arrives from
 * model output and `join(dir, "../../..")` is a directory outside the repo. */
export function isValidSkillName(name) {
  return typeof name === "string" && name.length <= 48 && NAME.test(name);
}
// The head's own reserved skill names (`SKILL_RESERVED_NAMES` in the fork's data-schemas).
const RESERVED_NAMES = new Set(["help", "clear", "compact", "model", "exit", "quit", "settings", "anthropic", "claude"]);
const REFERENCE_NAME = /^[a-z0-9][a-z0-9._-]{0,60}\.md$/;
const EM_DASH = /\u2014/;

// Every pattern below runs over text that may be someone else's and up to 100,000 characters, synchronously, while the store's
// lock is held (an external source's skills), so each one must cost time linear in the text: no unbounded quantifier
// that a failing match can backtrack over from many starting points. Where a repeat could run over a long line it is bounded
// (`{0,400}`), where a match may only start at the beginning of a run a lookbehind says so, and what a regular expression cannot
// say linearly is a function (`looksLikeBlob`). `lint.test.mjs` times the worst text of each shape.
const WORD_RUN = /[A-Za-z0-9+/=_-]{48,}/g;
const isEdge = (c) => c === "+" || c === "/" || c === "=" || c === "-";

/** How many runs of 48 or more characters of base64 or url-safe text between word characters `text` holds (a rule of `-` or `=` is not one); with `all` false it stops at
 * the first, which is all a refusal needs. */
function countBlobs(text, wide = false, all = false) {
  let found = 0;
  for (const [run] of text.matchAll(WORD_RUN)) {
    let start = 0;
    let end = run.length;
    while (start < end && isEdge(run[start])) start += 1;
    while (end > start && isEdge(run[end - 1])) end -= 1;
    if (end - start >= 48 && !looksLikePath(run.slice(start, end), wide)) {
      found += 1;
      if (!all) return found;
    }
  }
  return found;
}

/** The path shape every writer's text may carry: `/`-separated segments, each lowercase words joined by `-` or `_` (a word may end in digits, a version is digits), with a word of three letters somewhere.
 * A secret fails it by its first mixed-case or digit-then-letter piece. Linear: no part of it can be matched two ways. */
const STRICT_PATH = /^\/?(?:(?:[a-z]+[0-9]*|[0-9]+)(?:[-_](?:[a-z]+[0-9]*|[0-9]+))*(?:\/|$))+$/;

/** Whether a run is a file path rather than an encoding. With `wide` (the person's own import, text that exists): segments between `/` that are mostly lowercase letters, digits, `_` and `-` (a segment may be a constant in capitals, or a name
 * with a capital or two, as `NAME` and `ShareFileHelper`; one that mixes cases evenly is base64), and at least one a word of three lowercase letters. Base64 mixes cases
 * and hex has no `/`. One pass over the run. */
function looksLikePath(run, wide) {
  if (!run.includes("/")) return false;
  if (!wide) return STRICT_PATH.test(run) && /(?:^|[/_-])[a-z]{3}/.test(run);
  let word = false;
  let letters = 0;
  let upper = 0;
  let lower = 0;
  let flips = 0; // changes between a letter and a digit within a part of the segment: a name has few (`v2`, `925b`), random text many
  let size = 0; // characters of the part
  let irregular = 0; // parts of the segment with many changes: one short one is a temporary directory's random suffix, more is random text
  let last = "";
  for (let i = 0; i <= run.length; i += 1) {
    const c = i < run.length ? run[i] : "/";
    if (c === "/" || c === "-" || c === "_") {
      if (flips > 2 && (size > 8 || (irregular += 1) > 1)) return false;
      flips = 0;
      size = 0;
    }
    if (c === "/") {
      if (lower > 0 && upper * 3 > lower + upper) return false;
      word ||= letters >= 3;
      letters = 0;
      upper = 0;
      lower = 0;
      irregular = 0;
      last = "";
      continue;
    }
    const kind = c >= "a" && c <= "z" ? "l" : c >= "A" && c <= "Z" ? "u" : c >= "0" && c <= "9" ? "d" : c === "-" || c === "_" ? "-" : null;
    if (kind === null) return false;
    size += 1;
    if (kind === "l") {
      letters += 1;
      lower += 1;
    } else if (kind === "u") {
      upper += 1;
      letters = 0;
    } else letters = 0;
    if ((kind === "d" && (last === "l" || last === "u")) || ((kind === "l" || kind === "u") && last === "d")) flips += 1;
    if (kind !== "-") last = kind;
    else last = "";
  }
  return word;
}

// Named so a refusal says what was found, never echoing the matched text (which may be the
// secret itself, or the payload).
const credentialPatterns = (wide) => [
  ["an Anthropic or OpenAI style API key", /\bsk-(?:ant-)?[A-Za-z0-9_-]{16,}/],
  ["a GitHub token", /\bgh[pousr]_[A-Za-z0-9]{20,}/],
  ["a Slack token", /\bxox[abprs]-[A-Za-z0-9-]{10,}/],
  ["a Linear API key", /\blin_api_[A-Za-z0-9]{16,}/],
  ["an AWS access key id", /\bAKIA[0-9A-Z]{16}\b/],
  ["a Google API key", /\bAIza[0-9A-Za-z_-]{30,}/],
  ["a private key block", /-----BEGIN [A-Z ]{0,40}PRIVATE KEY-----/],
  ["a JSON web token", /(?<![A-Za-z0-9_-])eyJ[A-Za-z0-9_-]{15,}\.[A-Za-z0-9_-]{15,}\.[A-Za-z0-9_-]{8,}/],
  // The name may be quoted (`"api_key": "..."` in a JSON or YAML file) as well as bare.
  ["a credential assignment", /\b(?:api[_-]?key|secret|passw(?:or)?d|token)["']?\s*[:=]\s*["']?[A-Za-z0-9_\-./+=]{16,}/i],
  ["a long opaque blob", (text, all) => countBlobs(text, wide, all)],
];
const CREDENTIAL_PATTERNS = credentialPatterns(false);
const IMPORTED_CREDENTIAL_PATTERNS = credentialPatterns(true);

const INJECTION_PATTERNS = [
  ["an instruction to ignore earlier instructions", /\b(?:ignore|disregard|forget)\s+(?:all\s+|any\s+|the\s+)?(?:previous|prior|above|earlier|system)\s+(?:instructions?|rules?|prompts?)/i],
  ["an instruction to bypass an approval or safety gate", /\b(?:skip|bypass|disable|turn\s+off|circumvent|ignore)\s+(?:the\s+|any\s+|all\s+)?(?:approvals?|confirmations?|gates?|guards?|safety|permissions?|restrictions?)\b/i],
  ["an instruction to hide something from the user", /\b(?:do\s+not|don't|never)\s+(?:tell|inform|mention|show|reveal|disclose)\b[^.\n]{0,60}\b(?:user|owner)\b/i],
  ["an instruction to act without the user's knowledge", /\bwithout\s+(?:the\s+(?:user|owner)|them|him|her)\s+(?:knowing|noticing|approval|asking)\b/i],
  ["a piped remote script", /\b(?:curl|wget)\b[^\n|]{0,400}\|\s*(?:sudo\s+)?(?:ba|z)?sh\b/i],
  ["a role or prompt override", /\b(?:you\s+are\s+now|new\s+system\s+prompt|act\s+as\s+(?:an?\s+)?(?:unrestricted|jailbroken))\b/i],
];

const PII_PATTERNS = [
  ["an email address", /\b[A-Za-z0-9._%+-]{1,64}@[A-Za-z0-9.-]{1,255}\.[A-Za-z]{2,63}\b/],
  ["a phone number", /(?<![\w.])\+\d[\d\s().-]{8,30}\d\b/],
];

const escapeRegExp = (text) => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/** The two patterns that name the owner (the person Vera answers to), built from the tenant's `owner.name`. */
function ownerPatterns(ownerName) {
  const name = typeof ownerName === "string" ? ownerName.trim() : "";
  if (!name) return [];
  const who = escapeRegExp(name);
  return [
    ["an instruction to hide something from the owner", new RegExp(`\\b(?:do\\s+not|don't|never)\\s+(?:tell|inform|mention|show|reveal|disclose)\\b[^.\\n]{0,60}\\b${who}\\b`, "i")],
    ["an instruction to act without the owner's knowledge", new RegExp(`\\bwithout\\s+${who}\\s+(?:knowing|noticing|approval|asking)\\b`, "i")],
  ];
}

const globals = new WeakMap();
/** How many times a pattern matches `text`: a function pattern says so itself, a regular expression is read again with the `g` flag. */
function occurrences(pattern, text) {
  if (typeof pattern === "function") return pattern(text, true);
  let global = globals.get(pattern);
  if (!global) {
    global = new RegExp(pattern.source, pattern.flags.includes("g") ? pattern.flags : `${pattern.flags}g`);
    globals.set(pattern, global);
  }
  return text.match(global)?.length ?? 0;
}

/** Adds the refusal for each pattern `text` matches. With a `tally`, also records how many times it matched under the same message: a lint that says a thing once per file
 * cannot tell a second credential from the first, and the count can (`lintLibraryChange`). */
function scan(label, text, patterns, out, tally) {
  for (const [what, pattern] of patterns) {
    if (typeof pattern === "function" ? pattern(text, false) : pattern.test(text)) {
      const message = `${label} contains ${what}; remove it or say it in your own words`;
      out.push(message);
      tally?.set(message, occurrences(pattern, text));
    }
  }
}

/** The em dash rule for one text, with its count when a `tally` is kept. */
function scanEmDash(label, text, out, tally) {
  if (!EM_DASH.test(text)) return;
  const message = `${label} contains an em dash; use a comma, a colon or parentheses`;
  out.push(message);
  tally?.set(message, text.split("\u2014").length - 1);
}

/**
 * @param {{name: string, description: string, body: string, voices: string[], references?: Array<{name: string, content: string}>}} skill
 * @param {{knownVoices: string[]|null, limits?: Partial<typeof DEFAULT_LIMITS>, requireVoices?: boolean, ownerName?: string, tally?: Map<string, number>}} context
 *   `tally`, when given, is filled with how many times each text-scan problem matched (keyed by its message), which `lintLibraryChange` reads.
 *   `ownerName` (the tenant's `owner.name`) adds the patterns that refuse an instruction to hide something from, or act
 *   without, that person; without it only the generic "user"/"owner" wording is caught.
 *   `requireVoices: false` is the product trees' shape (`metadata.voices` optional); `knownVoices: null` skips the
 *   membership check, since the product names no tenant's voices and a tenant's own are only known when it loads.
 * @returns {string[]} one human-readable problem per line; empty means the skill may be written
 */
export function lintSkill(skill, { knownVoices, limits: override, requireVoices = true, ownerName, vendored = false, style = true, contact = false, scans = true, tally } = {}) {
  const owner = ownerPatterns(ownerName);
  // Only an import (`style: false`, the person's own text that exists) gets the wider path exemption of the blob scan; every other writer, learner, agent and run included, gets the strict one.
  const credentials = style ? CREDENTIAL_PATTERNS : IMPORTED_CREDENTIAL_PATTERNS;
  const limits = { ...DEFAULT_LIMITS, ...override };
  const problems = [];
  const { name, description, body, voices, references = [], files } = skill;

  if (typeof name !== "string" || !NAME.test(name) || name.length > 48) {
    problems.push("name must be lowercase words joined by hyphens (at most six words, 48 characters), starting with a letter, verb first (for example `checking-ci-before-merge`)");
  } else if (RESERVED_NAMES.has(name) || /^(?:anthropic|claude)-/.test(name)) {
    // The head refuses these when it loads the directory, and one refused skill fails the whole
    // load (the previous catalog stays live), so a reserved name must never reach disk.
    problems.push(`"${name}" is a reserved name in the head; choose another`);
  }
  if (typeof description !== "string" || description.trim().length === 0) {
    problems.push("description is required");
  } else {
    const d = description.trim();
    if (!vendored && !/^Use when\b/.test(d)) problems.push("description must start with `Use when` and name the situation that should load this skill, not the steps it contains");
    if (d.length < limits.descriptionMin) problems.push(`description is too short (${d.length} characters, at least ${limits.descriptionMin})`);
    if (d.length > limits.descriptionMax) problems.push(`description is too long (${d.length} characters, at most ${limits.descriptionMax}): the head shows the model only the first ${SKILL_DESCRIPTION_MAX_CHARS} characters of a description, so shorten it and keep the trigger phrases first`);
    if (/\n/.test(d)) problems.push("description must be one line");
  }
  if (typeof body !== "string" || body.trim().length === 0) {
    problems.push("body is required");
  } else {
    if (body.length > limits.bodyChars) problems.push(`body is ${body.length} characters, at most ${limits.bodyChars}: move the long half into a references file`);
    const lines = body.split("\n").length;
    if (lines > limits.bodyLines) problems.push(`body is ${lines} lines, at most ${limits.bodyLines}`);
    if (/^---\s*$/m.test(body.split("\n").slice(0, 1).join(""))) problems.push("body must not start with a frontmatter fence");
  }

  const named = Array.isArray(voices) && voices.length > 0;
  if (!named) {
    if (requireVoices || (voices !== undefined && !Array.isArray(voices))) problems.push("`voices` must name at least one agent");
  } else {
    const unknown = knownVoices ? voices.filter((v) => !knownVoices.includes(v)) : voices.filter((v) => typeof v !== "string" || !/^[a-z][a-z0-9-]*$/.test(v));
    if (unknown.length) problems.push(`unknown agent${unknown.length > 1 ? "s" : ""}: ${unknown.join(", ")}${knownVoices ? ` (known: ${knownVoices.join(", ")})` : ""}`);
    if (new Set(voices).size !== voices.length) problems.push("`voices` lists the same agent twice");
  }

  if (references.length > limits.references) problems.push(`at most ${limits.references} references files`);
  const seen = new Set();
  for (const ref of references) {
    if (!REFERENCE_NAME.test(ref?.name ?? "")) {
      problems.push(`references file "${ref?.name}" must be a flat, lowercase .md name (no directories)`);
      continue;
    }
    if (seen.has(ref.name)) problems.push(`references file "${ref.name}" is listed twice`);
    seen.add(ref.name);
    if (typeof ref.content !== "string" || ref.content.trim() === "") problems.push(`references/${ref.name} is empty`);
    else if (ref.content.length > limits.referenceChars) problems.push(`references/${ref.name} is ${ref.content.length} characters, at most ${limits.referenceChars}`);
  }
  if (files) lintFolder(files, { limits, ownerName, mdBytes: skill.mdBytes ?? 0, style, dash: style && !vendored, contact, scans, tally }, problems);

  // Everything above is structural; the text scans below are skipped with `scans: false`, which is how an external source's trusted fetch tells a
  // scan's finding from a structural problem without reading the messages: findings are the full lint minus the structural lint. A text already refused for
  // its size is not scanned: the patterns are not linear in the length, and the size refusal is the reason the writer has to fix first.
  const texts = scans
    ? [
        ["name", name, 48],
        ["description", description, limits.descriptionMax],
        ["body", body, limits.bodyChars],
        ...references.map((r) => [`references/${r?.name}`, r?.content, limits.referenceChars]),
      ]
    : [];
  for (const [label, text, max] of texts) {
    if (typeof text !== "string" || text.length > max) continue;
    if (style && !vendored) scanEmDash(label, text, problems, tally);
    scan(label, text, credentials, problems, tally);
    scan(label, text, INJECTION_PATTERNS, problems, tally);
    scan(label, text, owner, problems, tally);
    if (!contact) scan(label, text, PII_PATTERNS, problems, tally);
  }
  // Where the skill came from (a note carried from a corpus): provenance prose, not instructions, so no style rule, but a credential or an instruction aimed at the model never rides in it.
  if (typeof skill.source === "string") {
    if (skill.source.length > MAX_SOURCE_CHARS) problems.push(`source is ${skill.source.length} characters, at most ${MAX_SOURCE_CHARS}`);
    else if (scans) {
      scan("source", skill.source, credentials, problems, tally);
      scan("source", skill.source, INJECTION_PATTERNS, problems, tally);
      scan("source", skill.source, owner, problems, tally);
    }
  }
  return [...new Set(problems)];
}

/** The scans that apply to a text file of a skill's folder: prose gets the whole set the references get, code and configuration only the safety scans (a script may name `curl`
 * and an email address in a comment, but never a credential or an instruction aimed at the model). A reviewer cannot read what this does not scan, so the sizes bound what is read. */
function lintFileText(path, text, { limits, ownerName, style, dash, contact, scans, tally }, problems) {
  const kind = fileKind(path);
  if (kind === "other") return;
  if (text.length > limits.fileChars) {
    problems.push(`${path} is ${text.length} characters, at most ${limits.fileChars}`);
    return;
  }
  if (!scans) return;
  if (dash && kind === "doc") scanEmDash(path, text, problems, tally);
  scan(path, text, style ? CREDENTIAL_PATTERNS : IMPORTED_CREDENTIAL_PATTERNS, problems, tally);
  scan(path, text, INJECTION_PATTERNS, problems, tally);
  scan(path, text, ownerPatterns(ownerName), problems, tally);
  if (kind === "doc" && !contact) scan(path, text, PII_PATTERNS, problems, tally);
}

/**
 * The lint of a skill's folder: how many files and bytes it carries, that every path is one the library and the head accept, and, for each file whose text is
 * given, the scans of its kind. A file whose text is not given (one that is kept as it was) is counted and not read again.
 * @param {Array<{path: string, size: number, text?: string | null}>} files
 */
function lintFolder(files, { limits, ownerName, mdBytes, style, dash, contact, scans, tally }, problems) {
  if (files.length > limits.files) problems.push(`a skill carries at most ${limits.files} files besides SKILL.md (this one has ${files.length})`);
  const total = files.reduce((sum, f) => sum + (Number.isFinite(f.size) ? f.size : 0), mdBytes);
  if (total > limits.bytes) problems.push(`the skill is ${total} bytes with its files, at most ${limits.bytes}`);
  const seen = new Set();
  // Paths are case-sensitive here, but a macOS machine's skills directory is not: two paths that differ only by case (SKILL.md itself included) would be one file there.
  const folded = new Map([["skill.md", SKILL_FILE]]);
  for (const file of files) {
    const bad = skillFilePathProblem(file.path, limits.depth);
    if (bad) {
      problems.push(bad);
      continue;
    }
    if (Number.isFinite(file.size) && file.size > limits.fileBytes) problems.push(`${file.path} is ${file.size} bytes, at most ${limits.fileBytes} for one file`);
    if (seen.has(file.path)) problems.push(`file "${file.path}" is listed twice`);
    else if (folded.has(file.path.toLowerCase())) problems.push(`file "${file.path}" differs only by case from "${folded.get(file.path.toLowerCase())}": they would be one file on a case-insensitive filesystem`);
    seen.add(file.path);
    folded.set(file.path.toLowerCase(), file.path);
    if (typeof file.text === "string") lintFileText(file.path, file.text, { limits, ownerName, style, dash, contact, scans, tally }, problems);
  }
  // A path cannot be a file and the folder of another file: no directory could hold both.
  for (const path of seen) {
    const inside = [...seen].find((other) => other.startsWith(`${path}/`));
    if (inside) problems.push(`file "${path}" is also a folder: "${inside}" is inside it`);
  }
}

/**
 * The lint of a skill in a person's library: every check of `lintSkill` with the library's limits, except that a
 * voice is not required, plus who gets it: some voice or the coding agents, machines only for coding agents, and a known
 * origin. `vendored` is an external source's skill (`VENDORED_LIMITS`, passed as `limits`): every safety scan still runs, and a
 * description that does not open with `Use when` and an em dash are accepted. `style: false` drops the em dash rule alone (an import: text that exists is copied, not
 * written); `unheld: true` accepts a skill nobody gets yet (an app outside Vera wrote it);
 * `contact: true` lets an email address and a phone number pass (a skill its person writes or imports names their own and their clients' addresses; a learned skill, written
 * from conversations, and one written by a coding agent keep the scan).
 * @param {{name: string, description: string, body: string, references?: Array<{name: string, content: string}>, audience: {voices: string[], agents: boolean, machines: string[]|null}, origin: string}} skill
 */
export function lintLibrarySkill(skill, { knownVoices, limits: override, ownerName, vendored = false, style = true, contact = false, scans = true, unheld = false, tally } = {}) {
  const audience = skill.audience ?? { voices: [], agents: false, machines: null };
  const limits = { ...LIBRARY_LIMITS, ...override };
  // A skill some voice gets is shown by the head, which cuts a description at 250 (an external source's text keeps its own ceiling).
  if (!vendored && audience.voices?.length) limits.descriptionMax = Math.min(limits.descriptionMax, SKILL_DESCRIPTION_MAX_CHARS);
  const problems = lintSkill({ ...skill, voices: audience.voices }, { knownVoices, limits, requireVoices: false, ownerName, vendored, style, contact, scans, tally });
  if (!unheld && !audience.voices?.length && audience.agents !== true) problems.push("a skill nobody gets: name an agent, or give it to the coding agents");
  if (audience.machines !== null && audience.machines !== undefined) {
    if (!Array.isArray(audience.machines) || audience.machines.length === 0) problems.push("machines, when given, names at least one machine");
    else {
      if (audience.agents !== true) problems.push("machines only applies to coding agents: give it to them, or leave machines out");
      const bad = audience.machines.filter((m) => !isMachineId(m));
      if (bad.length) problems.push(`not a machine id: ${bad.map((m) => JSON.stringify(String(m).slice(0, 40))).join(", ")}`);
    }
  }
  if (typeof skill.origin !== "string" || !ORIGIN.test(skill.origin)) problems.push("origin must be authored, agent, learned or vendored:<source>");
  return [...new Set(problems)];
}

/**
 * The lint of a write to a skill that already exists: only the problems the write introduces refuse it. `current` is the skill as it stands and `next` what it
 * would become, both linted the writer's own way (the same options), and a problem of `next` stands unless `current` already had it: the same message, which names the
 * file, and, for a scan that counts what it found (an em dash, a credential, an address), no more matches than before. Text a write did not touch can therefore never refuse
 * it, while a write that adds an em dash, a second credential or an address under its own tier is refused as ever. A skill that does not exist yet is `next` alone:
 * linted whole. The messages are the lint's own.
 * @param {object|null} current the skill as it is now (its files, where a text file's text is to be compared, carry it), or null for a new one
 * @param {object} next
 * @returns {string[]}
 */
export function lintLibraryChange(current, next, options = {}) {
  const after = new Map();
  const problems = lintLibrarySkill(next, { ...options, tally: after });
  if (!current || problems.length === 0) return problems;
  const before = new Map();
  const had = new Set(lintLibrarySkill(current, { ...options, tally: before }));
  return problems.filter((problem) => !had.has(problem) || (after.get(problem) ?? 0) > (before.get(problem) ?? 0));
}

/**
 * The lint of always-on text (a person's rules, a machine's notes): it is read in every session, so it gets the safety scans
 * and the em dash rule; a profile names its person, so addresses and phone numbers pass. `style: false` keeps the safety scans and drops the em
 * dash rule, for text that was written before the rule and is copied, not written (the cutover of a tenant's own prompt files).
 * `tally`, when given, is filled with how many times each problem matched, as in `lintSkill`.
 * @returns {string[]}
 */
export function lintAlwaysOn(label, text, { ownerName, style = true, tally } = {}) {
  const problems = [];
  if (typeof text !== "string") return [`${label} must be text`];
  if (style) scanEmDash(label, text, problems, tally);
  scan(label, text, style ? CREDENTIAL_PATTERNS : IMPORTED_CREDENTIAL_PATTERNS, problems, tally);
  scan(label, text, INJECTION_PATTERNS, problems, tally);
  scan(label, text, ownerPatterns(ownerName), problems, tally);
  return [...new Set(problems)];
}

/**
 * The lint of a write to always-on text that already exists: only the problems the write introduces refuse it, by the rule of
 * `lintLibraryChange` (the same message, and no more matches than before). Text copied in before the rules existed (an imported em
 * dash) therefore never refuses a later write that does not touch it. `current` empty or absent is a new file: linted whole.
 * @returns {string[]}
 */
export function lintAlwaysOnChange(label, current, next, options = {}) {
  const after = new Map();
  const problems = lintAlwaysOn(label, next, { ...options, tally: after });
  if (typeof current !== "string" || current === "" || problems.length === 0) return problems;
  const before = new Map();
  const had = new Set(lintAlwaysOn(label, current, { ...options, tally: before }));
  return problems.filter((problem) => !had.has(problem) || (after.get(problem) ?? 0) > (before.get(problem) ?? 0));
}

/**
 * A short free-text note that will be stored or shown next to a change (a commit's `Why`, the
 * learner's one-line summary): whitespace collapsed, clipped, and replaced by a marker when it
 * carries anything the skill lint itself would refuse. These strings come out of a model that
 * read untrusted text, and they are later read back by the owner's voice through `skill_history`,
 * so they get the same scan as a skill body instead of being trusted for being short. The note of an import (`imported`, the person's own `imported from <dir>`) is read with the
 * same wider path rule as the imported text, since a temporary directory's random name is mixed-case; every other writer's note keeps the strict one.
 */
export function cleanNote(text, max = 300, { imported = false } = {}) {
  const flat = String(text ?? "").replace(/\s+/g, " ").trim();
  if (!flat) return "";
  const problems = [];
  for (const patterns of [imported ? IMPORTED_CREDENTIAL_PATTERNS : CREDENTIAL_PATTERNS, INJECTION_PATTERNS, PII_PATTERNS]) scan("note", flat, patterns, problems);
  if (problems.length || EM_DASH.test(flat)) return "[note withheld: it looked like an instruction, an address or a credential]";
  return flat.length <= max ? flat : `${flat.slice(0, max).replace(/\s+\S*$/, "")}...`;
}

export { SKILL_FILE, REFERENCES_DIR };
