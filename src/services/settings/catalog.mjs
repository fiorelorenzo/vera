// The model catalog. One list of every model each configured provider serves, and what the installation does with it:
//
//   enabled     the model is in `models.providers[].models[]` of the tenant file. That list IS the set of models Vera offers: a role's
//               `models`, a voice's `model` and the routing can name only a model of it, so enabling a model is an ordinary, audited,
//               undoable change to the tenant file (the Models area stages it like any edit), and nothing outside the list is ever offered.
//   new         the provider listed it on a refresh after the first one, and nobody enabled or hid it yet. Never offered.
//   available   listed upstream, not enabled.
//   hidden      listed upstream, not enabled, and an administrator said it is of no interest (an embedding model, a speech model).
//   retired     enabled, but the provider that listed it once does not any more. NOT removed: a voice, the routing or a role may still use
//               it, so it stays in the tenant file and is flagged here, with what uses it, until an administrator moves those to another
//               model. The flag clears by itself when the provider lists the model again (a signed-out account shrinks a plan's list).
//   unlisted    enabled, and the provider never listed it (a hand-typed alias, a provider with no list to read): informational.
//
// What a refresh READS lives here, in a file of the service's own scratch folder (`model-catalog.json`), not in `tenant.yaml`: it is an
// observation made by a timer, many times a year and with no author, and writing it into the git-backed tenant file would put a commit in
// the history and a new revision under every administrator's open edit each time. What an administrator DECIDES (enabled, given to a role,
// a voice's default) stays in `tenant.yaml`, through the change flow.
//
// The file: `{ [providerId]: { checkedAt, ok, code?, baselineAt?, models: { [id]: { label?, firstSeenAt, lastSeenAt, goneAt?, new?, hidden? } } } }`.
// The first refresh that works is the baseline: everything it lists is `available`, and only what shows up later is `new`. A refresh that
// fails, or answers with no model at all, changes nothing but its own outcome: a provider having a bad hour never retires a model.
import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { ChangeError } from "./changes.mjs";

/** The kinds whose model list the service can read: a key and the provider's own list endpoint, or the subscription proxy's. */
export const LISTABLE_KINDS = ["anthropic", "openai", "google", "openai-compatible", "subscription"];

export const DAY_MS = 24 * 60 * 60 * 1000;

class Mutex {
  #tail = Promise.resolve();
  run(fn) {
    const result = this.#tail.then(fn, fn);
    this.#tail = result.catch(() => {});
    return result;
  }
}

const isObject = (value) => value !== null && typeof value === "object" && !Array.isArray(value);

/**
 * What a refresh changes: the provider's record after `result` (an answer of the lister: `{ ok: true, models }` or `{ ok: false, code }`),
 * plus the ids it added and the ids that went. `keep` is the set of ids an administrator enabled: only those keep the record of a model
 * that is gone (it is how retired is known); a gone model nobody enabled leaves no trace.
 * @param {object|undefined} prev
 * @param {{ ok: boolean, code?: string, models?: Array<{ id: string, label?: string }> }} result
 * @param {string} at ISO time
 * @param {Set<string>} keep
 * @returns {{ record: object, added: string[], gone: string[] }}
 */
