// LOR-634/636: what a path of `tenant.yaml` means to the Settings service, read from the schema metadata
// (`tenant-fields.mjs`, `tenant-json-schema.mjs`) and from the one table below that says what the head may write.
//
//   - `fieldFor(path)`       the metadata entry of a concrete path (`voices[0].prompt`), with the restart class
//                            and services of the nearest ancestor that sets them.
//   - `classify(paths)`      the broadest restart class of a set of changed paths and the services to restart.
//   - `policyFor(path)`      whether the head may change the path at all, and which capability it takes.
//   - `annotateSchema()`     the JSON Schema a screen is drawn from, every property marked editable or not.
//
// What the head may write is deliberately a short allowlist. A field the table does not name is the operator's: it
// is shown read-only, and a change that touches it is refused whatever the capability. The reasons for the ones left
// out: `id`, `domain`, `deploy`, `harness` and `containerBrowser` decide where and as whom the
// deployment runs; `auth` decides who may sign in; `dispatch`, `skills`, `artifacts`,
// `inbox`, `corpus` and `skillTrees` name paths and commands of the host; `settings` and `features.settings` are
// the service's own switch (turning it off from inside it would lock everyone out). `models` is the head's since LOR-699 (the
// providers, their models, the defaults and the title model), under the rules of `models.mjs`: a provider's key is a credential
// and goes through `credentials.write`.
import { FIELDS, RESTART_CLASSES } from "@assistant/core/tenant-fields.mjs";
import { resolveField, tenantJsonSchema } from "@assistant/core/tenant-json-schema.mjs";

/** The restart classes from the lightest to the broadest. */
export const CLASS_ORDER = RESTART_CLASSES.map((c) => c.id);

/** Capabilities the head's identity must hold (the vocabulary is `packages/core/capabilities.mjs`). */
export const CAPABILITY = {
  read: "settings.read",
  write: "settings.write",
  credentials: "credentials.write",
  users: "users.manage",
  // LOR-770: the three additions, each its own switch of a role (`connector-adds.mjs`); `settings.write` and `browser.use` hold them already.
  addSupported: "connectors.add_supported",
  addCustom: "connectors.add_custom",
  addBrowser: "browsers.add",
  // LOR-940: a repository of one's own (`repos.mjs`, `personal.mjs`); `dispatch.use` holds it.
  addRepo: "repositories.add",
  // LOR-975: name a key a machine may read, grant it, set its value (`secrets.mjs`); reading one is the grant on the key, never this.
  secrets: "secrets.write",
};

// A pattern is written the way `tenant-fields.mjs` writes it; a token is a name, `[]` (any array element) or `*`
// (any key of a record).
const tokens = (pattern) => pattern.replace(/\[\]/g, ".[].").split(".").filter(Boolean);
const PARSED = Object.keys(FIELDS).map((key) => ({ key, tokens: tokens(key) }));

function matches(patternTokens, path) {
  if (patternTokens.length !== path.length) return false;
  return patternTokens.every((t, i) => (t === "[]" ? typeof path[i] === "number" : t === "*" ? typeof path[i] === "string" : t === path[i]));
}

/** The pattern key of `FIELDS` that describes `path` (an array of keys and indexes), or the nearest ancestor's. */
export function patternFor(path) {
  for (let n = path.length; n > 0; n -= 1) {
    const head = path.slice(0, n);
    // The most specific entry wins: a literal name over `*`.
    const hit = PARSED.filter((p) => matches(p.tokens, head)).sort((a, b) => a.tokens.filter((t) => t === "*").length - b.tokens.filter((t) => t === "*").length)[0];
    if (hit) return hit.key;
  }
  return null;
}

/** The merged metadata of the field `path` falls under (label, help, group, restart, services), or null. */
export function fieldFor(path) {
  const pattern = patternFor(path);
  return pattern ? { pattern, ...resolveField(pattern, undefined) } : null;
}

/**
 * The broadest restart class over `paths`, and the union of the services their entries name.
 * A path with no metadata is treated as `render`, the safe middle: it re-renders and recreates everything.
 */
export function classify(paths) {
  let rank = 0;
  const services = new Set();
  const perPath = [];
  for (const path of paths) {
    const field = fieldFor(path);
    const restart = field?.restart ?? "render";
    rank = Math.max(rank, CLASS_ORDER.indexOf(restart));
    for (const unit of field?.services ?? []) services.add(unit);
    perPath.push({ path, restart, pattern: field?.pattern ?? null });
  }
  return { restart: CLASS_ORDER[rank] ?? "live", services: [...services], perPath };
}

