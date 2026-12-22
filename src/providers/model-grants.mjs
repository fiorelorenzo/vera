// Who may use an account or a key, with which models: the one shape both kinds of account share. A GRANT is `{ who, models }`:
//
//   who     a person's email (lowercase), `role:<name>` (every member of a declared role, or `role:member` for everyone in no declared role)
//           or `service:<id>` (an internal service that holds accounts like a person does, `ACCOUNT_SERVICE_IDS`)
//   models  `["*"]` (every model of the account) or the ids of the models granted: ids as the provider lists them (`claude-opus-5`),
//           never `<provider id>/<model id>` references, since an account belongs to one provider (a plan account's service) and a key IS one
//
// A plan account keeps its grants in the proxy's credential note (`subscription-proxy.mjs`, `poolNote`); an API key (a `models.providers[]`
// entry) keeps them in `models.providers[].grants` of the tenant file. Both are read through `normalizeGrants`, which also reads the
// shorthand of the first pool notes: a bare email stands for `{ who, models: ["*"] }`, which is how a note from before grants was
// always read ("these people, every model"). Pure: no I/O, no tenant (`model-access.mjs` is the one that decides whose a grant is).
import { SERVICE_HOLDER_PREFIX, RETIRED_HOLDERS } from "./model-providers.mjs";

/** In a grant's `models`: every model of the account. */
export const ALL_MODELS = "*";
export const ROLE_WHO_PREFIX = "role:";
/** The longest name an administrator gives an account. */
export const MAX_ACCOUNT_NAME = 80;

const EMAIL = /^[^\s@]{1,64}@[^\s@]{1,190}$/;
const MAX_ROLE_NAME = 64;
const MAX_MODEL_ID = 200;

export const roleWho = (name) => `${ROLE_WHO_PREFIX}${name}`;

/** `"role"`, `"service"` or `"person"`: what a `who` names (it must already be normalized). */
export const whoKind = (who) => (who.startsWith(ROLE_WHO_PREFIX) ? "role" : who.startsWith(SERVICE_HOLDER_PREFIX) ? "service" : "person");

/** The role name of a `role:<name>` who. */
export const roleNameOf = (who) => who.slice(ROLE_WHO_PREFIX.length);

/**
 * A `who` as it is stored, or `null` when it names nobody: an email lowercased, `role:<name>` with the name as written (trimmed), `service:<id>`
 * lowercased. Whether the role or the service exists is the caller's to check.
 */
export function normalizeWho(value) {
  if (typeof value !== "string") return null;
  const text = value.trim();
  if (text.toLowerCase().startsWith(ROLE_WHO_PREFIX)) {
    const name = text.slice(ROLE_WHO_PREFIX.length).trim();
    return name !== "" && name.length <= MAX_ROLE_NAME ? roleWho(name) : null;
  }
  const lower = text.toLowerCase();
  if (lower.startsWith(SERVICE_HOLDER_PREFIX)) return lower.length > SERVICE_HOLDER_PREFIX.length ? lower : null;
  return EMAIL.test(lower) ? lower : null;
}

/** A grant's models as stored: `["*"]` when it says every model (or says nothing), else the distinct ids in the order given. */
export function normalizeModels(value) {
  if (value === undefined || value === null) return [ALL_MODELS];
  const list = typeof value === "string" ? [value] : Array.isArray(value) ? value : [];
  if (list.includes(ALL_MODELS)) return [ALL_MODELS];
  return [...new Set(list.filter((id) => typeof id === "string" && id !== "" && id.length <= MAX_MODEL_ID))];
}

/**
 * `[{ who, models }]` from what a note, a tenant file or a request holds: each entry a bare `who` string (every model), `{ who, models }`
 * or the note's `{ w, m }`. An entry that names nobody, or a subset naming no model, is dropped (a grant that gives nothing is no grant);
 * two entries for one `who` are one grant with the union of their models. The order of first appearance is kept.
 */
export function normalizeGrants(list) {
  const byWho = new Map();
  for (const entry of Array.isArray(list) ? list : []) {
    const object = entry !== null && typeof entry === "object" && !Array.isArray(entry);
    const who = normalizeWho(object ? (entry.who ?? entry.w) : entry);
    if (who === null || RETIRED_HOLDERS.includes(who)) continue;
    const models = normalizeModels(object ? (entry.models ?? entry.m) : undefined);
    if (models.length === 0) continue;
    const held = byWho.get(who);
    if (held === undefined) byWho.set(who, models);
    else byWho.set(who, held.includes(ALL_MODELS) || models.includes(ALL_MODELS) ? [ALL_MODELS] : [...new Set([...held, ...models])]);
  }
  return [...byWho].map(([who, models]) => ({ who, models }));
}

/** The note's `g` for these grants: a bare `who` for every model (what the first pool notes held), `{ w, m }` for a subset. */
export const grantsToNote = (grants) => normalizeGrants(grants).map(({ who, models }) => (models.includes(ALL_MODELS) ? who : { w: who, m: models }));

/** Whether a grant's models are every model. */
export const isAll = (models) => models.includes(ALL_MODELS);
