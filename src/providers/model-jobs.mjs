// Every job that calls a model, and the model each one runs on: what the tenant file says, else a default worked out from the providers the installation
// has. Pure: no I/O, and it reads a parsed tenant or the raw document of one. The loader writes the defaults into the tenant it returns
// (`applyModelDefaults`), so every reader sees a model; the Settings service hands the same list to the head (`modelJobs`).
//
// A default is always a model some provider lists. It comes from the provider the chat runs on, and from the next provider in the file's order only when
// that one cannot do the job (research needs a search tool of its own, memory a provider Hindsight speaks to). Under `models.residency: eu` every listed
// provider already keeps the prompts in the EU (`residency.mjs`), so nothing here widens it.
import { HELPERS } from "../tenant/helpers.mjs";
import { NATIVE_SEARCH_KINDS, splitModelRef, supportsEffort } from "./model-providers.mjs";

// How a family's name places a model among its provider's: the small ones, the middle ones, and everything else (the full models). Only the words the
// makers themselves put in a model id; a model that carries none of them counts as a full one.
const SMALL = /(^|[^a-z])(haiku|nano|lite|small|tiny)([^a-z]|$)/i;
const MIDDLE = /(^|[^a-z])(sonnet|mini|flash|medium)([^a-z]|$)/i;
/** Variants that are not the general model of their version: asked for by name, not picked for a person. */
const VARIANT = /(^|[^a-z])(pro|codex|preview|exp)([^a-z]|$)/i;

const tierOf = (id) => (SMALL.test(id) ? 1 : MIDDLE.test(id) ? 2 : 3);

/** The version in a model id as numbers: `claude-opus-4-1-20250805` is `[4, 1]`, `gpt-4o` is `[4]`. Dates and a Bedrock `-v1:0` are not versions. */
function versionOf(id) {
  const bare = id.replace(/-v\d+(:\d+)?$/, "").replace(/\d{4}-\d{2}-\d{2}/g, "");
  return (bare.match(/\d+/g) ?? []).filter((n) => n.length < 4).map(Number);
}

function newerFirst(a, b) {
  for (let i = 0; i < Math.max(a.length, b.length); i += 1) {
    const by = (b[i] ?? 0) - (a[i] ?? 0);
    if (by !== 0) return by;
  }
  return 0;
}

/** Gemini's `pro` is the general model of its line, not a variant of another. */
const variantOf = (id) => (VARIANT.test(id) && !/^gemini/i.test(id) ? 1 : 0);

/** What a model costs per million output tokens, when the file says; `null` otherwise. */
const priceOf = (model) => (typeof model.price?.output === "number" ? model.price.output : null);

/**
 * The models of one provider, best first for `want`:
 *   strong   the chat voice: the full model, newest first;
 *   fast     delegated work: the best one below the strongest, when there is one;
 *   capable  research, the learner, memory: the middle one, else the strongest (never the small one while a full one is listed);
 *   cheap    titles, cards, quick prompts: the smallest, cheapest first where the file prices them.
 */
function pick(models, want) {
  const list = models.filter((model) => typeof model?.id === "string");
  if (list.length === 0) return null;
  const tiers = list.map((model) => tierOf(model.id));
  const top = Math.max(...tiers);
  let tier;
  if (want === "strong") tier = top;
  else if (want === "cheap") tier = Math.min(...tiers);
  else {
    const below = tiers.filter((t) => t < top && (want === "fast" || t === 2));
    tier = below.length > 0 ? Math.max(...below) : top;
  }
  const direction = want === "cheap" ? 1 : -1;
  return list
    .filter((model) => tierOf(model.id) === tier)
    .sort((a, b) => {
      const [pa, pb] = [priceOf(a), priceOf(b)];
      const byPrice = pa === null || pb === null ? 0 : (pa - pb) * direction;
      const byVersion = newerFirst(versionOf(a.id), versionOf(b.id));
      const byVariant = variantOf(a.id) - variantOf(b.id);
      // The cheapest job takes the price over the version; every other takes the newest and lets the price break a tie.
      return want === "cheap" ? byPrice || byVersion || byVariant : byVersion || byVariant || byPrice;
    })[0].id;
}

const providersOf = (doc) => (Array.isArray(doc?.models?.providers) ? doc.models.providers : []);
const providerIdOf = (ref) => splitModelRef(ref)?.providerId;

/**
 * Every listed model as a reference, strongest first: by the family word, then the models of `ownProvider` before the others, then by
 * version within a provider. What a person who may not use a job's model is given instead is the first of these they may.
 */
export function strongestFirst(doc, ownProvider) {
  return providersOf(doc)
    .flatMap((provider, at) => (provider.models ?? []).map((model) => ({ ref: `${provider.id}/${model.id}`, id: model.id, at: provider.id === ownProvider ? -1 : at })))
    .sort((a, b) => tierOf(b.id) - tierOf(a.id) || a.at - b.at || newerFirst(versionOf(a.id), versionOf(b.id)) || variantOf(a.id) - variantOf(b.id))
    .map((model) => model.ref);
}