// What the head may write. A rule is `[pattern prefix, capability | null]`; the longest matching prefix wins, `null`
// is an explicit refusal, and no match is a refusal too.
const RULES = [
  ["features", CAPABILITY.write],
  ["features.settings", null],
  ["persona.name", CAPABILITY.write],
  ["persona.pronoun", CAPABILITY.write],
  ["persona.description", CAPABILITY.write],
  ["owner", CAPABILITY.write],
  ["welcome", CAPABILITY.write],
  ["footer", CAPABILITY.write],
  ["helpUrl", CAPABILITY.write],
  ["locale", CAPABILITY.write],
  ["brand", CAPABILITY.write],
  ["legal", CAPABILITY.write],
  ["voices", CAPABILITY.write],
  ["servers", CAPABILITY.write],
  ["models", CAPABILITY.write],
  // LOR-835: who uses a key is who holds which role, as `roles` is: `users.manage`, not `settings.write`.
  ["models.providers[].grants", CAPABILITY.users],
  // LOR-706: when the guard tells the administrators (`spend.alerts`); the allowance itself (`spend.perUser`) stays the operator's.
  ["spend.alerts", CAPABILITY.write],
  // LOR-794: the repositories the install clones for the coding agents (`dispatch.repos`). The host they may come from (`dispatch.repoHost`) and the rest of `dispatch` stay the operator's.
  ["dispatch.repos", CAPABILITY.write],
  // LOR-1125: what the coding agent does in an assignment (its models by role, thinking level, memory, standing instructions, skills): read afresh as each run starts. The rest of `dispatch` stays the operator's.
  ["dispatch.agent", CAPABILITY.write],
  // LOR-873: when the memory cleanup runs and how old an experience may get. `memory.loopbackPorts` (a port of the machine) stays the operator's.
  ["memory.cleanup", CAPABILITY.write],
  ["credentials", CAPABILITY.credentials],
  ["secrets", CAPABILITY.secrets],
  ["roles", CAPABILITY.users],
  ["access", CAPABILITY.users],
];
const RULE_TOKENS = RULES.map(([prefix, capability]) => ({ tokens: tokens(prefix), capability }));

/** `{ editable, capability }` for a field pattern (as `patternFor` returns it). */
export function policyOfPattern(pattern) {
  if (!pattern) return { editable: false, capability: null };
  const own = tokens(pattern);
  let best = null;
  for (const rule of RULE_TOKENS) {
    if (rule.tokens.length <= own.length && rule.tokens.every((t, i) => t === own[i]) && (!best || rule.tokens.length > best.tokens.length)) best = rule;
  }
  return best?.capability ? { editable: true, capability: best.capability } : { editable: false, capability: null };
}

/** `{ editable, capability }` for a concrete path. */
export const policyFor = (path) => policyOfPattern(patternFor(path));

/** Every leaf path where two parsed values differ (arrays element by element). */
export function changedPaths(before, after, path = []) {
  const isObj = (v) => v !== null && typeof v === "object" && !Array.isArray(v);
  if (JSON.stringify(before) === JSON.stringify(after)) return [];
  // A top-level block the file does not have yet (`dispatch`, the first time a repository is added) is compared key by key, so what is written inside it is what is judged, not the block.
  if (before === undefined && path.length === 1 && isObj(after)) return Object.keys(after).flatMap((k) => changedPaths(undefined, after[k], [...path, k]));
  if (isObj(before) && isObj(after)) {
    const keys = new Set([...Object.keys(before), ...Object.keys(after)]);
    return [...keys].flatMap((k) => changedPaths(before[k], after[k], [...path, k]));
  }
  if (Array.isArray(before) && Array.isArray(after)) {
    const out = [];
    for (let i = 0; i < Math.max(before.length, after.length); i += 1) out.push(...changedPaths(before[i], after[i], [...path, i]));
    return out;
  }
  return [path];
}

// ---- the schema a screen is drawn from -----------------------------------------------------------------------------

function annotate(node, pattern) {
  if (!node || typeof node !== "object") return node;
  const out = { ...node };
  if (pattern) {
    const policy = policyOfPattern(pattern);
    if (out["x-assistant"]) out["x-assistant"] = { ...out["x-assistant"], editable: policy.editable, capability: policy.capability };
  }
  if (out.properties) {
    out.properties = Object.fromEntries(Object.entries(out.properties).map(([k, v]) => [k, annotate(v, pattern ? `${pattern}.${k}` : k)]));
  }
  if (out.items) out.items = annotate(out.items, `${pattern}[]`);
  if (out.additionalProperties && typeof out.additionalProperties === "object") out.additionalProperties = annotate(out.additionalProperties, `${pattern}.*`);
  if (out.anyOf) out.anyOf = out.anyOf.map((arm) => annotate(arm, pattern));
  return out;
}

/** `tenantJsonSchema()` with `x-assistant.editable` and `x-assistant.capability` on every property that has metadata. */
export function annotateSchema() {
  return annotate(tenantJsonSchema(), "");
}
