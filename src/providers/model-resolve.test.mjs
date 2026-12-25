// The model one person's job runs on: five people (only a Claude plan, only a ChatGPT plan, both, only an API key, nothing) against the four kinds
// of model a job takes, then the order of the three steps.
import { test } from "node:test";
import assert from "node:assert/strict";
import { modelsHeld } from "./model-access.mjs";
import { modelJobs, resolveModel } from "./model-jobs.mjs";

const provider = (id, kind, ids, extra = {}) => ({ id, kind, label: id, ...extra, models: ids.map((model) => ({ id: model, label: model })) });
const CLAUDE = provider("claude", "subscription", ["claude-haiku-4-5", "claude-sonnet-5", "claude-opus-5"], { service: "claude" });
const CHATGPT = provider("chatgpt", "subscription", ["gpt-5-nano", "gpt-5-mini", "gpt-5"], { service: "codex" });
const KEY = provider("key", "openai", ["gpt-4-nano", "gpt-4-mini", "gpt-4"], { grants: [{ who: "key@example.com", models: ["*"] }] });

/** One voice a chat opens on and one it delegates to, neither naming a model, over a Claude plan first. */
const tenant = ({ providers = [CLAUDE, CHATGPT, KEY], voices, models = {} } = {}) => ({
  features: { skills: true, subscriptionProxy: true },
  access: { owner: "owner@example.com" },
  roles: [],
  servers: [{ name: "websearch" }],
  models: { providers, ...models },
  voices: voices ?? [{ id: "chat", softDefault: true, subagents: { childVoices: ["posts"] } }, { id: "posts" }],
});

const account = (id, service, ...people) => ({ id, service, name: null, detail: null, grants: people.map((who) => ({ who, models: ["*"] })) });
const ACCOUNTS = [
  account("claude-1", "claude", "claude@example.com", "both@example.com"),
  account("codex-1", "codex", "chatgpt@example.com", "both@example.com"),
];

/** The model reference a job of `email` runs on, or the reason it stopped. */
function run(doc, email, job, { accounts = ACCOUNTS, own, ...options } = {}) {
  const answer = resolveModel(doc, job, { held: modelsHeld(doc, email, { accounts, job, own }), ...options });
  return answer.ref ?? answer.reason;
}

/** A job of each kind: the voice talked to, the voice delegated to, a second read, a title. */
const KINDS = ["voice:chat", "voice:posts", "secondRead", "titles"];

for (const [person, expected] of [
  ["claude", ["claude/claude-opus-5", "claude/claude-sonnet-5", "claude/claude-sonnet-5", "claude/claude-haiku-4-5"]],
  ["chatgpt", ["chatgpt/gpt-5", "chatgpt/gpt-5-mini", "chatgpt/gpt-5-mini", "chatgpt/gpt-5-nano"]],
  ["both", ["claude/claude-opus-5", "claude/claude-sonnet-5", "claude/claude-sonnet-5", "claude/claude-haiku-4-5"]],
  ["key", ["key/gpt-4", "key/gpt-4-mini", "key/gpt-4-mini", "key/gpt-4-nano"]],
  ["nothing", ["no_model", "no_model", "no_model", "no_model"]],
]) {
  test(`a person with ${person}: the strongest, faster, middle and cheapest job`, () => {
    assert.deepEqual(KINDS.map((job) => run(tenant(), `${person}@example.com`, job)), expected);
  });
}

test("a person's chat provider comes first, and another of theirs only where that one cannot do the job", () => {
  const email = "both@example.com";
  assert.equal(run(tenant(), email, "titles", { chat: "chatgpt/gpt-5" }), "chatgpt/gpt-5-nano");
  // Only the chat voice's model says where the chat is: the administrator moved it to ChatGPT, so the others follow.
  const moved = tenant({ voices: [{ id: "chat", softDefault: true, model: "chatgpt/gpt-5", subagents: { childVoices: ["posts"] } }, { id: "posts" }] });
  assert.equal(run(moved, email, "secondRead"), "chatgpt/gpt-5-mini");
  // Research needs the provider's own search, which a key behind its own address does not carry.
  const local = provider("local", "openai-compatible", ["qwen-3"], { grants: [{ who: email, models: ["*"] }] });
  const doc = tenant({ providers: [local, CHATGPT] });
  assert.equal(run(doc, email, "research"), "chatgpt/gpt-5-mini");
  assert.equal(run(doc, email, "titles", { chat: "local/qwen-3" }), "local/qwen-3");
  assert.equal(run(tenant({ providers: [local] }), email, "research"), "no_capable_model");
});

