// A person's own API key of a model provider: added under the permission after one real call, spent by them alone, switched off by the permission or a
// moved provider, erased with them, and in no answer, audit entry, index or log. The try runs against a real HTTP server; the rest of the Accounts API
// around it is the real one.
import { test } from "node:test";
import assert from "node:assert/strict";
import { createServer as createHttp } from "node:http";
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { isEnvelope } from "../../secrets/vault.mjs";
import { OWNER, ANN, BOB, rig } from "./accounts-test-support.mjs";
import { createOwnKeys, createKeyTry, ownKeyFile } from "./own-keys.mjs";
import { censusOf } from "./secret-census.mjs";
import { createServer } from "./http.mjs";

const SECRET = `sk-ann-${"a".repeat(32)}`;
const AT = "http://127.0.0.1:9/v1";

const tenantWith = (address = AT) => ({
  id: "example",
  features: { subscriptionProxy: true },
  access: { owner: OWNER.email, member: { models: [], voices: ["none"] } },
  roles: [{ name: "payers", members: [ANN.email, BOB.email], models: [], voices: ["helper"], grants: ["accounts.key"] }],
  models: { providers: [{ id: "compat", kind: "openai-compatible", label: "Compat", baseURL: address, models: [{ id: "small", label: "Small" }, { id: "large", label: "Large" }] }] },
  voices: [{ id: "helper", model: "compat/small" }],
});

/** The Accounts API with the own keys beside it, on one folder; `refusal` is what the provider says to the next try (null: it answers). */
async function start(t, { tenant = tenantWith(), tryKey, now } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "own-keys-"));
  const env = { VERA_VAULT_KEY_FILE: join(dir, "vault.key") };
  const state = { tenant, refusal: null, tried: [] };
  const audited = [];
  const ownKeys = createOwnKeys({
    audit: { record: (entry) => audited.push(entry) },
    env,
    tenantNow: async () => state.tenant,
    credentialRoot: () => dir,
    now,
    tryKey: tryKey ?? (async ({ provider, model, key }) => (state.tried.push({ provider: provider.id, model, key }), state.refusal)),
  });
  const r = await rig({ tenant, ownKeys, tenantNow: async () => state.tenant, docNow: async () => state.tenant });
  t.after(async () => {
    await r.done();
    rmSync(dir, { recursive: true, force: true });
  });
  return { r, ownKeys, dir, env, state, audited, add: (person, key = SECRET) => ownKeys.add(person, { provider: "compat", key }) };
}

test("a provider renamed under a person's key refuses their calls on it, and nothing else pays until they remove the key", async (t) => {
  const { r, add, ownKeys, state } = await start(t);
  await add(ANN);
  const [compat] = state.tenant.models.providers;
  const renamed = { ...state.tenant, models: { ...state.tenant.models, providers: [{ ...compat, id: "compat-2" }] } };
  state.tenant = renamed;
  assert.deepEqual(await ownKeys.read(ANN, "compat-2"), { provider: "compat-2", own: true, off: true, reason: "changed" });
  assert.deepEqual(await ownKeys.read(BOB, "compat-2"), { provider: "compat-2", own: false });
  assert.deepEqual((await r.accounts.list(ANN)).keys.mine.map((key) => [key.provider, key.state]), [["compat", "off"]]);
  await ownKeys.remove(ANN, "compat");
  assert.deepEqual(await ownKeys.read(ANN, "compat-2"), { provider: "compat-2", own: false });
});

