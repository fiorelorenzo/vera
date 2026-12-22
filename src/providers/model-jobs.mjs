// Every job that calls a model, and the model each one runs on: what the tenant file says, else a default worked out from the providers the installation
// has. Pure: no I/O, and it reads a parsed tenant or the raw document of one. The loader writes the defaults into the tenant it returns
// (`applyModelDefaults`), so every reader sees a model; the Settings service hands the same list to the head (`modelJobs`).
//
// A default is always a model some provider lists. It comes from the provider the chat runs on, and from the next provider in the file's order only when
// that one cannot do the job (research needs a search tool of its own, memory a provider Hindsight speaks to). Under `models.residency: eu` every listed
// provider already keeps the prompts in the EU (`residency.mjs`), so nothing here widens it.
import { HELPERS } from "../tenant/helpers.mjs";
import { NATIVE_SEARCH_KINDS, splitModelRef } from "./model-providers.mjs";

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

/**
 * One entry per job: `{ id, kind, path, chosen, fallback }`, and for a voice `voice`. `path` is where the file names the model, `chosen` what it names
 * there (undefined when it names none), `fallback` what Vera picks instead (null when no listed model can do the job). The model that runs is
 * `chosen ?? fallback`.
 *
 *   kind       `chat` (a voice talked to), `delegated` (a voice another one hands work to; `direct` is what it answers with when talked to),
 *              `titles`, `cards`, `quickPrompts`, `research`, `skills`, `memory`, `summaries`.
 *   follows    `titles` for the cards and quick prompts of a file that chose a title model: they are written by it.
 *              `conversation` for summaries, which unset are written by the model of the conversation itself; `fallback` is the chat's.
 *   inactive   the feature that is off and leaves the job with nothing to do.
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

  const jobs = voices.map((voice, index) => ({
    id: `voice:${voice.id}`,
    voice: voice.id,
    kind: delegated.has(voice.id) ? "delegated" : "chat",
    path: ["voices", index, "model"],
    chosen: voice.model,
    fallback: delegated.has(voice.id) ? defaultRef(doc, chat, "fast") : talk,
    ...(delegated.has(voice.id) ? { direct: talk } : {}),
  }));

  const service = (id, fallback, extra = {}) => ({ id, kind: id, path: ["models", "services", id, "model"], chosen: services[id]?.model, fallback, ...extra });
  const cheap = defaultRef(doc, chat, "cheap");
  const titles = services.titles?.model;
  const following = titles === undefined ? {} : { follows: "titles" };
  const capable = (fits) => defaultRef(doc, chat, "capable", fits);
  const searches = (doc?.servers ?? []).some((server) => server?.name === "websearch");
  // Hindsight is the memory with `features.memory`, and it cannot call every provider; the head's own memory agent can.
  const remembers = doc?.features?.memory === true ? canRemember : undefined;
  jobs.push(
    service("titles", cheap),
    service("cards", titles ?? cheap, following),
    service("quickPrompts", titles ?? cheap, following),
    service("research", capable(canSearch), searches ? {} : { inactive: "research" }),
    service("skills", capable(canCall), doc?.features?.skills ? {} : { inactive: "skills" }),
    { id: "memory", kind: "memory", path: ["models", "routing", "memoryAgent"], chosen: routing.memoryAgent, fallback: capable(remembers) },
    service("summaries", chatRef, { follows: "conversation" }),
    ...HELPERS.map((helper) => ({
      id: helper.kind,
      kind: helper.kind,
      // The row of the jobs table: a helper works behind a chat, and whoever's chat it is pays.
      group: "behind",
      name: `com_tenant_settings_services_name_${helper.kind}`,
      help: `com_tenant_settings_services_help_${helper.kind}`,
      pays: "person",
      path: ["models", "routing", helper.routing],
      chosen: routing[helper.routing],
      fallback: defaultRef(doc, chat, "fast"),
      ...(doc?.features?.[helper.feature] !== false && voices.some((voice) => helper.servers({ ...voice, servers: voice?.servers ?? [] }, doc).length > 0) ? {} : { inactive: helper.kind }),
    })),
  );
  return jobs;
}

/**
 * Writes the defaults into a parsed tenant, in place, wherever the file names no model: each voice's `model`, the memory model and each service's.
 * A delegated voice with no model of its own also gets `delegatedModel`, the faster one it runs on when work is handed to it. Summaries stay unset,
 * which is the conversation's own model, and a job whose feature is off stays unset too.
 */
export function applyModelDefaults(tenant) {
  const jobs = modelJobs(tenant);
  for (const job of jobs) {
    if (job.chosen !== undefined || job.kind === "summaries" || job.inactive || job.fallback === null) continue;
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
