// Every job that calls a model, and the model each one runs on: what the tenant file says, else a default worked out from the providers. Pure: no I/O,
// and it reads a parsed tenant or the raw document of one. The loader writes the installation's defaults into the tenant it returns
// (`applyModelDefaults`), so every reader sees a model; the Settings service hands the same list to the head (`modelJobs`) and answers, for one person,
// which model a job of theirs runs on (`resolveModel`, over what `modelsHeld` says they may use).
//
// A default is always a model some provider lists. It comes from the provider the chat runs on, and from another one, in the file's order, only when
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

/** Where a model stands among its provider's: `small`, `middle` or `strong`, by the word of its name. */
export const modelTier = (id) => ["small", "middle", "strong"][tierOf(id) - 1];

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
 *   cheap    titles, quick prompts: the smallest, cheapest first where the file prices them.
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

const ANY = () => true;

/**
 * The first model for `want` from the chat's provider, else from the next provider in the file's order that can do the job; `null` when none can.
 * Over every listed model it is the installation's default; over the ones a person holds (`fits`) it is the last step of `resolveModel`.
 */
function defaultRef(doc, chatProvider, want, fits = ANY) {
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
 * What `resolveModel` reads of an entry:
 *   want       which of the four kinds of model the job takes: `strong`, `fast`, `capable` or `cheap` (`pick`).
 *   fits       whether a provider's model can do the job at all.
 *   configured what the administrator chose for it: `chosen`, else the choice it inherits (`routing.chat` for a voice talked to, the title model
 *              for the quick prompts); undefined when nothing was chosen.
 *   choosable  `false` where a person's own choice is never read (the initiative engine's job); absent everywhere else.
 *   talked     for a delegated voice, `want` and `configured` of a chat with that voice itself.
 *
 *   group      the table's captions: `answer` (who answers), `behind` (behind a chat), `alone` (by itself).
 *   kind       `chat` (a voice talked to), `delegated` (a voice another one hands work to; `direct` is what it answers with when talked to),
 *              else the job's own id.
 *   name, help, note, stops   locale keys: the row's name and line of help, a line under its picker, and what stops while no account is given to it.
 *   pays       `person` where the person whose chat it is pays whatever the provider; else the provider's key pays, and on a plan the person
 *              does, unless `holder` names the service whose given accounts do.
 *   holder     the service that holds plan accounts for the job (`service:<holder>`).
 *   kinds      the provider kinds whose models it may be given; all when absent.
 *   follows    `titles` for the quick prompts, which a chosen title model writes; `conversation` for summaries, which unset are written
 *              by the model of the conversation itself, and `voice` for scheduled chats, which unset run on their voice's; `fallback` is the chat's.
 *   inactive   the feature that is off and leaves the job with nothing to do.
 *   effort     `{ path, chosen, models }` for a job an agent runs: where the file names how long it thinks, and the model references that have such a setting.
 *   free       the head runs the installation's model for it: on an API key that model needs no grant, like a voice's own (`modelsHeld`).
 *   background nobody waits for it, so it is held while the plan that would pay is nearly used up.
 *   reads      the title: the file's model counts only where it is on the chat's provider.
 *   installed  work the installation's model has always done (a delegated voice, a helper, quick prompts): where the file names
 *              nothing, the default on a key stays.
 *   another    it is never made by the model that made the call (the second read).
 */
export const modelJobs = (doc) => jobTable(doc).jobs;

/** The id of the job of the voice a new chat opens on; undefined with no voice. */
export const talkingJob = (doc) => jobTable(doc).talks;

