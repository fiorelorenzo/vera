import { test } from "node:test";
import assert from "node:assert/strict";
import { ANTHROPIC, CHATGPT_PLAN, CLAUDE_PLAN, serviceTenant } from "../tenant/tenant-service-models.fixture.mjs";
import { ADA, GRACE, identityHeaders, personJobsDouble } from "./person-jobs.fixture.mjs";
import { createPersonJobs } from "./person-jobs.mjs";

const ASK = [{ role: "user", content: "Hello" }];

/** A proxy and providers that answer by protocol and record what was sent. */
function fakeModels(...statuses) {
  const calls = [];
  const fn = async (url, init) => {
    const body = JSON.parse(init.body);
    calls.push({ url, headers: init.headers, body });
    const status = statuses[calls.length - 1] ?? 200;
    const answer = url.endsWith("/chat/completions")
      ? { choices: [{ finish_reason: "stop", message: { content: "done" } }], usage: { prompt_tokens: 3, completion_tokens: 1 } }
      : { content: [{ type: "text", text: "done" }], stop_reason: "end_turn", usage: { input_tokens: 3, output_tokens: 1 } };
    return { ok: status < 400, status, json: async () => answer, text: async () => "limit" };
  };
  return Object.assign(fn, { calls });
}

const PREFIX = { ada: "a0000000000000000000000001", spare: "a0000000000000000000000002", grace: "a0000000000000000000000003" };

test("each person's job is paid by that person's account and by no other: the model and the accounts are theirs", async () => {
  const tenant = serviceTenant({ providers: [CLAUDE_PLAN, CHATGPT_PLAN], model: "claude-plan/claude-sonnet-4-6" });
  const model = fakeModels();
  const double = personJobsDouble({
    tenant,
    aud: "skills",
    model,
    people: {
      [ADA.email]: { ref: "claude-plan/claude-sonnet-4-6", accounts: [{ id: "claude-ada.json", prefix: PREFIX.ada }] },
      [GRACE.email]: { ref: "chatgpt-plan/gpt-5-codex", accounts: [{ id: "codex-grace.json", prefix: PREFIX.grace }] },
    },
  });
  try {
    for (const person of [ADA, GRACE]) {
      const session = await double.jobs.open({ job: "skills", person, background: true });
      await session.call({ messages: ASK });
    }
    assert.deepEqual(model.calls.map((call) => call.body.model), [`${PREFIX.ada}/claude-sonnet-4-6`, `${PREFIX.grace}/gpt-5-codex`]);
    assert.deepEqual(double.rows.map((row) => [row.userId, row.job, row.providerId, row.model, row.accountId, row.usage.inputTokens]), [
      [ADA.userId, "skills", "claude-plan", "claude-sonnet-4-6", "claude-ada.json", 3],
      [GRACE.userId, "skills", "chatgpt-plan", "gpt-5-codex", "codex-grace.json", 3],
    ], "each call is a row of its own person, naming the account that paid");
    assert.deepEqual(double.asked.map((ask) => [ask.email, ask.path, ask.query.background]), [
      [ADA.email, "/v1/accounts/model", "1"],
      [ADA.email, "/v1/accounts/route", "1"],
      [GRACE.email, "/v1/accounts/model", "1"],
      [GRACE.email, "/v1/accounts/route", "1"],
    ]);
  } finally {
    double.done();
  }
});

test("the next of the person's accounts answers when one is at its limit, and the error of the last hides prefixes and the key", async () => {
  const tenant = serviceTenant({ providers: [CLAUDE_PLAN], model: "claude-plan/claude-sonnet-4-6" });
  const model = fakeModels(429);
  const double = personJobsDouble({ tenant, aud: "skills", model, people: { [ADA.email]: { ref: "claude-plan/claude-sonnet-4-6", accounts: [{ id: "one", prefix: PREFIX.ada }, { id: "two", prefix: PREFIX.spare }] } } });
  try {
    await (await double.jobs.open({ job: "skills", person: ADA })).call({ messages: ASK });
    assert.deepEqual(double.rows.map((row) => row.accountId), ["two"], "the account that answered, not the first tried");
    assert.deepEqual(model.calls.map((call) => call.body.model), [`${PREFIX.ada}/claude-sonnet-4-6`, `${PREFIX.spare}/claude-sonnet-4-6`]);
    assert.equal(model.calls[1].headers["x-api-key"], double.apiKey);
  } finally {
    double.done();
  }
});