/** The first model for `want` from the chat's provider, else from the next provider in the file's order that can do the job; `null` when none can. */
function defaultRef(doc, chatProvider, want, fits = () => true) {
  const providers = providersOf(doc);
  const ordered = [...providers.filter((p) => p.id === chatProvider), ...providers.filter((p) => p.id !== chatProvider)];
  for (const provider of ordered) {
    const model = pick((provider.models ?? []).filter((m) => fits(provider, m)), want);
    if (model !== null) return `${provider.id}/${model}`;
  }
  return null;
}

/** Research runs on a search tool of the provider's own, which an endpoint in front of its key (`baseURL`) may not carry: never a default there. */
const canSearch = (provider) => NATIVE_SEARCH_KINDS.includes(provider.kind) && provider.baseURL === undefined;
/** The learner is a call of a service: no service can call Vertex (`provider-client.mjs`). */
const canCall = (provider) => provider.kind !== "vertex";
/** Hindsight extracts through the same clients, and on Bedrock speaks Anthropic Messages only (`hindsight-compose.mjs`). */
const canRemember = (provider, model) => provider.kind !== "vertex" && (provider.kind !== "bedrock" || /(^|\.)anthropic\./.test(model.id));

/** The ids of the voices some voice delegates to. The voice a new chat opens on is never one, whoever lists it. */
function delegatedIds(voices) {
  const children = new Set(voices.flatMap((voice) => voice?.subagents?.childVoices ?? []));
  for (const voice of voices) if (voice?.softDefault) children.delete(voice.id);
  return children;
}

/** The head's locale keys a job is named and explained with. */
const key = (name) => `com_tenant_settings_${name}`;

/**
 * One entry per job, which is one row of Settings, Models and accounts: a new kind of work is a new entry here, and the table draws it from these
 * fields alone. `{ id, kind, group, help, path, chosen, fallback }`, a `name` for a job and a `voice` for a voice (named by the voice itself).
 * `path` is where the file names the model, `chosen` what it names there (undefined when it names none), `fallback` what Vera picks instead (null
 * when no listed model can do the job). The model that runs is `chosen ?? fallback`.
 *
 *   group      the table's captions: `answer` (who answers), `behind` (behind a chat), `alone` (by itself).
 *   kind       `chat` (a voice talked to), `delegated` (a voice another one hands work to; `direct` is what it answers with when talked to),
 *              else the job's own id.
 *   name, help, note, stops   locale keys: the row's name and line of help, a line under its picker, and what stops while no account is given to it.
 *   pays       `person` where the person whose chat it is pays whatever the provider; else the provider's key pays, and on a plan the person
 *              does, unless `holder` names the service whose given accounts do.
 *   holder     the service that holds plan accounts for the job (`service:<holder>`).
 *   kinds      the provider kinds whose models it may be given; all when absent.
 *   follows    `titles` for the cards and quick prompts, which a chosen title model writes; `conversation` for summaries, which unset are written
 *              by the model of the conversation itself, and `voice` for scheduled chats, which unset run on their voice's; `fallback` is the chat's.
 *   inactive   the feature that is off and leaves the job with nothing to do.
 *   effort     `{ path, chosen, models }` for a job an agent runs: where the file names how long it thinks, and the model references that have such a setting.
 */