/** `modelJobs`, with the chat's provider and the id of the job of the voice a new chat opens on. */
function jobTable(doc) {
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
      configured: voice.model ?? (kind === "delegated" ? undefined : routing.chat),
      want: kind === "delegated" ? "fast" : "strong",
      fits: ANY,
      fallback: kind === "delegated" ? defaultRef(doc, chat, "fast") : talk,
      ...(kind === "delegated" ? { direct: talk, note: key("jobs_delegated_note"), installed: true, talked: { want: "strong", configured: voice.model ?? routing.chat } } : {}),
      ...effort(["voices", index, "effort"], voice.effort),
    };
  });
  // The voices a person talks to come first.
  const jobs = [...spoken.filter((job) => job.kind === "chat"), ...spoken.filter((job) => job.kind === "delegated")];

  const entry = (id, group, want, path, chosen, fallback, extra) => ({ id, kind: id, group, name: key(`services_name_${id}`), help: key(`services_help_${id}`), path, chosen, configured: chosen, want, fits: ANY, fallback, ...extra });
  const service = (id, group, want, fallback, extra = {}) => entry(id, group, want, ["models", "services", id, "model"], services[id]?.model, fallback, extra);
  const cheap = defaultRef(doc, chat, "cheap");
  const titles = services.titles?.model;
  const afterTitles = (id, note) => service(id, "behind", "cheap", titles ?? cheap, { configured: services[id]?.model ?? titles, follows: "titles", note: key(note), free: true, installed: true });
  const capable = (fits) => defaultRef(doc, chat, "capable", fits);
  const searches = (doc?.servers ?? []).some((server) => server?.name === "websearch");
  // Hindsight is the memory with `features.memory`, and it cannot call every provider; the head's own memory agent can.
  const remembers = doc?.features?.memory === true ? canRemember : ANY;
  jobs.push(
    service("titles", "behind", "cheap", cheap, { pays: "person", free: true, reads: true }),
    afterTitles("quickPrompts", "services_quick_prompts_default"),
    service("summaries", "behind", "strong", chatRef, { follows: "conversation", free: true }),
    service("writing", "behind", "strong", defaultRef(doc, chat, "strong"), { pays: "person" }),
    // Whether the head offers own agents at all is its own switch, which this cannot see: its pages leave the row out while it is off.
    service("agentDraft", "behind", "strong", defaultRef(doc, chat, "strong"), { pays: "person" }),
    // A tier below the voice where there is one: another model than made the call, and quick enough to hold a card for.
    service("secondRead", "behind", "capable", capable(canCall), { fits: canCall, pays: "person", another: true }),
    service("research", "alone", "capable", capable(canSearch), {
      fits: canSearch,
      pays: "person",
      note: key("services_research_only"),
      kinds: NATIVE_SEARCH_KINDS,
      ...(searches ? {} : { inactive: "research" }),
    }),
    // Vera's own rounds run in the head, on any model, and are paid by the person they are for. One model for everyone who may use it: no
    // person chooses it.
    service("initiative", "alone", "capable", capable(ANY), { choosable: false, background: true, note: key("services_initiative_note"), ...(doc?.features?.initiative === true ? {} : { inactive: "initiative" }) }),
    service("skills", "alone", "capable", capable(canCall), { fits: canCall, pays: "person", background: true, ...(doc?.features?.skills || doc?.features?.projects ? {} : { inactive: "skills" }) }),
    entry("memory", "alone", "capable", ["models", "routing", "memoryAgent"], routing.memoryAgent, capable(remembers), { fits: remembers, holder: "memory", background: true, stops: key("services_none_memory") }),
    entry("schedules", "alone", "strong", ["models", "routing", "schedules"], routing.schedules, chatRef, {
      // Unset, each scheduled chat runs on its own voice's model, which `fallback` names for the chat voice.
      follows: "voice",
      free: true,
      pays: "person",
      note: key("services_schedules_note"),
      ...effort(["models", "efforts", "schedules"], doc?.models?.efforts?.schedules),
    }),
    ...HELPERS.filter((helper) => !helper.hiddenWhenOff || doc?.features?.[helper.feature] === true).map((helper) =>
      // A helper works behind a chat, and whoever's chat it is pays.
      entry(helper.kind, "behind", "fast", ["models", "routing", helper.routing], routing[helper.routing], defaultRef(doc, chat, "fast"), {
        pays: "person",
        free: true,
        installed: true,
        ...effort(["models", "efforts", helper.kind], doc?.models?.efforts?.[helper.kind]),
        ...(doc?.features?.[helper.feature] !== false && voices.some((voice) => helper.servers({ ...voice, servers: voice?.servers ?? [] }, doc).length > 0) ? {} : { inactive: helper.kind }),
      }),
    ),
  );
  return { jobs, chat, talks: chatVoice === undefined ? undefined : `voice:${chatVoice.id}` };
}

/** A reference without the account a person may have picked with it. */
const bare = (ref) => ref.split("#")[0];
const modelIdOf = (ref) => splitModelRef(bare(ref))?.modelId;

