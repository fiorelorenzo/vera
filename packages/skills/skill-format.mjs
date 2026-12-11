// The on-disk shape of one skill, and the two functions every other module uses to read and write it.
//
//   <dir>/<name>/SKILL.md            frontmatter (name, description, metadata.voices) + body
//   <dir>/<name>/references/<f>.md   optional long-form files the body points to
//
// The frontmatter is deliberately the three keys LibreChat's deployment-skill loader already
// understands: `name`, `description`, and the recognised `metadata` object, which carries the one
// piece of this system's own state, `voices` (which voices may see the skill). An unrecognised
// top-level key would load with a warning; a recognised one loads clean, which is why the scope
// lives under `metadata` and not beside `name`.
import YAML from "yaml";

export { deploymentSkillId } from "@assistant/core/skills-scope.mjs";

export const SKILL_FILE = "SKILL.md";
export const REFERENCES_DIR = "references";

/**
 * Splits a SKILL.md into its frontmatter object and body. Returns `{ error }` rather than
 * throwing: the caller decides whether a malformed file is a lint problem (a write) or an
 * entry to skip and report (a read of a hand-edited repo).
 */
export function parseSkillMd(text, { lenient = false } = {}) {
  const source = String(text ?? "").replace(/\r\n/g, "\n");
  if (!source.startsWith("---\n")) return { error: "SKILL.md must start with a --- frontmatter block" };
  const end = source.indexOf("\n---\n", 4);
  const closesAtEof = end === -1 && source.endsWith("\n---");
  if (end === -1 && !closesAtEof) return { error: "the frontmatter block is not closed with ---" };
  const raw = source.slice(4, end === -1 ? source.length - 4 : end);
  let frontmatter;
  let readLeniently = false;
  try {
    frontmatter = YAML.parse(raw);
  } catch (err) {
    // `lenient`: read as omp, Claude Code and Codex do, a value being the rest of its line (a description with `: ` in it is not a YAML mapping).
    if (!lenient) return { error: `the frontmatter is not valid YAML (${String(err.message).split("\n")[0]})` };
    frontmatter = lenientFrontmatter(raw);
    readLeniently = true;
  }
  if (!frontmatter || typeof frontmatter !== "object" || Array.isArray(frontmatter)) {
    return { error: "the frontmatter must be a YAML mapping" };
  }
  const body = end === -1 ? "" : source.slice(end + 5);
  return { frontmatter, body: body.replace(/^\n+/, "").replace(/\s+$/, ""), ...(readLeniently ? { lenient: true } : {}) };
}

const unquoted = (value) => {
  const v = value.trim();
  return v.length >= 2 && (v[0] === '"' || v[0] === "'") && v.at(-1) === v[0] ? v.slice(1, -1) : v;
};

/**
 * The frontmatter as a lenient reader sees it: the top-level scalars (`name`, `description`, any other `key: value`) and the keys indented under `metadata:`, each value being
 * the rest of its line with the more-indented lines that follow it folded in with single spaces (a `|` block keeps its newlines). Nothing else of YAML is understood.
 * @returns {Record<string, unknown>}
 */