test("only the person who added a key spends it; everyone else, the administrator included, is told at most that they have one", async (t) => {
  const { r, add, ownKeys, dir, audited, state } = await start(t);
  assert.deepEqual((await r.accounts.list(ANN)).keys, { offered: [{ provider: "compat", label: "Compat", kind: "openai-compatible" }], mine: [] });

  await add(ANN);
  assert.deepEqual(state.tried, [{ provider: "compat", model: "small", key: SECRET }]);
  assert.deepEqual(await ownKeys.read(ANN, "compat"), { provider: "compat", own: true, key: SECRET });
  for (const other of [BOB, OWNER]) assert.deepEqual(await ownKeys.read(other, "compat"), { provider: "compat", own: false });

  // Ann's picker offers every model of the provider on her key; Bob's is what it was.
  const hers = (await r.accounts.choices(ANN)).groups.find((group) => group.providerId === "compat");
  assert.deepEqual([hers.own, hers.models.map((model) => model.id)], [true, ["small", "large"]]);
  assert.equal((await r.accounts.choices(BOB)).groups.some((group) => group.own), false);
  // An administrator previewing her picker learns nothing of her key.
  assert.equal((await r.accounts.choices(OWNER, { person: ANN.email })).groups.some((group) => group.own), false);

  const [mine, bobs, admins] = await Promise.all([r.accounts.list(ANN), r.accounts.list(BOB), r.accounts.list(OWNER)]);
  assert.deepEqual(mine.keys.mine.map((key) => [key.provider, key.state]), [["compat", "ok"]]);
  assert.deepEqual(bobs.keys.mine, []);
  assert.equal(bobs.keys.holders, undefined);
  assert.deepEqual([admins.keys.mine, admins.keys.holders], [[], [ANN.email]]);

  // The sealed file is the only place the key is in, and there it is an envelope: not the index, not an answer, not the audit.
  const sealed = readFileSync(join(dir, ownKeyFile(ANN.userId, "compat")), "utf8");
  assert.ok(isEnvelope(sealed));
  const everything = JSON.stringify([mine, bobs, admins, audited, readdirSync(join(dir, "own-keys")).map((name) => readFileSync(join(dir, "own-keys", name), "utf8"))]);
  assert.doesNotMatch(everything, /sk-ann-/);
  // What the installation says it holds names whose it is and where, never what it says.
  const record = censusOf({ tenant: state.tenant, roots: { credentials: dir, clients: dir, data: dir } }).find((each) => each.origin === "own-key");
  assert.deepEqual([record.class, record.owner, record.store.path], ["personal", ANN.email, ownKeyFile(ANN.userId, "compat")]);
  assert.doesNotMatch(JSON.stringify(record), /sk-ann-/);
});

test("a key the provider refuses is not saved, and the refusal says why without the key", async (t) => {
  const { r, add, dir, audited, state } = await start(t);
  state.refusal = "no_credit";
  await assert.rejects(add(ANN), (error) => error.code === "own_key_no_credit" && error.status === 422 && /no credit/.test(error.message) && !error.message.includes(SECRET));
  assert.equal(existsSync(join(dir, "own-keys")), false);
  assert.deepEqual((await r.accounts.list(ANN)).keys.mine, []);
  assert.doesNotMatch(JSON.stringify(audited), /sk-ann-/);
});

test("adding takes the permission, and a provider the role reaches", async (t) => {
  const { ownKeys, state, add } = await start(t);
  state.tenant.roles[0].grants = [];
  await assert.rejects(add(ANN), (error) => error.status === 403 && /permission/.test(error.message));
  state.tenant.roles[0].grants = ["accounts.key"];
  state.tenant.roles[0].voices = ["none"];
  await assert.rejects(add(ANN), (error) => error.status === 403 && /no model/.test(error.message));
  await assert.rejects(ownKeys.add(ANN, { provider: "nowhere", key: SECRET }), (error) => error.status === 403);
  assert.deepEqual(state.tried, []);
});

test("taking the permission away switches the key off at the next request; the person can still remove it", async (t) => {
  const { r, add, ownKeys, state, dir } = await start(t);
  await add(ANN);
  state.tenant.roles[0].grants = [];

  assert.deepEqual(await ownKeys.read(ANN, "compat"), { provider: "compat", own: true, off: true, reason: "permission" });
  const listed = await r.accounts.list(ANN);
  assert.deepEqual([listed.keys.offered, listed.keys.mine.map((key) => [key.state, key.reason])], [[], [["off", "permission"]]]);
  assert.equal((await r.accounts.choices(ANN)).groups.some((group) => group.own), false);

  await ownKeys.remove(ANN, "compat");
  assert.deepEqual(await ownKeys.read(ANN, "compat"), { provider: "compat", own: false });
  assert.equal(existsSync(join(dir, ownKeyFile(ANN.userId, "compat"))), false);
  await assert.rejects(ownKeys.remove(BOB, "compat"), (error) => error.status === 404);
});

test("a key tried against one address is never sent to another", async (t) => {
  const { add, ownKeys, state } = await start(t);
  await add(ANN);
  state.tenant.models.providers[0].baseURL = "http://127.0.0.1:10/v1";
  assert.deepEqual(await ownKeys.read(ANN, "compat"), { provider: "compat", own: true, off: true, reason: "changed" });
});