export function reconcile(prev, result, at, keep = new Set()) {
  const was = isObject(prev?.models) ? prev.models : {};
  const failed = (code) => ({ record: { ...(prev ?? {}), models: was, checkedAt: at, ok: false, code }, added: [], gone: [] });
  if (!result.ok) return failed(result.code ?? "failed");
  const listed = result.models ?? [];
  // A list with nothing in it is a provider (or a proxy with every account signed out) failing, not every model going: it records no baseline and retires nothing.
  if (listed.length === 0) return failed("empty");
  const baseline = prev?.baselineAt !== undefined;
  const models = {};
  const added = [];
  for (const model of listed) {
    const before = was[model.id];
    const label = model.label ?? before?.label;
    models[model.id] = {
      ...(label === undefined ? {} : { label }),
      firstSeenAt: before?.firstSeenAt ?? at,
      lastSeenAt: at,
      ...(before === undefined ? (baseline && !keep.has(model.id) ? { new: true } : {}) : { ...(before.new && !keep.has(model.id) ? { new: true } : {}), ...(before.hidden ? { hidden: true } : {}) }),
    };
    if (before === undefined && baseline && !keep.has(model.id)) added.push(model.id);
  }
  const gone = [];
  for (const [id, entry] of Object.entries(was)) {
    if (Object.hasOwn(models, id) || !keep.has(id)) continue;
    models[id] = { ...entry, goneAt: entry.goneAt ?? at };
    if (entry.goneAt === undefined) gone.push(id);
  }
  return { record: { checkedAt: at, ok: true, baselineAt: prev?.baselineAt ?? at, models }, added, gone };
}

/** Where the tenant file uses a model: `[{ kind: "voice", id, label }, { kind: "routing", name }, { kind: "service", id }]`, what a retired model's warning names. */
export function usesOfRef(tenant, ref) {
  const uses = [];
  for (const voice of tenant.voices ?? []) if (voice.model === ref) uses.push({ kind: "voice", id: String(voice.id), label: String(voice.label ?? voice.id) });
  for (const [name, value] of Object.entries(tenant.models?.routing ?? {})) if (value === ref) uses.push({ kind: "routing", name });
  for (const [id, service] of Object.entries(tenant.models?.services ?? {})) if (service?.model === ref) uses.push({ kind: "service", id });
  return uses;
}

/** Who is given a model: `[{ kind: "role", name }, { kind: "member" }]` (the built-in member role, for everyone in no role). An administrator has every model and is not listed. */
export function givenTo(tenant, ref) {
  const out = [];
  for (const role of tenant.roles ?? []) if (!role.admin && (role.models ?? []).includes(ref)) out.push({ kind: "role", name: String(role.name) });
  if ((tenant.access?.member?.models ?? []).includes(ref)) out.push({ kind: "member" });
  return out;
}

const byId = (a, b) => a.id.localeCompare(b.id);

/**
 * The catalog as the Models area draws it, from the tenant and the file's records. Per provider, in provider order:
 * `{ id, label, kind, listable, checkedAt, ok, code?, counts, models }`; per model `{ id, label, enabled, upstream, new, hidden,
 * retired, goneAt?, uses, givenTo }` where `upstream` is `listed`, `gone`, `unlisted` (enabled, never listed) or `unknown` (no
 * successful refresh yet). Enabled models first, in the tenant's order, then new ones, the rest, and the hidden last. `retired` repeats
 * the enabled models the provider no longer lists with what uses them: the warning.
 */
