// The model catalog. A real tenant, real store and vault; the provider is a server on loopback that stands in for the
// OpenAI-compatible service (only the transport is pointed at it, the address policy still judges a public address) and the subscription
// proxy is a fake `fetch`. What is asserted is what a person or an administrator can observe: what the catalog says, what is offered to whom,
// and what stays in the tenant file.
import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { parse as parseYaml } from "yaml";
import { modelsOf } from "../../tenant/capabilities.mjs";
import { modelChoices } from "../../providers/model-providers.mjs";
import { parseTenantText } from "../../tenant/tenant.mjs";
import { API_KEY_FILE } from "../../providers/subscription-proxy.mjs";
import { ADMIN, EDITOR, READER, makeSettings } from "./test-support.mjs";
import { reconcile } from "./catalog.mjs";

// Invented per run, so no value that looks like a key is committed (gitleaks).
const KEY = `key-${Math.random().toString(36).slice(2)}-${Math.random().toString(36).slice(2)}-abcdef`;
const LOCAL = { id: "local", kind: "openai-compatible", label: "Local", baseURL: "https://llm.example.com/v1", credential: "CONN_LOCAL_KEY", models: [{ id: "local-1", label: "Local one" }, { id: "local-2", label: "Local two" }] };
const CHATGPT = { id: "chatgpt", kind: "subscription", service: "codex", label: "ChatGPT", models: [{ id: "gpt-6-luna", label: "GPT-6 Luna" }] };
const PROXY_KEY = "client-key-for-the-test-0123456789abcdef";