test("a job that cannot be paid for waits with the reason, and nothing is sent", async () => {
  const tenant = serviceTenant({ providers: [CLAUDE_PLAN], model: "claude-plan/claude-sonnet-4-6" });
  const model = fakeModels();
  const ref = "claude-plan/claude-sonnet-4-6";
  const open = async (answer, who = { person: ADA }) => {
    const double = personJobsDouble({ tenant, aud: "skills", model, people: { [ADA.email]: answer } });
    try {
      await double.jobs.open({ job: "skills", ...who });
      return null;
    } catch (err) {
      return [err.name, err.reason, err.message];
    } finally {
      double.done();
    }
  };
  assert.deepEqual((await open({ reason: "no_model" })).slice(0, 2), ["JobWaitingError", "no_model"]);
  const window = await open({ reason: "window", resetsAt: "2026-10-23T18:00:00Z" });
  assert.equal(window[1], "window");
  assert.match(window[2], /above 80% .* 2026-10-23 18:00 UTC/);
  assert.equal((await open({ ref, waiting: { resetsAt: null } }))[1], "window", "the route holds what the model let through");
  assert.match((await open({ ref, unavailable: [{ label: "ada@claude", state: "expired" }] }))[2], /ada@claude has to be signed in again/);
  assert.equal((await open({ ref }, { identity: identityHeaders(ADA, "websearch")["x-vera-identity"] }))[1], "no_identity", "an identity signed for another service is refused");
  assert.equal((await open({ ref }, { person: null }))[1], "no_identity");
  assert.equal(model.calls.length, 0);
});

test("a person's own key pays their job and nobody else's; switched off or removed mid-run, the job waits", async () => {
  const tenant = serviceTenant({ providers: [ANTHROPIC], model: "anthropic/claude-sonnet-5" });
  const model = fakeModels();
  const ref = "anthropic/claude-sonnet-5";
  const people = { [ADA.email]: { ref, ownKey: { own: true, key: "ada-own-key" } }, [GRACE.email]: { ref } };
  const double = personJobsDouble({ tenant, aud: "skills", model, people });
  try {
    const hers = await double.jobs.open({ job: "skills", person: ADA });
    await hers.call({ messages: ASK });
    await (await double.jobs.open({ job: "skills", person: GRACE })).call({ messages: ASK });
    assert.deepEqual(model.calls.map((call) => call.headers["x-api-key"]), ["ada-own-key", "key-of-ANTHROPIC_API_KEY"]);
    // The ledger row says which of the two the person's own key paid.
    assert.deepEqual(double.rows.map((row) => row.ownKey), [true, undefined]);
    for (const ownKey of [{ own: true, off: true, reason: "permission" }, { own: false }]) {
      people[ADA.email].ownKey = ownKey;
      await assert.rejects(hers.call({ messages: ASK }), { name: "JobWaitingError", reason: "own_key_off" });
    }
    assert.equal(model.calls.length, 2, "nothing was sent on the installation's key instead");
  } finally {
    double.done();
  }
});

test("a refusal of a person's own key is said as theirs, without the provider's words", async () => {
  const tenant = serviceTenant({ providers: [ANTHROPIC], model: "anthropic/claude-sonnet-5" });
  const double = personJobsDouble({ tenant, aud: "skills", model: fakeModels(401), people: { [ADA.email]: { ref: "anthropic/claude-sonnet-5", ownKey: { own: true, key: "ada-own-key" } } } });
  try {
    await assert.rejects((await double.jobs.open({ job: "skills", person: ADA })).call({ messages: ASK }), (error) => error.reason === "own_key_auth" && !/limit|ada-own-key/.test(error.message));
  } finally {
    double.done();
  }
});

test("with no Settings service the job runs on a key the tenant file grants the person, and on no plan", async () => {
  const tenant = serviceTenant({ providers: [ANTHROPIC], model: "anthropic/claude-sonnet-5" });
  tenant.features.settings = false;
  const model = fakeModels();
  const owner = { userId: ADA.userId, email: tenant.access.owner };
  const doc = { ...tenant, models: { ...tenant.models, services: {} } };
  const jobs = createPersonJobs({ tenant: () => tenant, aud: "skills", ledger: { record: async () => {} }, bearer: () => "k", identityKey: () => "k".repeat(32), document: () => doc, readCredentialFor: () => (name) => `key-of-${name}`, fetch: model });
  await (await jobs.open({ job: "skills", person: owner })).call({ messages: ASK });
  assert.equal(model.calls[0].url, "https://api.anthropic.com/v1/messages");
  assert.equal(model.calls[0].headers["x-api-key"], "key-of-ANTHROPIC_API_KEY");
  await assert.rejects(jobs.open({ job: "skills", person: GRACE }), { name: "JobWaitingError", reason: "no_model" });
});