export function catalogView(tenant, records) {
  const retired = [];
  const providers = (tenant.models?.providers ?? []).map((provider) => {
    const record = isObject(records?.[provider.id]) ? records[provider.id] : undefined;
    const seen = isObject(record?.models) ? record.models : {};
    const listable = LISTABLE_KINDS.includes(provider.kind) && (provider.kind !== "subscription" || tenant.features?.subscriptionProxy === true);
    const enabledIds = new Set(provider.models.map((model) => model.id));
    const enabled = provider.models.map((model) => {
      const ref = `${provider.id}/${model.id}`;
      const entry = seen[model.id];
      const upstream = entry === undefined ? (record?.baselineAt === undefined ? "unknown" : "unlisted") : entry.goneAt === undefined ? "listed" : "gone";
      const row = { id: model.id, label: model.label, enabled: true, upstream, new: false, hidden: false, retired: upstream === "gone", ...(entry?.goneAt ? { goneAt: entry.goneAt } : {}), uses: usesOfRef(tenant, ref), givenTo: givenTo(tenant, ref) };
      if (row.retired) retired.push({ provider: provider.id, id: model.id, ref, label: model.label, goneAt: entry.goneAt, uses: row.uses });
      return row;
    });
    const rest = Object.entries(seen)
      .filter(([id, entry]) => !enabledIds.has(id) && entry.goneAt === undefined)
      .map(([id, entry]) => ({ id, label: entry.label ?? id, enabled: false, upstream: "listed", new: entry.new === true && entry.hidden !== true, hidden: entry.hidden === true, retired: false, uses: [], givenTo: [] }))
      .sort(byId);
    const models = [...enabled, ...rest.filter((row) => row.new), ...rest.filter((row) => !row.new && !row.hidden), ...rest.filter((row) => row.hidden)];
    return {
      id: provider.id,
      label: provider.label,
      kind: provider.kind,
      listable,
      checkedAt: record?.checkedAt ?? null,
      ok: record === undefined ? null : record.ok === true,
      ...(record?.ok === false ? { code: String(record.code ?? "failed") } : {}),
      counts: { enabled: enabled.length, new: rest.filter((row) => row.new).length, available: rest.filter((row) => !row.new && !row.hidden).length, hidden: rest.filter((row) => row.hidden).length, retired: enabled.filter((row) => row.retired).length },
      models,
    };
  });
  return { providers, retired };
}

/**
 * @param {{
 *   file: string,
 *   tenantNow: () => Promise<object|null>,
 *   listProvider: (tenant: object, provider: object) => Promise<{ ok: boolean, code?: string, models?: Array<{id: string, label?: string}> }>,
 *   now?: () => Date,
 *   log?: (line: object) => void,
 * }} options `listProvider` is how a provider's list is read (`settings.mjs`: the key from the vault, the provider's own list endpoint, or the proxy's).
 */
