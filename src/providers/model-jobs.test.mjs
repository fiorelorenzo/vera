// What each job runs on: the file's choice, else a default from the providers the installation has. The pure list first, then the homebase fixture
// with its models taken out, through the real loader and the env renderer.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { parse as parseYaml, stringify as stringifyYaml } from "yaml";
import { loadTenant } from "../tenant/tenant.mjs";
import { renderEnv } from "../render/render-env.mjs";
import { renderLibrechat } from "../render/render-librechat.mjs";
import { extractionTarget } from "../services/memory-gate/hindsight-compose.mjs";
import { modelJobs, resolveModel } from "./model-jobs.mjs";
import { modelsHeld } from "./model-access.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));

const provider = (id, kind, ids, extra = {}) => ({ id, kind, label: id, ...extra, models: ids.map((model) => ({ id: model, label: model })) });
const OPENAI = provider("openai", "openai", ["gpt-5-nano", "gpt-5", "gpt-5-mini", "gpt-5-pro", "gpt-4o"]);
const CLAUDE = provider("claude-plan", "subscription", ["claude-haiku-4-5-20251001", "claude-opus-4-1-20250805", "claude-opus-5-5", "claude-sonnet-5"], { service: "claude" });
const CHATGPT = provider("chatgpt-plan", "subscription", ["gpt-5-codex", "gpt-5"], { service: "codex" });
const BEDROCK = provider("bedrock", "bedrock", ["eu.anthropic.claude-haiku-4-5-20251001-v1:0", "eu.anthropic.claude-sonnet-4-5-20250929-v1:0", "eu.anthropic.claude-opus-4-1-20250805-v1:0"], { region: "eu-west-1" });

const installation = (providers, { models = {}, voices } = {}) => ({
  features: { skills: true },
  servers: [{ name: "websearch" }],
  models: { providers, ...models },
  voices: voices ?? [{ id: "chat", softDefault: true, subagents: { childVoices: ["posts"] } }, { id: "posts" }],
});
const resolved = (doc) => Object.fromEntries(modelJobs(doc).map((job) => [job.id, job.chosen ?? job.fallback]));
const listedIn = (doc) => new Set(doc.models.providers.flatMap((p) => p.models.map((m) => `${p.id}/${m.id}`)));
const JOBS = ["voice:chat", "voice:posts", "titles", "quickPrompts", "summaries", "writing", "agentDraft", "secondRead", "research", "initiative", "skills", "memory", "schedules", "browser", "reading"];

test("an installation with only an OpenAI key has a listed model for every job: the full one to talk to, smaller ones behind", () => {
  const doc = installation([OPENAI]);
  const models = resolved(doc);
  assert.deepEqual(Object.keys(models), JOBS);
  for (const [job, ref] of Object.entries(models)) assert.ok(listedIn(doc).has(ref), `${job}: ${ref}`);
  assert.equal(models["voice:chat"], "openai/gpt-5");
  assert.equal(models["voice:posts"], "openai/gpt-5-mini");
  assert.equal(models.titles, "openai/gpt-5-nano");
  assert.equal(models.research, "openai/gpt-5-mini");
  assert.equal(models.summaries, "openai/gpt-5", "unset, a conversation is summarised by its own model");
  assert.equal(models.writing, "openai/gpt-5", "what leaves in a person's name is written by the strongest");
  assert.equal(models.agentDraft, "openai/gpt-5", "a person's agent is prepared by the strongest");
  assert.equal(models.secondRead, "openai/gpt-5-mini", "another model than the voice re-reads a payment");
});

test("with a Claude and a ChatGPT plan every job stays on the chat's provider: newest Opus, Sonnet for delegated work, Haiku for titles", () => {
  const doc = installation([CLAUDE, CHATGPT]);
  const models = resolved(doc);
  for (const [job, ref] of Object.entries(models)) assert.ok(listedIn(doc).has(ref), `${job}: ${ref}`);
  assert.equal(models["voice:chat"], "claude-plan/claude-opus-5-5");
  assert.equal(models["voice:posts"], "claude-plan/claude-sonnet-5");
  assert.equal(models.titles, "claude-plan/claude-haiku-4-5-20251001");
  assert.equal(models.skills, "claude-plan/claude-sonnet-5");
  assert.equal(models.memory, "claude-plan/claude-sonnet-5");
});