/** A provider on loopback whose list the test sets: `upstream.ids` is what `GET /models` answers, `upstream.status` what it answers with, `upstream.delayMs` how long it takes. */
async function upstream(t, ids) {
  const state = { ids, status: 200, seen: [], delayMs: 0 };
  const server = http.createServer((req, res) => {
    // Anthropic's own address answers the fixture's list, so a keyed `claude` provider is read and finds nothing new.
    const ids = req.headers["x-upstream-host"] === "api.anthropic.com" ? ["claude-sonnet-5", "claude-opus-5"] : state.ids;
    state.seen.push({ url: req.url, authorization: req.headers.authorization, host: req.headers["x-upstream-host"] });
    setTimeout(() => res.writeHead(state.status, { "content-type": "application/json" }).end(JSON.stringify({ data: ids.map((id) => ({ id })) })), state.delayMs);
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise((resolve) => (server.closeAllConnections?.(), server.close(resolve))));
  const port = server.address().port;
  state.transport = (url, opts, cb) => http.request({ host: "127.0.0.1", port, path: url.pathname + url.search, method: opts.method, headers: { ...opts.headers, "x-upstream-host": url.hostname }, signal: opts.signal, agent: false }, cb);
  return state;
}

async function withLocal(t, ids = ["local-1", "local-2", "embed-1"], options = {}) {
  const up = await upstream(t, ids);
  const s = await makeSettings({ modelTransport: up.transport, ...options });
  t.after(s.cleanup);
  await s.settings.change(ADMIN, { ops: [{ op: "set", path: ["credentials", "CONN_LOCAL_KEY"], value: "conn-local-key.secret" }, { op: "append", path: ["models", "providers"], value: LOCAL }], credentials: [{ ref: "CONN_LOCAL_KEY", action: "set", value: KEY }, { ref: "ANTHROPIC_API_KEY", action: "set", value: KEY }] });
  return { s, up };
}

const catalogOf = async (s, id = "local") => (await s.settings.state(ADMIN)).modelCatalog.providers.find((p) => p.id === id);
const rowOf = (provider, id) => provider.models.find((m) => m.id === id);
const yamlOf = (s) => readFileSync(join(s.dir, "tenant.yaml"), "utf8");

test("reconcile: the first answer is the baseline, a later one marks new and gone, and a failed or empty one changes nothing", () => {
  const keep = new Set(["a"]);
  const first = reconcile(undefined, { ok: true, models: [{ id: "a", label: "A" }, { id: "b" }] }, "2026-10-01T00:00:00Z", keep);
  assert.deepEqual(first.added, [], "the baseline marks nothing new");
  assert.equal(first.record.models.b.new, undefined);
  const second = reconcile(first.record, { ok: true, models: [{ id: "a" }, { id: "b" }, { id: "c" }] }, "2026-10-02T00:00:00Z", keep);
  assert.deepEqual(second.added, ["c"]);
  assert.equal(second.record.models.c.new, true);
  assert.equal(second.record.models.a.label, "A", "a label already known is kept when the list gives none");
  const third = reconcile(second.record, { ok: true, models: [{ id: "b" }, { id: "c" }] }, "2026-10-03T00:00:00Z", keep);
  assert.deepEqual(third.gone, ["a"]);
  assert.equal(third.record.models.a.goneAt, "2026-10-03T00:00:00Z");
  assert.equal(third.record.models.c.new, true, "new stays until somebody acts");
  const failed = reconcile(third.record, { ok: false, code: "timeout" }, "2026-10-04T00:00:00Z", keep);
  assert.deepEqual([failed.record.ok, failed.record.code, failed.gone, failed.added], [false, "timeout", [], []]);
  assert.deepEqual(failed.record.models, third.record.models);
  const empty = reconcile(third.record, { ok: true, models: [] }, "2026-10-05T00:00:00Z", keep);
  assert.deepEqual([empty.record.ok, empty.record.code], [false, "empty"], "an empty list is a provider failing, not every model going");
  assert.equal(empty.record.models.b.goneAt, undefined);
  const back = reconcile(third.record, { ok: true, models: [{ id: "a" }, { id: "b" }] }, "2026-10-06T00:00:00Z", keep);
  assert.equal(back.record.models.a.goneAt, undefined, "a model listed again is no longer gone");
  const forgotten = reconcile(third.record, { ok: true, models: [{ id: "b" }] }, "2026-10-06T00:00:00Z", new Set());
  assert.equal(forgotten.record.models.c, undefined, "a model nobody enabled that went leaves no record");
});

test("a refresh reads the provider's list with its vault key; the first is the baseline, nothing is offered, and a model added upstream is new and still offered to nobody", async (t) => {
  const { s, up } = await withLocal(t);
  const before = yamlOf(s);
  const first = await s.settings.refreshModels(ADMIN, { provider: "local" });
  assert.deepEqual(first.providers.map(({ id, ok, listed, added, gone }) => ({ id, ok, listed, added, gone })), [{ id: "local", ok: true, listed: 3, added: [], gone: [] }]);
  assert.equal(up.seen[0].authorization, `Bearer ${KEY}`);
  let local = await catalogOf(s);
  assert.deepEqual(local.counts, { enabled: 2, new: 0, available: 1, hidden: 0, retired: 0 });
  assert.deepEqual(rowOf(local, "embed-1"), { id: "embed-1", label: "embed-1", enabled: false, upstream: "listed", new: false, hidden: false, retired: false, uses: [], givenTo: [] });

  up.ids = ["local-1", "local-2", "embed-1", "local-3"];
  const second = await s.settings.refreshModels(ADMIN, { provider: "local" });
  assert.deepEqual(second.providers[0].added, ["local-3"]);
  local = await catalogOf(s);
  assert.equal(rowOf(local, "local-3").new, true);
  assert.equal(rowOf(local, "local-3").enabled, false);
  assert.equal(local.models[2].id, "local-3", "new models come right after the enabled ones");
  assert.equal(yamlOf(s), before, "a refresh writes nothing into the tenant file");
  const config = parseYaml(yamlOf(s));
  assert.ok(!config.models.providers.at(-1).models.some((m) => m.id === "local-3"));
  // What people are offered is the tenant's provider lists, which a refresh never touches.
  const tenant = parseTenantText(yamlOf(s), "tenant.yaml");
  assert.ok(!modelChoices(tenant).find((p) => p.id === "local").models.some((m) => m.id === "local-3"));
  assert.ok(!JSON.stringify([first, second, await s.settings.state(ADMIN)]).includes(KEY));
});

test("enabling a new model is an ordinary change to the provider's list; it then stops being new and, given to a role, reaches that role's members only", async (t) => {
  const { s, up } = await withLocal(t);
  await s.settings.refreshModels(ADMIN, { provider: "local" });
  up.ids.push("local-3");
  await s.settings.refreshModels(ADMIN, { provider: "local" });
  const at = parseYaml(yamlOf(s)).models.providers.findIndex((p) => p.id === "local");
  const owner = "owner@example.com";
  await s.settings.change(ADMIN, { ops: [{ op: "append", path: ["models", "providers", at, "models"], value: { id: "local-3", label: "Local three" } }] });
  await s.settings.change(ADMIN, { ops: [{ op: "set", path: ["roles"], value: [{ name: "support", capabilities: {}, members: ["sam@example.com"], models: ["local/local-3"] }] }] });
  const local = await catalogOf(s);
  assert.equal(rowOf(local, "local-3").enabled, true);
  assert.equal(rowOf(local, "local-3").new, false);
  assert.deepEqual(rowOf(local, "local-3").givenTo, [{ kind: "role", name: "support" }]);
  assert.equal(local.counts.new, 0);
  // The head reads who may pick what from the file (`access-export.mjs`); the test sets an owner in memory.
  const tenant = { ...parseTenantText(yamlOf(s), "tenant.yaml") };
  tenant.access = { ...tenant.access, owner };
  assert.deepEqual(modelsOf(tenant, "sam@example.com"), ["local/local-3"], "the role's member may pick it");
  assert.deepEqual(modelsOf(tenant, "someone@example.com"), [], "a person in no role may not");
  assert.deepEqual(modelsOf(tenant, owner), ["*"], "an administrator may pick everything enabled");
  assert.ok(modelChoices(tenant).find((p) => p.id === "local").models.some((m) => m.id === "local-3"));
});

test("a model the provider stops listing is retired, not removed: the voices that use it are named, the tenant file is untouched, and listing it again clears the flag", async (t) => {
  const { s, up } = await withLocal(t);
  // A voice and the routing use local-2: the change that moves them is the administrator's, never the refresh's.
  await s.settings.change(ADMIN, { ops: [{ op: "set", path: ["voices", 0, "model"], value: "local/local-2" }] });
  await s.settings.refreshModels(ADMIN, { provider: "local" });
  const before = yamlOf(s);
  up.ids = ["local-1", "embed-1"];
  const answer = await s.settings.refreshModels(ADMIN, { provider: "local" });
  assert.deepEqual(answer.providers[0].gone, ["local-2"]);
  const state = await s.settings.state(ADMIN);
  const row = rowOf(state.modelCatalog.providers.find((p) => p.id === "local"), "local-2");
  assert.equal(row.retired, true);
  assert.equal(row.upstream, "gone");
  assert.ok(row.uses.some((use) => use.kind === "voice"), "the voice that uses it is named");
  assert.equal(state.modelCatalog.retired.length, 1);
  assert.deepEqual(state.modelCatalog.retired[0].ref, "local/local-2");
  assert.equal(state.modelCatalog.retired[0].uses[0].kind, "voice");
  assert.equal(yamlOf(s), before, "nothing was removed or rewritten: the voice keeps the model it has");
  assert.equal(state.config.voices[0].model, "local/local-2");

  up.ids = ["local-1", "local-2", "embed-1"];
  await s.settings.refreshModels(ADMIN, { provider: "local" });
  assert.equal((await catalogOf(s)).counts.retired, 0);
  assert.equal((await s.settings.state(ADMIN)).modelCatalog.retired.length, 0);
});

test("a provider that fails or answers with nothing keeps the catalog as it was and says why", async (t) => {
  const { s, up } = await withLocal(t);
  await s.settings.refreshModels(ADMIN, { provider: "local" });
  up.status = 401;
  const refused = await s.settings.refreshModels(ADMIN, { provider: "local" });
  assert.deepEqual([refused.providers[0].ok, refused.providers[0].code], [false, "auth"]);
  let local = await catalogOf(s);
  assert.deepEqual([local.ok, local.code, local.counts.available], [false, "auth", 1]);
  up.status = 200;
  up.ids = [];
  const empty = await s.settings.refreshModels(ADMIN, { provider: "local" });
  assert.equal(empty.providers[0].code, "empty");
  local = await catalogOf(s);
  assert.equal(local.counts.retired, 0, "an empty list retires nothing");
});

test("a provider with nothing to read from here (Bedrock signs with the machine's own access) is not listable, and an unknown provider is a 404", async (t) => {
  const { s } = await withLocal(t);
  await s.settings.change(ADMIN, { ops: [{ op: "append", path: ["models", "providers"], value: { id: "aws", kind: "bedrock", label: "AWS", region: "eu-west-1", models: [{ id: "eu.model", label: "M" }] } }] });
  const all = await s.settings.refreshModels(ADMIN);
  assert.deepEqual(all.providers.map((p) => [p.id, p.ok, p.code ?? null]), [["claude", true, null], ["local", true, null], ["aws", false, "not_listable"]]);
  const view = (await s.settings.state(ADMIN)).modelCatalog.providers;
  assert.deepEqual(view.map((p) => [p.id, p.listable]), [["claude", true], ["local", true], ["aws", false]]);
  await assert.rejects(s.settings.refreshModels(ADMIN, { provider: "ghost" }), { status: 404 });
});

test("hide takes a model out of new and out of the way, show brings it back, seen only clears new; each needs settings.write", async (t) => {
  const { s, up } = await withLocal(t);
  await s.settings.refreshModels(ADMIN, { provider: "local" });
  up.ids.push("x-1", "x-2");
  await s.settings.refreshModels(ADMIN, { provider: "local" });
  assert.equal((await catalogOf(s)).counts.new, 2);
  await s.settings.catalogAction(ADMIN, { action: "hide", provider: "local", models: ["x-1"] });
  await s.settings.catalogAction(ADMIN, { action: "seen", provider: "local", models: ["x-2"] });
  let local = await catalogOf(s);
  assert.deepEqual(local.counts, { enabled: 2, new: 0, available: 2, hidden: 1, retired: 0 });
  assert.equal(local.models.at(-1).id, "x-1", "hidden models come last");
  await s.settings.catalogAction(ADMIN, { action: "show", provider: "local", models: ["x-1"] });
  local = await catalogOf(s);
  assert.deepEqual([local.counts.hidden, local.counts.available], [0, 3]);
  await assert.rejects(s.settings.catalogAction(READER, { action: "hide", provider: "local", models: ["x-1"] }), { status: 403 });
  await assert.rejects(s.settings.refreshModels(READER, {}), { status: 403 });
  await assert.rejects(s.settings.catalogAction(ADMIN, { action: "burn", provider: "local", models: ["x-1"] }), { status: 422 });
});

test("the catalog is readable with settings.read and a refresh is audited without any key", async (t) => {
  const { s } = await withLocal(t);
  await s.settings.refreshModels(EDITOR, { provider: "local" });
  assert.ok((await s.settings.state(READER)).modelCatalog.providers.length > 0);
  const log = readFileSync(join(s.state, "audit.jsonl"), "utf8");
  assert.match(log, /"action":"models.refresh"/);
  assert.ok(!log.includes(KEY));
});

test("a plan provider is read from the subscription proxy's own list, per service, with the proxy's client key and no prefix left in an id", async (t) => {
  const seen = [];
  const proxyFetch = async (url, init) => {
    seen.push({ url: String(url), authorization: init.headers.authorization });
    const listed = [
      ["uaaaaaaaaaaaaaaaaaaaaaaaa/claude-opus-5", "anthropic"],
      ["uaaaaaaaaaaaaaaaaaaaaaaaa/gpt-6-luna", "openai"],
      ["ubbbbbbbbbbbbbbbbbbbbbbbb/gpt-6-luna", "openai"],
      ["uaaaaaaaaaaaaaaaaaaaaaaaa/gpt-5.6-terra", "openai"],
      ["uaaaaaaaaaaaaaaaaaaaaaaaa/gpt-image-2", "openai"],
    ];
    return new Response(JSON.stringify({ object: "list", data: listed.map(([id, owned_by]) => ({ id, object: "model", owned_by })) }), { status: 200 });
  };
  const s = await makeSettings({ proxyFetch });
  t.after(s.cleanup);
  await s.settings.change(ADMIN, { ops: [{ op: "set", path: ["features", "subscriptionProxy"], value: true }, { op: "append", path: ["models", "providers"], value: CHATGPT }] });
  mkdirSync(join(s.clients, "homebase"), { recursive: true });
  writeFileSync(join(s.clients, "homebase", API_KEY_FILE), `${PROXY_KEY}\n`, { mode: 0o600 });
  const answer = await s.settings.refreshModels(ADMIN, { provider: "chatgpt" });
  assert.equal(answer.providers[0].ok, true);
  assert.deepEqual(seen.map((c) => [new URL(c.url).pathname, c.authorization]), [["/v1/models", `Bearer ${PROXY_KEY}`]]);
  const plan = await catalogOf(s, "chatgpt");
  assert.deepEqual(plan.models.map((m) => m.id), ["gpt-6-luna", "gpt-5.6-terra"], "the ChatGPT plan's models only: no Claude model, no image model, no duplicate across people");
  assert.ok(plan.models.every((m) => !m.id.includes("/")));
  assert.ok(!JSON.stringify(await s.settings.state(ADMIN)).includes("uaaaaaaaaaaaaaaaaaaaaaaaa"), "a person's prefix is never shown");
});

test("a plan with no signed-in account (an empty list) or no proxy key is a failed read, not a catalog of nothing", async (t) => {
  const s = await makeSettings({ proxyFetch: async () => new Response(JSON.stringify({ data: [] }), { status: 200 }) });
  t.after(s.cleanup);
  await s.settings.change(ADMIN, { ops: [{ op: "set", path: ["features", "subscriptionProxy"], value: true }, { op: "append", path: ["models", "providers"], value: CHATGPT }] });
  const noKey = await s.settings.refreshModels(ADMIN, { provider: "chatgpt" });
  assert.equal(noKey.providers[0].code, "not_configured");
  mkdirSync(join(s.clients, "homebase"), { recursive: true });
  writeFileSync(join(s.clients, "homebase", API_KEY_FILE), `${PROXY_KEY}\n`, { mode: 0o600 });
  const empty = await s.settings.refreshModels(ADMIN, { provider: "chatgpt" });
  assert.equal(empty.providers[0].code, "empty");
  assert.equal((await catalogOf(s, "chatgpt")).counts.available, 0);
});

test("listPlanModels answers a plan's models by service with settings.write, records nothing, and says why when the proxy fails", async (t) => {
  let fail = false;
  const proxyFetch = async () => {
    if (fail) return new Response("{}", { status: 401 });
    const listed = [["uaaaaaaaaaaaaaaaaaaaaaaaa/claude-opus-5", "anthropic"], ["uaaaaaaaaaaaaaaaaaaaaaaaa/gpt-6-luna", "openai"]];
    return new Response(JSON.stringify({ object: "list", data: listed.map(([id, owned_by]) => ({ id, object: "model", owned_by })) }), { status: 200 });
  };
  const s = await makeSettings({ proxyFetch });
  t.after(s.cleanup);
  mkdirSync(join(s.clients, "homebase"), { recursive: true });
  writeFileSync(join(s.clients, "homebase", API_KEY_FILE), `${PROXY_KEY}\n`, { mode: 0o600 });
  const before = readFileSync(join(s.state, "audit.jsonl"), "utf8");
  assert.deepEqual(await s.settings.listPlanModels(EDITOR, { service: "codex" }), { service: "codex", ok: true, models: [{ id: "gpt-6-luna" }] });
  assert.deepEqual((await s.settings.listPlanModels(ADMIN, { service: "claude" })).models, [{ id: "claude-opus-5" }]);
  assert.equal(readFileSync(join(s.state, "audit.jsonl"), "utf8"), before, "read only: no audit entry");
  await assert.rejects(s.settings.listPlanModels(READER, { service: "claude" }), { status: 403 });
  await assert.rejects(s.settings.listPlanModels(ADMIN, { service: "bedrock" }), { status: 422, code: "invalid" });
  fail = true;
  const failed = await s.settings.listPlanModels(ADMIN, { service: "claude" });
  assert.deepEqual([failed.ok, failed.models, typeof failed.code], [false, [], "string"]);
});

test("the schedule reads every provider that was not read within the day, once at start, and stops when told", async (t) => {
  const { s, up } = await withLocal(t);
  assert.equal((await catalogOf(s)).checkedAt, null, "nothing was read yet");
  // A read slower than the tick: the ticks that come while it runs must not start a second one.
  up.delayMs = 100;
  const stop = s.settings.scheduleModelRefresh({ tickMs: 20 });
  t.after(stop);
  for (let tries = 0; tries < 100 && (await catalogOf(s)).checkedAt === null; tries += 1) await new Promise((resolve) => setTimeout(resolve, 20));
  const local = await catalogOf(s);
  assert.equal(local.ok, true);
  assert.equal(local.counts.available, 1);
  const reads = up.seen.length;
  await new Promise((resolve) => setTimeout(resolve, 250));
  assert.equal(up.seen.length, reads, "a provider read within the day is not read again");
  assert.equal(new Set(up.seen.map((r) => `${r.host}${r.url}`)).size, up.seen.length, "each provider was read once, though ticks came while the read ran");
  s.settings.stopModelRefresh();
});

test("a scheduled read that finds a model new or gone is one audit entry with no actor", async (t) => {
  const { s, up } = await withLocal(t);
  await s.settings.refreshModels(ADMIN, { provider: "local" });
  up.ids = ["local-1", "local-2", "embed-1", "fresh-1"];
  // Older than a day, so the schedule reads it again.
  const stop = s.settings.scheduleModelRefresh({ tickMs: 20, maxAgeMs: 0 });
  t.after(stop);
  for (let tries = 0; tries < 100 && (await catalogOf(s)).counts.new === 0; tries += 1) await new Promise((resolve) => setTimeout(resolve, 20));
  s.settings.stopModelRefresh();
  assert.equal((await catalogOf(s)).counts.new, 1);
  const entries = s.audit.list({ limit: 20 }).filter((e) => e.action === "models.refresh" && e.target === "schedule");
  assert.equal(entries.length, 1);
  assert.equal(entries[0].actor, null);
  assert.equal(entries[0].detail.added, 1);
});