test("a job for an agent of the person's own is asked for as the voice that lends it its model", async () => {
  const tenant = serviceTenant({ providers: [ANTHROPIC], model: "anthropic/claude-sonnet-5" });
  for (const voice of tenant.voices) voice.softDefault = false;
  Object.assign(tenant.voices[1], { softDefault: true, model: "anthropic/the-lenders" });
  const own = `own-${"a".repeat(24)}`;
  const double = personJobsDouble({ tenant, aud: "websearch", model: fakeModels(), people: { [ADA.email]: { ref: "anthropic/claude-sonnet-5" } } });
  try {
    await double.jobs.open({ job: "research", identity: identityHeaders(ADA, "websearch", { voice: own })["x-vera-identity"] });
    await double.jobs.open({ job: "research", identity: identityHeaders(ADA, "websearch")["x-vera-identity"], voice: own });
    assert.deepEqual(double.asked.filter((ask) => ask.path === "/v1/accounts/model").map((ask) => ask.query.own), ["anthropic/the-lenders", "anthropic/the-lenders"]);
  } finally {
    double.done();
  }
});

test("the voice of the conversation, named by the job or by the signed identity, says which chat provider comes first", async () => {
  const tenant = serviceTenant({ providers: [ANTHROPIC], model: "anthropic/claude-sonnet-5" });
  const voice = tenant.voices[0].id;
  const double = personJobsDouble({ tenant, aud: "websearch", model: fakeModels(), people: { [ADA.email]: { ref: "anthropic/claude-sonnet-5" } } });
  try {
    await double.jobs.open({ job: "research", identity: identityHeaders(ADA, "websearch", { voice })["x-vera-identity"] });
    await double.jobs.open({ job: "research", identity: identityHeaders(ADA, "websearch")["x-vera-identity"] });
    // The voice's model alone: the Settings service puts the person's own model for that voice before it.
    assert.deepEqual(double.asked.filter((ask) => ask.path === "/v1/accounts/model").map((ask) => [ask.query.own, ask.query.chat]), [["anthropic/claude-sonnet-5", undefined], [undefined, undefined]]);
  } finally {
    double.done();
  }
});

/** The product's vendor as these tests list it: at the address the model double answers on. */
const VENDOR = { id: "vendor-anthropic", kind: "anthropic", models: [{ id: "claude-opus-5" }, { id: "claude-haiku-4-5" }] };

test("a person account's job is paid by their own key or waits: no grant, no plan and no key of the installation's pays it", async () => {
  const stranger = { userId: "f".repeat(24), address: "pat@outside.test", outside: true };
  for (const [provider, ref] of [[ANTHROPIC, "anthropic/claude-sonnet-5"], [CLAUDE_PLAN, "claude-plan/claude-sonnet-4-6"]]) {
    const tenant = serviceTenant({ providers: [provider], model: ref });
    const model = fakeModels();
    const people = { [stranger.address]: { ref, accounts: [{ id: "claude-pat.json", prefix: PREFIX.spare }] } };
    const double = personJobsDouble({ tenant, aud: "skills", model, people });
    try {
      await assert.rejects(double.jobs.open({ job: "skills", person: stranger }), { name: "JobWaitingError", reason: "own_key_needed" });
      people[stranger.address] = { reason: "no_model" };
      await assert.rejects(double.jobs.open({ job: "skills", person: stranger }), { name: "JobWaitingError", reason: "own_key_needed" });
      tenant.features.settings = false;
      await assert.rejects(double.jobs.open({ job: "skills", person: stranger }), { name: "JobWaitingError", reason: "own_key_needed" });
      assert.equal(model.calls.length, 0);
      assert.ok(!double.asked.some((ask) => ask.path === "/v1/accounts/route"), "no plan account is even asked for");
    } finally {
      double.done();
    }
  }
});

test("a person account with their own key pays with it, on that vendor's smallest model, and the job waits once it is removed", async () => {
  const stranger = { userId: "f".repeat(24), address: "pat@outside.test", outside: true };
  const tenant = serviceTenant({ providers: [ANTHROPIC], model: "anthropic/claude-sonnet-5" });
  const model = fakeModels();
  const people = { [stranger.address]: { ownKey: { own: true, key: "pat-own-key" } } };
  const double = personJobsDouble({ tenant, aud: "memory", model, people, vendors: [VENDOR] });
  try {
    const session = await double.jobs.open({ job: "memory", person: stranger });
    await session.call({ messages: ASK });
    assert.equal(session.modelId, "claude-haiku-4-5");
    assert.deepEqual([...new Set(double.asked.map((ask) => ask.version))], ["v3"], "the service says it asks for somebody outside");
    assert.deepEqual([...new Set(double.asked.map((ask) => ask.path))], ["/v1/accounts/own-key"], "no model, grant or plan of the installation is asked for");
    people[stranger.address].ownKey = { own: false };
    await assert.rejects(session.call({ messages: ASK }), { name: "JobWaitingError", reason: "own_key_needed" });
    assert.deepEqual(model.calls.map((call) => call.headers["x-api-key"]), ["pat-own-key"]);
  } finally {
    double.done();
  }
});