test("what the person chose wins, then what the administrator chose if they may use it, then the best of theirs", () => {
  const doc = tenant({ models: { services: { titles: { model: "claude/claude-sonnet-5" } } } });
  const titles = (email, options) => resolveModel(doc, "titles", { held: modelsHeld(doc, email, { accounts: ACCOUNTS }), ...options });
  const chosen = { job: "titles", ref: "claude/claude-opus-5#claude-1", source: "person" };
  assert.deepEqual(titles("claude@example.com", { choice: chosen.ref }), chosen);
  assert.deepEqual(titles("claude@example.com", { choice: "chatgpt/gpt-5" }), { job: "titles", ref: "claude/claude-sonnet-5", source: "administrator" });
  assert.deepEqual(titles("chatgpt@example.com"), { job: "titles", ref: "chatgpt/gpt-5-nano", source: "automatic" });
  // The cards follow a chosen title model.
  assert.equal(run(doc, "claude@example.com", "cards"), "claude/claude-sonnet-5");
});

test("a job nobody may choose for reads no person's choice", () => {
  const doc = tenant();
  const initiative = { ...modelJobs(doc).find((job) => job.id === "secondRead"), id: "initiative", choosable: false };
  const held = modelsHeld(doc, "claude@example.com", { accounts: ACCOUNTS });
  assert.deepEqual(resolveModel(doc, initiative, { held, choice: "claude/claude-opus-5" }), { job: "initiative", ref: "claude/claude-sonnet-5", source: "automatic" });
});

test("an excluded model is never picked, whichever provider serves it, and with no other the job stops", () => {
  const doc = tenant({ providers: [provider("claude", "subscription", ["claude-sonnet-5", "claude-opus-5"], { service: "claude" })] });
  const exclude = ["claude/claude-sonnet-5#claude-1"];
  assert.equal(run(doc, "claude@example.com", "secondRead", { exclude }), "claude/claude-opus-5");
  assert.equal(run(doc, "claude@example.com", "secondRead", { exclude: [...exclude, "claude/claude-opus-5"] }), "no_capable_model");
  // The same model on a key is the same model: a call made on the plan's Sonnet is not re-read by the key's.
  const both = tenant({ providers: [CLAUDE, provider("direct", "anthropic", ["claude-sonnet-5", "claude-haiku-4-5"], { grants: [{ who: "claude@example.com", models: ["*"] }] })] });
  assert.equal(run(both, "claude@example.com", "secondRead", { exclude: ["claude/claude-sonnet-5", "claude/claude-opus-5"] }), "claude/claude-haiku-4-5");
  assert.equal(run(both, "claude@example.com", "secondRead", { exclude: ["claude/claude-sonnet-5", "claude/claude-opus-5", "claude/claude-haiku-4-5"] }), "no_capable_model");
});

test("only the voice of the job or of the conversation needs no grant on its key model, on a plan it needs an account", () => {
  const doc = tenant({
    voices: [
      { id: "chat", softDefault: true, model: "key/gpt-4-mini", subagents: { childVoices: ["posts"] } },
      { id: "posts", delegatedModel: "key/gpt-4-nano" },
      { id: "other", model: "key/gpt-4" },
    ],
  });
  const none = (job, options) => run(doc, "nothing@example.com", job, { accounts: [], ...options });
  assert.equal(none("voice:chat"), "key/gpt-4-mini");
  assert.equal(none("voice:posts", { own: "key/gpt-4-mini" }), "key/gpt-4-nano");
  // A job of the conversation takes its voice's model and never another voice's stronger one.
  assert.equal(none("writing", { own: "key/gpt-4-mini" }), "key/gpt-4-mini");
  assert.equal(none("writing"), "no_model");
  assert.equal(none("writing", { own: "key/gpt-4-nano" }), "no_model");
  const onPlan = tenant({ voices: [{ id: "chat", softDefault: true, model: "claude/claude-opus-5" }] });
  assert.equal(run(onPlan, "nothing@example.com", "voice:chat", { accounts: [] }), "no_model");
  assert.equal(run(onPlan, "nothing@example.com", "writing", { accounts: [], own: "claude/claude-opus-5" }), "no_model");
});