export function modelJobs(doc) {
  const voices = Array.isArray(doc?.voices) ? doc.voices : [];
  const delegated = delegatedIds(voices);
  const routing = doc?.models?.routing ?? {};
  const services = doc?.models?.services ?? {};
  const first = providersOf(doc)[0]?.id;

  const chatVoice = voices.find((v) => v?.softDefault) ?? voices.find((v) => !delegated.has(v?.id) && v?.subagents) ?? voices.find((v) => !delegated.has(v?.id)) ?? voices[0];
  const chatRef = chatVoice?.model ?? routing.chat ?? defaultRef(doc, first, "strong");
  const chat = providerIdOf(chatRef) ?? first;
  const talk = routing.chat ?? defaultRef(doc, chat, "strong");

  // The models a job's effort applies to; a row draws the choice while the model it runs on is one of them.
  const thinking = providersOf(doc).flatMap((provider) => (provider.models ?? []).filter((model) => supportsEffort(provider, model.id)).map((model) => `${provider.id}/${model.id}`));
  const effort = (path, chosen) => (thinking.length === 0 ? {} : { effort: { path, chosen, models: thinking } });

  const spoken = voices.map((voice, index) => {
    const kind = delegated.has(voice.id) ? "delegated" : "chat";
    return {
      id: `voice:${voice.id}`,
      voice: voice.id,
      kind,
      group: "answer",
      help: key(`jobs_help_${kind}`),
      path: ["voices", index, "model"],
      chosen: voice.model,
      fallback: kind === "delegated" ? defaultRef(doc, chat, "fast") : talk,
      ...(kind === "delegated" ? { direct: talk, note: key("jobs_delegated_note") } : {}),
      ...effort(["voices", index, "effort"], voice.effort),
    };
  });
  // The voices a person talks to come first.
  const jobs = [...spoken.filter((job) => job.kind === "chat"), ...spoken.filter((job) => job.kind === "delegated")];

  const entry = (id, group, path, chosen, fallback, extra) => ({ id, kind: id, group, name: key(`services_name_${id}`), help: key(`services_help_${id}`), path, chosen, fallback, ...extra });
  const service = (id, group, fallback, extra = {}) => entry(id, group, ["models", "services", id, "model"], services[id]?.model, fallback, extra);
  const cheap = defaultRef(doc, chat, "cheap");
  const titles = services.titles?.model;
  const capable = (fits) => defaultRef(doc, chat, "capable", fits);
  const searches = (doc?.servers ?? []).some((server) => server?.name === "websearch");
  // Hindsight is the memory with `features.memory`, and it cannot call every provider; the head's own memory agent can.
  const remembers = doc?.features?.memory === true ? canRemember : undefined;
  jobs.push(
    service("titles", "behind", cheap, { pays: "person" }),
    service("cards", "behind", titles ?? cheap, { follows: "titles", note: key("services_cards_default") }),
    service("quickPrompts", "behind", titles ?? cheap, { follows: "titles", note: key("services_quick_prompts_default") }),
    service("summaries", "behind", chatRef, { follows: "conversation" }),
    service("writing", "behind", defaultRef(doc, chat, "strong"), { pays: "person" }),
    // A tier below the voice where there is one: another model than made the call, and quick enough to hold a card for.
    service("secondRead", "behind", capable(canCall), { pays: "person" }),
    service("research", "alone", capable(canSearch), {
      holder: "research",
      stops: key("services_none_research"),
      note: key("services_research_only"),
      kinds: NATIVE_SEARCH_KINDS,
      ...(searches ? {} : { inactive: "research" }),
    }),
    service("skills", "alone", capable(canCall), { holder: "skills", stops: key("services_none_skills"), ...(doc?.features?.skills || doc?.features?.projects ? {} : { inactive: "skills" }) }),
    entry("memory", "alone", ["models", "routing", "memoryAgent"], routing.memoryAgent, capable(remembers), { holder: "memory", stops: key("services_none_memory") }),
    entry("schedules", "alone", ["models", "routing", "schedules"], routing.schedules, chatRef, {
      // Unset, each scheduled chat runs on its own voice's model, which `fallback` names for the chat voice.
      follows: "voice",
      pays: "person",
      note: key("services_schedules_note"),
      ...effort(["models", "efforts", "schedules"], doc?.models?.efforts?.schedules),
    }),
    ...HELPERS.map((helper) =>
      // A helper works behind a chat, and whoever's chat it is pays.
      entry(helper.kind, "behind", ["models", "routing", helper.routing], routing[helper.routing], defaultRef(doc, chat, "fast"), {
        pays: "person",
        ...effort(["models", "efforts", helper.kind], doc?.models?.efforts?.[helper.kind]),
        ...(doc?.features?.[helper.feature] !== false && voices.some((voice) => helper.servers({ ...voice, servers: voice?.servers ?? [] }, doc).length > 0) ? {} : { inactive: helper.kind }),
      }),
    ),
  );
  return jobs;
}

/**
 * Every voice another one hands work to, and the model such a run takes in a tenant whose defaults are written: `{ "<voice id>": "<reference>" }`,
 * an empty reference where no listed model can do it. The head lets a person choose their own for these (`tenantDelegatedModel.js`).
 */
export function delegatedRuns(tenant) {
  const delegated = delegatedIds(tenant.voices);
  return Object.fromEntries(tenant.voices.filter((voice) => delegated.has(voice.id)).map((voice) => [voice.id, voice.delegatedModel ?? voice.model ?? ""]));
}

/**
 * Writes the defaults into a parsed tenant, in place, wherever the file names no model: each voice's `model`, the memory model and each service's.
 * A delegated voice with no model of its own also gets `delegatedModel`, the faster one it runs on when work is handed to it. Summaries stay unset,
 * which is the conversation's own model, and a job whose feature is off stays unset too.
 */
export function applyModelDefaults(tenant) {
  const jobs = modelJobs(tenant);
  for (const job of jobs) {
    if (job.chosen !== undefined || job.follows === "conversation" || job.follows === "voice" || job.inactive || job.fallback === null) continue;
    if (job.voice !== undefined) {
      const voice = tenant.voices[job.path[1]];
      voice.model = job.kind === "delegated" ? job.direct : job.fallback;
      if (job.kind === "delegated" && job.fallback !== job.direct) voice.delegatedModel = job.fallback;
    } else if (job.kind === "memory") {
      tenant.models.routing.memoryAgent = job.fallback;
    } else if (job.path[1] === "routing") {
      tenant.models.routing[job.path[2]] = job.fallback;
    } else {
      tenant.models.services[job.id] = { ...tenant.models.services[job.id], model: job.fallback };
    }
  }
  return tenant;
}