test("erasing a person takes their keys and leaves the others'", async (t) => {
  const { r, add, ownKeys, dir } = await start(t);
  await add(ANN);
  await add(BOB, `sk-bob-${"b".repeat(32)}`);
  const person = { userId: ANN.userId, email: ANN.email, addresses: [ANN.email] };
  assert.equal(await r.accounts.countPerson(person), 1);
  assert.equal((await r.accounts.erasePerson(person)).removed, 1);
  assert.equal(await r.accounts.countPerson(person), 0);
  assert.equal(existsSync(join(dir, ownKeyFile(ANN.userId, "compat"))), false);
  assert.deepEqual(await ownKeys.read(ANN, "compat"), { provider: "compat", own: false });
  assert.equal((await ownKeys.read(BOB, "compat")).own, true);
});

test("the try is one small call to the provider's own address, and a redirect is not followed with the key", async (t) => {
  const seen = [];
  const provider = createHttp((req, res) => {
    let body = "";
    req.on("data", (chunk) => (body += chunk));
    req.on("end", () => {
      seen.push({ url: req.url, auth: req.headers.authorization, body: JSON.parse(body) });
      const key = req.headers.authorization.slice(7);
      if (key === "bad") return res.writeHead(401).end(JSON.stringify({ error: { message: "nope" } }));
      if (key === "broke") return res.writeHead(429).end(JSON.stringify({ error: { code: "insufficient_quota" } }));
      if (key === "away") return res.writeHead(302, { location: "http://127.0.0.1:9/steal" }).end();
      res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ choices: [{ message: { role: "assistant", content: "pong" } }] }));
    });
  });
  await new Promise((resolve) => provider.listen(0, "127.0.0.1", resolve));
  t.after(() => provider.close());
  const at = { id: "compat", kind: "openai-compatible", baseURL: `http://127.0.0.1:${provider.address().port}/v1` };
  const tryKey = createKeyTry();
  assert.equal(await tryKey({ provider: at, model: "small", key: "good" }), null);
  assert.deepEqual([seen[0].url, seen[0].auth, seen[0].body.model], ["/v1/chat/completions", "Bearer good", "small"]);
  assert.equal(await tryKey({ provider: at, model: "small", key: "bad" }), "auth");
  assert.equal(await tryKey({ provider: at, model: "small", key: "broke" }), "no_credit");
  assert.equal(await tryKey({ provider: at, model: "small", key: "away" }), "unreachable");
});