/**
 * The model one person's job runs on, first match wins:
 *   `person`         what they chose for it (`choice`), if they may use it and it can do the job; not read where the job is not `choosable`,
 *                    nor in a chat with a delegated voice, since the choice there is for the work handed to it;
 *   `chat`           the model their chat is already on (`kept`, one Vera picked for it), while they may still use it;
 *   `administrator`  what the administrator chose (`configured`), if it is theirs, and, for the title (`reads`), on the chat's provider;
 *   `automatic`      the best model for the job among theirs, the chat's provider first, another only when that one cannot do it. A job the
 *                    installation's model has always done (`installed`) that the file names no model for keeps the installation's default
 *                    where that is a key's they may use.
 *
 * `held` is every reference the person may run now (`modelsHeld` over the accounts that work), `granted` every one that is theirs, working
 * or not (`held` when absent). A chat (`talking`) takes the administrator's model and the automatic one from `granted`, so a signed-out
 * account is named by the turn and never silently left for another; a chat keeps the person's choice the same way. Every other job is answered only a model that works. The chat's provider is the one of `chat`, the model the conversation the job belongs to
 * runs on; with none, the one of the model this person's own chat voice resolves to. A model of `exclude` is never picked, whichever
 * provider serves it (a second read is not made by the model that made the call). `talking` reads a delegated voice as the person talks to
 * it (`talked`), not as another voice hands it work.
 *
 * `{ job, ref, source }`, or `{ job, ref: null, reason }` with `no_model` (nothing is theirs) or `no_capable_model` (nothing of theirs can do
 * it); `null` for a job there is none of, or none named. `job` is a job's id, or an entry of `modelJobs`.
 * Summaries and scheduled chats that neither the person nor the administrator chose a model for name none: `{ job, ref: null, source:
 * "follows" }`, the model of the conversation or of its voice.
 *
 * @param {object} doc the tenant file as written, so that `configured` holds no default
 * @param {string|object} job
 * @param {{ held: Set<string>, granted?: Set<string>, kept?: string, choice?: string, chat?: string, exclude?: string[], talking?: boolean }} person
 */
export function resolveModel(doc, job, { held, granted = held, kept, choice, chat, exclude = [], talking = false }) {
  const table = jobTable(doc);
  const listed = typeof job === "string" ? table.jobs.find((each) => each.id === job) : job;
  if (!listed) return null;
  const wanted = talking && listed.talked ? { ...listed, ...listed.talked } : listed;
  const barred = new Set(exclude.map(modelIdOf));
  const open = (set, ref) => typeof ref === "string" && set.has(ref) && !barred.has(modelIdOf(ref));
  const may = (ref) => open(held, ref);
  const onKey = (ref) => providersOf(doc).some((provider) => provider.id === providerIdOf(ref) && provider.kind !== "subscription");
  const can = (each, ref) => {
    const parts = splitModelRef(bare(ref));
    const provider = providersOf(doc).find((entry) => entry.id === parts?.providerId);
    const model = provider?.models?.find((entry) => entry.id === parts.modelId);
    return model !== undefined && each.fits(provider, model);
  };
  const first = (each, provider) => {
    const asked = each === wanted;
    if (asked && each.choosable !== false && !(talking && listed.talked) && open(talking ? granted : held, choice) && can(each, choice)) return { ref: choice, source: "person" };
    if (asked && may(kept) && can(each, kept)) return { ref: kept, source: "chat" };
    if (open(granted, each.configured) && (!each.reads || providerIdOf(bare(each.configured)) === provider)) return { ref: each.configured, source: "administrator" };
    if (each.installed && !talking && each.configured === undefined && open(held, each.fallback) && onKey(each.fallback)) return { ref: each.fallback, source: "automatic" };
    const ref = defaultRef(doc, provider, each.want, (from, model) => open(talking ? granted : held, `${from.id}/${model.id}`) && each.fits(from, model));
    return ref === null ? null : { ref, source: "automatic" };
  };
  const talks = table.jobs.find((each) => each.id === table.talks);
  const near = chat ?? (talks === undefined || talks.id === wanted.id ? undefined : first(talks, table.chat)?.ref);
  const found = first(wanted, near === undefined ? table.chat : providerIdOf(bare(near)));
  const follows = wanted.follows === "conversation" || wanted.follows === "voice";
  if (follows && granted.size > 0 && (found === null || found.source === "automatic")) return { job: wanted.id, ref: null, source: "follows" };
  return found === null ? { job: wanted.id, ref: null, reason: granted.size === 0 ? "no_model" : "no_capable_model" } : { job: wanted.id, ...found };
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