test("the chat's provider is the one the chat voice runs on, so choosing it moves every default with it", () => {
  const doc = installation([CLAUDE, OPENAI], { voices: [{ id: "chat", softDefault: true, model: "openai/gpt-5", subagents: { childVoices: ["posts"] } }, { id: "posts" }] });
  assert.equal(resolved(doc)["voice:posts"], "openai/gpt-5-mini");
  assert.equal(resolved(doc).titles, "openai/gpt-5-nano");
});

test("a chosen model wins, and taking it out of the file puts the default back", () => {
  const doc = installation([CLAUDE], { models: { services: { titles: { model: "claude-plan/claude-sonnet-5" } } } });
  doc.voices[1].model = "claude-plan/claude-opus-5-5";
  const chosen = resolved(doc);
  assert.equal(chosen["voice:posts"], "claude-plan/claude-opus-5-5");
  assert.equal(chosen.titles, "claude-plan/claude-sonnet-5");
  assert.equal(chosen.quickPrompts, "claude-plan/claude-sonnet-5", "quick prompts follow a chosen title model");
  delete doc.voices[1].model;
  delete doc.models.services.titles.model;
  assert.equal(resolved(doc)["voice:posts"], "claude-plan/claude-sonnet-5");
  assert.equal(resolved(doc).quickPrompts, "claude-plan/claude-haiku-4-5-20251001");
});

test("Vera's own rounds run on the middle model each person has, which no person chooses, and are a row that does not run while the feature is off", () => {
  const doc = installation([CLAUDE, CHATGPT]);
  doc.features.initiative = true;
  const only = (p) => new Set(p.models.map((m) => `${p.id}/${m.id}`));
  assert.deepEqual(resolveModel(doc, "initiative", { held: only(CLAUDE) }), { job: "initiative", ref: "claude-plan/claude-sonnet-5", source: "automatic" });
  assert.equal(resolveModel(doc, "initiative", { held: only(CHATGPT) }).ref, "chatgpt-plan/gpt-5", "no middle model among theirs: the full one");
  const chosen = "claude-plan/claude-opus-5-5";
  assert.equal(resolveModel(doc, "initiative", { held: only(CLAUDE), choice: chosen }).ref, "claude-plan/claude-sonnet-5", "a person's choice is not read");
  doc.models.services = { initiative: { model: chosen } };
  assert.deepEqual(resolveModel(doc, "initiative", { held: only(CLAUDE) }), { job: "initiative", ref: chosen, source: "administrator" });
  assert.equal(modelJobs(doc).find((job) => job.id === "initiative").inactive, undefined);
  delete doc.features.initiative;
  assert.equal(modelJobs(doc).find((job) => job.id === "initiative").inactive, "initiative");
});

test("a provider that cannot search leaves research to the next one that can, and none leaves it without a model", () => {
  const compatible = provider("local", "openai-compatible", ["qwen-3"]);
  assert.equal(resolved(installation([compatible, OPENAI])).research, "openai/gpt-5-mini");
  assert.equal(resolved(installation([compatible])).research, null);
});

test("an EU installation on Bedrock resolves every job to its own listed models; web research has no provider that searches", () => {
  const doc = installation([BEDROCK], { models: { residency: "eu" } });
  const models = resolved(doc);
  assert.equal(models.research, null);
  for (const [job, ref] of Object.entries(models)) if (job !== "research") assert.ok(listedIn(doc).has(ref), `${job}: ${ref}`);
  assert.equal(models["voice:posts"], "bedrock/eu.anthropic.claude-sonnet-4-5-20250929-v1:0");
});