test("a chat with a voice stays on the model Vera picked for it, keeps the administrator's model when its account is signed out, and a delegated voice talked to is the strong one", () => {
  const doc = tenant({ voices: [{ id: "chat", softDefault: true, model: "claude/claude-opus-5", subagents: { childVoices: ["posts"] } }, { id: "posts" }] });
  const email = "both@example.com";
  const held = (accounts) => modelsHeld(doc, email, { accounts });
  const talk = (job, options) => resolveModel(doc, job, { held: held(ACCOUNTS), talking: true, ...options });

  assert.equal(talk("voice:posts").ref, "claude/claude-opus-5");
  assert.equal(run(doc, email, "voice:posts"), "claude/claude-sonnet-5", "handed work, the faster one");
  assert.deepEqual(talk("voice:chat", { kept: "chatgpt/gpt-5-mini" }), { job: "voice:chat", ref: "chatgpt/gpt-5-mini", source: "chat" });
  // A model no longer theirs is not kept.
  assert.equal(talk("voice:chat", { kept: "key/gpt-4" }).ref, "claude/claude-opus-5");

  // The Claude account is signed out: the voice's model is still theirs, so the turn says so; a job beside the chat takes what works.
  const working = ACCOUNTS.filter((account) => account.service !== "claude");
  assert.equal(talk("voice:chat", { held: held(working), granted: held(ACCOUNTS) }).ref, "claude/claude-opus-5");
  assert.equal(run(doc, email, "voice:chat", { accounts: working }), "chatgpt/gpt-5");
  assert.equal(talk("voice:chat", { held: new Set(), granted: new Set() }).reason, "no_model");

  // A voice that names no model: the signed-out account is still the chat's, and a person with only the other plan gets theirs.
  const unnamed = tenant();
  const picked = (who) => resolveModel(unnamed, "voice:chat", { held: modelsHeld(unnamed, who, { accounts: working }), granted: modelsHeld(unnamed, who, { accounts: ACCOUNTS }), talking: true }).ref;
  assert.equal(picked(email), "claude/claude-opus-5");
  assert.equal(picked("chatgpt@example.com"), "chatgpt/gpt-5");
});

test("a chat keeps the person's choice when its account is signed out; handed work does not, and a delegated voice talked to reads no choice", () => {
  const doc = tenant();
  const email = "both@example.com";
  const all = modelsHeld(doc, email, { accounts: ACCOUNTS });
  const working = modelsHeld(doc, email, { accounts: ACCOUNTS.filter((account) => account.service !== "claude") });
  const choice = "claude/claude-haiku-4-5";
  const signedOut = (job, options) => resolveModel(doc, job, { held: working, granted: all, choice, ...options });

  assert.deepEqual(signedOut("voice:chat", { talking: true }), { job: "voice:chat", ref: choice, source: "person" });
  assert.equal(signedOut("voice:posts").source, "automatic");
  assert.deepEqual(resolveModel(doc, "voice:posts", { held: all, choice, talking: true }), { job: "voice:posts", ref: "claude/claude-opus-5", source: "automatic" });
  assert.equal(resolveModel(doc, "voice:posts", { held: all, choice }).ref, choice);
});

test("summaries and scheduled chats with no model chosen follow the conversation and the voice, and name one once somebody chose it", () => {
  const doc = tenant();
  const held = modelsHeld(doc, "claude@example.com", { accounts: ACCOUNTS });
  assert.deepEqual(resolveModel(doc, "summaries", { held }), { job: "summaries", ref: null, source: "follows" });
  assert.deepEqual(resolveModel(doc, "schedules", { held }), { job: "schedules", ref: null, source: "follows" });
  assert.deepEqual(resolveModel(doc, "summaries", { held, choice: "claude/claude-haiku-4-5" }), { job: "summaries", ref: "claude/claude-haiku-4-5", source: "person" });
  assert.equal(resolveModel(doc, "summaries", { held: new Set() }).reason, "no_model");
});