function lenientFrontmatter(raw) {
  const out = {};
  const meta = {};
  let target = null; // the object a value goes to
  let current = null; // [object, key] of the value being continued
  let blockStyle = null; // "|" when the value being continued keeps its newlines
  let childIndent = null;
  for (const line of raw.split("\n")) {
    if (line.trim() === "" || /^\s*#/.test(line)) continue;
    const indent = /^ */.exec(line)[0].length;
    const key = /^([A-Za-z0-9_.-]+):(?:\s+(.*))?$/.exec(line.trim());
    if (indent === 0) {
      if (!key) continue;
      current = null;
      if (key[1] === "metadata" && !(key[2] ?? "").trim()) {
        target = meta;
        childIndent = null;
        out.metadata = meta;
        continue;
      }
      target = null;
      blockStyle = /^[|>][+-]?$/.test((key[2] ?? "").trim()) ? (key[2].trim()[0] === "|" ? "|" : null) : null;
      out[key[1]] = blockStyle || /^[|>][+-]?$/.test((key[2] ?? "").trim()) ? "" : unquoted(key[2] ?? "");
      current = [out, key[1]];
      continue;
    }
    if (target === meta) {
      childIndent ??= indent;
      if (indent === childIndent && key) {
        blockStyle = /^[|>][+-]?$/.test((key[2] ?? "").trim()) ? (key[2].trim()[0] === "|" ? "|" : null) : null;
        meta[key[1]] = /^[|>][+-]?$/.test((key[2] ?? "").trim()) ? "" : unquoted(key[2] ?? "");
        current = [meta, key[1]];
        continue;
      }
    }
    if (current) {
      const [obj, name] = current;
      const piece = line.trim();
      obj[name] = typeof obj[name] === "string" && obj[name] ? `${obj[name]}${blockStyle ? "\n" : " "}${piece}` : piece;
    }
  }
  return out;
}

/** Renders a skill back to SKILL.md. Key order is fixed so a re-write of unchanged content is a
 * byte-identical file and git records no change. */
export function renderSkillMd({ name, description, voices, body }) {
  const head = YAML.stringify({ name, description, metadata: { voices } }, { lineWidth: 0 }).trimEnd();
  return `---\n${head}\n---\n\n${String(body ?? "").trim()}\n`;
}

/**
 * Renders a team skill (LOR-707): no voices, since an administrator wrote it for every voice. `metadata.audience` says so. `metadata.agents:
 * true` (LOR-923) means the person's coding agents get it too; off is the absence of the key, so a file written before it is unchanged.
 */
export function renderTeamSkillMd({ name, description, body, agents }) {
  const metadata = { audience: "team", ...(agents === true ? { agents: true } : {}) };
  const head = YAML.stringify({ name, description, metadata }, { lineWidth: 0 }).trimEnd();
  return `---\n${head}\n---\n\n${String(body ?? "").trim()}\n`;
}

/**
 * Renders a skill of a person's library (LOR-919). `metadata` says who gets it: `voices` (the head's voices that list it),
 * `agents` (the person's coding agents), `machines` (only these machines; left out of the file when every machine gets it),
 * then where it came from: `origin` (`authored`, `agent`, `learned`, `vendored:<source>`) and an optional free-text `source`.
 * Key order is fixed, so rewriting unchanged content is a byte-identical file.
 */
export function renderLibrarySkillMd({ name, description, body, audience, origin, source }) {
  const metadata = { voices: audience?.voices ?? [], agents: audience?.agents === true };
  if (Array.isArray(audience?.machines)) metadata.machines = audience.machines;
  metadata.origin = origin;
  if (typeof source === "string" && source.trim()) metadata.source = source.trim();
  const head = YAML.stringify({ name, description, metadata }, { lineWidth: 0 }).trimEnd();
  return `---\n${head}\n---\n\n${String(body ?? "").trim()}\n`;
}

/** A SKILL.md parsed into the fields this system reads, or `{ error }`. */
export function readSkillMd(text) {
  const parsed = parseSkillMd(text);
  if (parsed.error) return parsed;
  const { frontmatter, body } = parsed;
  const meta = frontmatter.metadata ?? {};
  const voices = Array.isArray(meta.voices) ? meta.voices.filter((v) => typeof v === "string") : [];
  return {
    name: typeof frontmatter.name === "string" ? frontmatter.name : "",
    description: typeof frontmatter.description === "string" ? frontmatter.description : "",
    voices,
    // Who gets it, for a library skill (LOR-919). A learned skill's file has only `voices`, so it reads as voices only.
    audience: {
      voices,
      agents: meta.agents === true,
      machines: Array.isArray(meta.machines) ? meta.machines.filter((m) => typeof m === "string") : null,
    },
    origin: typeof meta.origin === "string" ? meta.origin : null,
    source: typeof meta.source === "string" ? meta.source : null,
    body,
    extraKeys: Object.keys(frontmatter).filter((k) => !["name", "description", "metadata"].includes(k)),
    extraMetadataKeys: Object.keys(meta).filter((k) => k !== "voices"),
  };
}