test("a Vertex-only installation with Hindsight gets no memory model, since Hindsight cannot call one; the head's own memory agent gets one", () => {
  const vertex = provider("vertex", "vertex", ["claude-sonnet-5"], { region: "eu" });
  const memory = (features) => resolved({ ...installation([vertex]), features }).memory;
  assert.equal(memory({ memory: true }), null);
  assert.equal(memory({}), "vertex/claude-sonnet-5");
  assert.throws(
    () => extractionTarget(unset((doc) => { doc.models.providers = [{ ...vertex, label: "Vertex", models: [{ id: "claude-sonnet-5", label: "Sonnet" }] }]; doc.credentials.GOOGLE_SERVICE_KEY_FILE = "gcp.json"; doc.features.memory = true; })),
    /memory: no listed model can extract memories \(Hindsight cannot call vertex/,
  );
});

test("every job says in the head's two languages what it is, where the table puts it and where its model is named", () => {
  const locales = ["en", "it"].map((lang) => JSON.parse(readFileSync(join(HERE, "..", "..", "apps", "librechat", "client", "src", "locales", lang, "translation.json"), "utf8")));
  for (const job of modelJobs(installation([CLAUDE]))) {
    assert.ok(["answer", "behind", "alone"].includes(job.group), job.id);
    assert.ok(job.path.length > 0 && job.help !== undefined && (job.voice !== undefined || job.name !== undefined), `${job.id}: a row needs a group, a name, a line of help and a path`);
    const keys = [job.name, job.help, job.note, job.stops, `com_tenant_settings_jobs_group_${job.group}`].filter(Boolean);
    for (const locale of locales) for (const name of keys) assert.ok(locale[name], `${job.id}: ${name}`);
  }
});

/** The homebase fixture naming no model at all, with `mutate` applied, loaded through the real loader. */
function unset(mutate = () => {}) {
  const doc = parseYaml(readFileSync(join(HERE, "..", "tenant", "tenant.homebase.fixture.yaml"), "utf8"));
  doc.models.providers[0].models = [{ id: "claude-opus-5", label: "Opus" }, { id: "claude-sonnet-5", label: "Sonnet" }, { id: "claude-haiku-4-5", label: "Haiku" }];
  delete doc.models.routing;
  delete doc.models.services;
  for (const voice of doc.voices) delete voice.model;
  mutate(doc);
  const dir = mkdtempSync(join(tmpdir(), "model-jobs-test-"));
  writeFileSync(join(dir, "tenant.yaml"), stringifyYaml(doc));
  try {
    return loadTenant(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

test("the loader writes the defaults in, and the head is told which faster model each delegated voice runs on", () => {
  const tenant = unset();
  assert.deepEqual(tenant.voices.map((voice) => [voice.id, voice.model, voice.delegatedModel]), [
    ["chat", "claude/claude-opus-5", undefined],
    ["acme", "claude/claude-opus-5", "claude/claude-sonnet-5"],
    ["studio", "claude/claude-opus-5", "claude/claude-sonnet-5"],
  ]);
  assert.equal(tenant.models.routing.memoryAgent, "claude/claude-sonnet-5");
  assert.equal(tenant.models.services.titles.model, "claude/claude-haiku-4-5");
  assert.equal(tenant.models.services.skills, undefined, "the learner is off");
  const env = renderEnv(tenant);
  assert.match(env, /^TENANT_DELEGATED_MODELS='\{"acme":"claude\/claude-sonnet-5","studio":"claude\/claude-sonnet-5"\}'$/m);

  const chosen = unset((doc) => { for (const voice of doc.voices) voice.model = "claude/claude-opus-5"; });
  assert.match(renderEnv(chosen), /^TENANT_DELEGATED_MODELS='\{"acme":"claude\/claude-opus-5","studio":"claude\/claude-opus-5"\}'$/m, "a voice the file gives a model still runs delegated work on it, and a person may choose another");
});

test("the head is told what summarises a long conversation only when the file names a model for it", () => {
  assert.equal(parseYaml(renderLibrechat(unset())).summarization, undefined);
  const chosen = unset((doc) => { doc.models.services = { summaries: { model: "claude/claude-haiku-4-5" } }; });
  assert.deepEqual(parseYaml(renderLibrechat(chosen)).summarization, { provider: "anthropic", model: "claude-haiku-4-5" });
});