export function createCatalog({ file, tenantNow, listProvider, now = () => new Date(), log = () => {} }) {
  const lock = new Mutex();
  let timer = null;

  const load = () => {
    try {
      const parsed = JSON.parse(readFileSync(file, "utf8"));
      return isObject(parsed) ? parsed : {};
    } catch {
      return {};
    }
  };
  const save = (all) => {
    mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
    const tmp = `${file}.${process.pid}.tmp`;
    writeFileSync(tmp, `${JSON.stringify(all)}\n`, { mode: 0o600 });
    renameSync(tmp, file);
  };

  const listable = (tenant, provider) => LISTABLE_KINDS.includes(provider.kind) && (provider.kind !== "subscription" || tenant.features?.subscriptionProxy === true);

  /** The catalog of `tenant` (records of a provider taken out of the configuration are ignored). */
  const view = (tenant) => catalogView(tenant, load());

  /**
   * Reads the list of every listable provider (or of `only`) and records what is new or gone. One provider failing does not stop the
   * others. Returns `{ providers: [{ id, ok, code?, listed?, added, gone }] }`; the ids are model ids, never a key or a provider's own text.
   */
  async function refresh({ only } = {}) {
    const tenant = await tenantNow();
    if (tenant === null) throw new ChangeError("the current configuration does not load, so there is nothing to refresh", { code: "broken", status: 409 });
    const providers = tenant.models?.providers ?? [];
    if (only !== undefined && !providers.some((provider) => provider.id === only)) throw new ChangeError("there is no provider with that id", { code: "not_found", status: 404 });
    const out = [];
    for (const provider of providers) {
      if (only !== undefined && provider.id !== only) continue;
      if (!listable(tenant, provider)) {
        out.push({ id: provider.id, ok: false, code: "not_listable", added: [], gone: [] });
        continue;
      }
      let result;
      try {
        result = await listProvider(tenant, provider);
      } catch (err) {
        log({ level: "warn", msg: "a provider's model list could not be read", provider: provider.id, error: String(err?.message ?? err).slice(0, 200) });
        result = { ok: false, code: "failed" };
      }
      const done = await lock.run(async () => {
        const all = load();
        const keep = new Set(provider.models.map((model) => model.id));
        const { record, added, gone } = reconcile(all[provider.id], result, now().toISOString(), keep);
        all[provider.id] = record;
        save(all);
        return { ok: record.ok, ...(record.ok ? { listed: result.models.length } : { code: record.code }), added, gone };
      });
      out.push({ id: provider.id, ...done });
    }
    return { providers: out };
  }

  /**
   * What an administrator does with the models nobody enabled: `hide` (of no interest: out of the way and out of "new"), `show` (back),
   * `seen` (clears "new" without hiding). `models` are ids the provider listed.
   */
  async function act({ action, provider, models }) {
    if (!["hide", "show", "seen"].includes(action)) throw new ChangeError("the action is hide, show or seen", { code: "invalid", status: 422 });
    if (typeof provider !== "string") throw new ChangeError("send the provider's id as `provider`", { code: "invalid", status: 422 });
    if (!Array.isArray(models) || models.length === 0 || models.length > MAX_ACT || models.some((id) => typeof id !== "string")) throw new ChangeError(`send between 1 and ${MAX_ACT} model ids as \`models\``, { code: "invalid", status: 422 });
    const tenant = await tenantNow();
    if (tenant === null) throw new ChangeError("the current configuration does not load", { code: "broken", status: 409 });
    if (!(tenant.models?.providers ?? []).some((entry) => entry.id === provider)) throw new ChangeError("there is no provider with that id", { code: "not_found", status: 404 });
    return lock.run(async () => {
      const all = load();
      const entries = all[provider]?.models ?? {};
      let changed = 0;
      for (const id of models) {
        const entry = entries[id];
        if (entry === undefined || entry.goneAt !== undefined) continue;
        if (action === "hide") {
          delete entry.new;
          entry.hidden = true;
        } else if (action === "show") delete entry.hidden;
        else delete entry.new;
        changed += 1;
      }
      if (changed > 0) save(all);
      return { changed };
    });
  }

  /** Whether any listable provider was never read, or not within `maxAgeMs`. */
  async function due(maxAgeMs = DAY_MS) {
    const tenant = await tenantNow();
    if (tenant === null) return false;
    const all = load();
    const at = now().getTime();
    return (tenant.models?.providers ?? []).some((provider) => {
      if (!listable(tenant, provider)) return false;
      const checked = Date.parse(all[provider.id]?.checkedAt ?? "");
      return !Number.isFinite(checked) || at - checked >= maxAgeMs;
    });
  }

  /**
   * The schedule: now, then every `tickMs`, a refresh of every provider that was not read within `maxAgeMs` (a day), so a provider added
   * in the middle of the day is read within the hour. `onRefresh` hears each run that found something new or gone or failed.
   * @returns {() => void} stops it
   */
  function start({ tickMs = 60 * 60_000, maxAgeMs = DAY_MS, onRefresh = () => {} } = {}) {
    // A tick that comes while a read is still running is skipped: the read is recorded only when it ends, so the
    // provider would still look due and be read a second time.
    let running = false;
    const tick = async () => {
      if (running) return;
      running = true;
      try {
        if (!(await due(maxAgeMs))) return;
        const result = await refresh();
        if (result.providers.some((p) => p.added.length > 0 || p.gone.length > 0 || (!p.ok && p.code !== "not_listable"))) onRefresh(result);
      } catch (err) {
        log({ level: "warn", msg: "the scheduled model refresh failed", error: String(err?.message ?? err).slice(0, 200) });
      } finally {
        running = false;
      }
    };
    tick();
    timer = setInterval(tick, tickMs);
    timer.unref?.();
    return stop;
  }
  function stop() {
    clearInterval(timer);
    timer = null;
  }

  return { view, refresh, act, due, start, stop };
}

const MAX_ACT = 200;