test("a job the head runs on the installation's key model has that model without a grant", () => {
  const titles = { model: "key/gpt-4-nano" };
  const doc = tenant({ models: { services: { titles, writing: titles } } });
  assert.equal(run(doc, "nothing@example.com", "titles", { accounts: [] }), "key/gpt-4-nano");
  // The writer's model is asked for by grant, as before.
  assert.equal(run(doc, "nothing@example.com", "writing", { accounts: [] }), "no_model");
});

test("a delegated run keeps its key model for a person who may talk to the voice handing the work, not to the one doing it", () => {
  const doc = {
    ...tenant({ voices: [{ id: "chat", softDefault: true, model: "key/gpt-4", subagents: { childVoices: ["posts"] } }, { id: "posts", model: "key/gpt-4", delegatedModel: "key/gpt-4-mini" }] }),
    access: { owner: "owner@example.com", member: { voices: ["chat"] } },
  };
  assert.equal(run(doc, "nothing@example.com", "voice:posts", { accounts: [] }), "key/gpt-4-mini");
});

test("only the title keeps to the chat's provider: the file's model for it counts there, the person's own choice anywhere", () => {
  const named = { model: "claude/claude-sonnet-5" };
  const doc = tenant({ models: { services: { titles: named, summaries: named, cards: named } } });
  const held = modelsHeld(doc, "both@example.com", { accounts: ACCOUNTS });
  const on = (job, options) => resolveModel(doc, job, { held, chat: "chatgpt/gpt-5", ...options });

  assert.deepEqual(on("titles"), { job: "titles", ref: "chatgpt/gpt-5-nano", source: "automatic" });
  assert.equal(on("titles", { chat: "claude/claude-opus-5" }).ref, "claude/claude-sonnet-5");
  assert.equal(on("titles", { choice: "claude/claude-sonnet-5" }).ref, "claude/claude-sonnet-5");
  for (const job of ["summaries", "cards", "quickPrompts"]) assert.equal(on(job).ref, "claude/claude-sonnet-5", job);
});

test("cards and quick prompts of a file that names no model for them stay on the installation's key default, whatever the chat is on", () => {
  const key = provider("key", "openai", ["gpt-4-nano", "gpt-4"]);
  const plan = provider("plan", "subscription", ["claude-haiku-4"], { service: "claude" });
  const doc = tenant({ providers: [key, plan], voices: [{ id: "chat", softDefault: true, model: "key/gpt-4" }] });
  const held = new Set(["key/gpt-4", "key/gpt-4-nano", "plan/claude-haiku-4"]);

  for (const job of ["cards", "quickPrompts"]) assert.equal(resolveModel(doc, job, { held, chat: "plan/claude-haiku-4" }).ref, "key/gpt-4-nano", job);
});

test("a delegated run and a helper keep the key default of a file that names none, whatever else the person's grants hold", () => {
  const key = provider("key", "openai", ["gpt-4-nano", "gpt-4-mini", "gpt-4"], { grants: [{ who: "some@example.com", models: ["gpt-4-nano"] }] });
  const doc = {
    ...tenant({ providers: [key], voices: [{ id: "chat", softDefault: true, subagents: { childVoices: ["posts"] } }, { id: "posts" }] }),
    servers: [{ name: "docs", gateUnclassified: true, readTools: ["read_doc"] }],
  };
  doc.voices[0].servers = ["docs"];
  // As the loader writes them: the default of each on the installation's provider.
  const loaded = { ...doc, voices: [{ ...doc.voices[0], model: "key/gpt-4" }, { ...doc.voices[1], model: "key/gpt-4", delegatedModel: "key/gpt-4-mini" }], models: { ...doc.models, routing: { readingAgent: "key/gpt-4-mini" } } };
  const run = (job) => resolveModel(doc, job, { held: modelsHeld(loaded, "some@example.com", { job }) }).ref;

  assert.equal(run("voice:posts"), "key/gpt-4-mini");
  assert.equal(run("reading"), "key/gpt-4-mini");
});

test("there is no answer for a job there is none of", () => {
  assert.equal(resolveModel(tenant(), "laundry", { held: new Set() }), null);
  assert.equal(resolveModel(tenant(), null, { held: new Set() }), null);
});