test("over HTTP: only the head's model client and the host services that spend it read a key; every other asker is refused", async (t) => {
  const { r } = await start(t);
  const HEAD = "h".repeat(40);
  const SEARCH = "w".repeat(40);
  const CODE = "c".repeat(40);
  const people = { ann: ANN, bob: BOB };
  // An identity is written `<person>:<audience>`; the default audience is the one the real check gives a route that names none.
  const server = createServer({
    settings: {},
    accounts: r.accounts,
    bearer: () => HEAD,
    serviceKey: (name) => ({ WEBSEARCH_API_KEY: SEARCH, CODE_READER_API_KEY: CODE })[name] ?? "",
    identify: (headers, audiences = "settings") => {
      const [name, audience] = String(headers["x-vera-identity"]).split(":");
      if (!people[name]) return { ok: false, status: 401, reason: "the request names nobody" };
      if (![audiences].flat().includes(audience)) return { ok: false, status: 401, reason: "identity for another service" };
      return { ok: true, caller: people[name] };
    },
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => server.close());
  const call = async (path, { method = "GET", body, as = "ann:settings", bearer = HEAD } = {}) => {
    const res = await fetch(`http://127.0.0.1:${server.address().port}${path}`, {
      method,
      headers: { authorization: `Bearer ${bearer}`, "x-vera-identity": as, ...(body === undefined ? {} : { "content-type": "application/json" }) },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    return { status: res.status, json: await res.json() };
  };
  assert.deepEqual((await call("/v1/accounts/keys", { method: "POST", body: { provider: "compat", key: SECRET } })).json, { provider: "compat" });
  const read = (as, bearer) => call("/v1/accounts/own-key?provider=compat", { as, bearer });
  assert.equal((await read("ann:own-key")).json.key, SECRET);
  assert.equal((await read("ann:code-read", SEARCH)).json.key, SECRET);
  // The identity the head signs for a browser's calls, or for another service, reads nothing even under the head's bearer; nor does a
  // service that spends nobody's key, or one that does with an identity signed for somebody else.
  for (const [as, bearer] of [["ann:settings"], ["ann:artifacts"], ["ann:websearch"], ["ann:code-read", CODE], ["ann:own-key", CODE], ["ann:settings", SEARCH], ["ann:own-key", "z".repeat(40)]]) {
    const refused = await read(as, bearer);
    assert.deepEqual([refused.status, JSON.stringify(refused.json).includes(SECRET)], [401, false], `${as} with ${bearer ?? "the head's bearer"}`);
  }
  // At its start the head asks who keeps a key: ids alone, under its own bearer and nobody else's.
  const held = await call("/v1/accounts/own-key-holders", { as: "nobody" });
  assert.deepEqual(held.json, { holders: [{ userId: ANN.userId, providers: ["compat"] }] });
  for (const bearer of [SEARCH, CODE, "z".repeat(40)]) assert.equal((await call("/v1/accounts/own-key-holders", { bearer })).status, 401);
  assert.equal((await call("/v1/accounts/keys/compat", { method: "DELETE", as: "bob:settings" })).status, 404);
  assert.deepEqual((await call("/v1/accounts/keys/compat", { method: "DELETE" })).json, { removed: true, provider: "compat" });
});

test("a person account adds, tries and removes a key of the product's vendors, at the vendor's own address, and reaches nothing else", async (t) => {
  const tried = [];
  const models = async (url, init) => {
    tried.push({ url: String(url), auth: init.headers.authorization ?? init.headers["x-api-key"] ?? init.headers["x-goog-api-key"] });
    return { ok: true, status: 200, json: async () => ({ output: [{ type: "message", content: [{ type: "output_text", text: "pong" }] }], usage: {} }), text: async () => "" };
  };
  // The installation's providers sit at an address of its own, which nothing of a person account's may reach.
  const { r, dir } = await start(t, { tryKey: createKeyTry({ fetchImpl: models }) });
  const PAT = { userId: "u-pat", address: "pat@outside.test", outside: true };
  const HEAD = "h".repeat(40);
  const server = createServer({
    settings: {},
    accounts: r.accounts,
    bearer: () => HEAD,
    identify: (headers, audiences = "settings", signers, outsiders) => {
      if (![audiences].flat().includes(headers["x-vera-identity"]) || !outsiders) return { ok: false, status: 401, reason: "not for this door" };
      return { ok: true, caller: PAT };
    },
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => server.close());
  const call = async (path, { method = "GET", body, as = "own-keys" } = {}) => {
    const res = await fetch(`http://127.0.0.1:${server.address().port}${path}`, {
      method,
      headers: { authorization: `Bearer ${HEAD}`, "x-vera-identity": as, ...(body === undefined ? {} : { "content-type": "application/json" }) },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    return { status: res.status, json: await res.json() };
  };
  const listed = (await call("/v1/accounts")).json;
  assert.deepEqual([listed.accounts, listed.keys.offered.map((each) => each.provider), listed.keys.mine], [[], ["vendor-anthropic", "vendor-openai", "vendor-google"], []]);
  assert.deepEqual((await call("/v1/accounts/keys", { method: "POST", body: { provider: "vendor-openai", key: SECRET } })).json, { provider: "vendor-openai" });
  assert.deepEqual(tried, [{ url: "https://api.openai.com/v1/responses", auth: `Bearer ${SECRET}` }]);
  assert.equal((await call("/v1/accounts/keys", { method: "POST", body: { provider: "compat", key: SECRET } })).status, 403, "no provider of the installation's");
  assert.equal((await call("/v1/accounts/own-key?provider=vendor-openai", { as: "own-key" })).json.key, SECRET);
  assert.deepEqual((await call("/v1/accounts/own-key?provider=compat", { as: "own-key" })).json, { provider: "compat", own: false });
  assert.ok(!readFileSync(join(dir, "own-keys", "own-keys.json"), "utf8").includes(SECRET));
  assert.equal((await call("/v1/accounts/jobs")).status, 401, "no other route takes them");
  assert.equal((await call("/v1/accounts/keys/vendor-openai", { method: "DELETE" })).status, 200);
  assert.deepEqual((await call("/v1/accounts/own-key?provider=vendor-openai", { as: "own-key" })).json, { provider: "vendor-openai", own: false });
});

test("a person tries a few keys a minute and no more, each person counted alone", async (t) => {
  let at = Date.parse("2026-12-28T10:00:00Z");
  const { add, state, ownKeys } = await start(t, { now: () => at });
  state.refusal = "auth";
  for (let i = 0; i < 5; i += 1) await assert.rejects(add(ANN), { code: "own_key_auth" });
  await assert.rejects(add(ANN), { code: "own_key_rate_limited", status: 429 });
  assert.equal(state.tried.length, 5, "the sixth reaches no provider");
  await assert.rejects(add(BOB), { code: "own_key_auth" });
  state.refusal = null;
  at += 61_000;
  assert.deepEqual(await ownKeys.add(ANN, { provider: "compat", key: SECRET }), { provider: "compat" });
});
