// The Accounts routes over HTTP: the key and the signed identity (audience `settings`) in front of them, the routes as a table, a URL-encoded
// account id, and the answers' shapes. The accounts themselves are `accounts.test.mjs`'s.
import test from "node:test";
import assert from "node:assert/strict";
import { signIdentity } from "../../secrets/identity.mjs";
import { claudeUsage } from "../../providers/fake-subscription-proxy.fixture.mjs";
import { loadAccess } from "./access.mjs";
import { createServer } from "./http.mjs";
import { makeTenantDir } from "./test-support.mjs";
import { ANN, BOB, DAN, CAT, KEYS, OWNER, callbackFor, noted, prefixOf, rig, until, verifier } from "./accounts-test-support.mjs";
import { join } from "node:path";

const KEY = "k".repeat(40);
const PEOPLE = { ann: ANN, bob: BOB, cat: CAT, owner: OWNER };

async function start(t) {
  const r = await rig();
  const server = createServer({
    settings: {},
    accounts: r.accounts,
    bearer: () => KEY,
    identify: (headers) => {
      const who = PEOPLE[headers["x-vera-identity"]];
      return who ? { ok: true, caller: who } : { ok: false, status: 401, reason: "the request names nobody" };
    },
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(async () => {
    server.close();
    await r.done();
  });
  const base = `http://127.0.0.1:${server.address().port}`;
  const call = async (path, { method = "GET", body, as = "ann" } = {}) => {
    const res = await fetch(base + path, {
      method,
      headers: { authorization: `Bearer ${KEY}`, ...(as ? { "x-vera-identity": as } : {}), ...(body === undefined ? {} : { "content-type": "application/json" }) },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const text = await res.text();
    return { status: res.status, json: text ? JSON.parse(text) : null };
  };
  return { r, call };
}

test("the routes: list, sign-in start, complete, status, cancel and remove with an encoded id", async (t) => {
  const { r, call } = await start(t);
  const mine = r.proxy.add({ provider: "claude", email: "a@example.com", note: noted(ANN), prefix: prefixOf(ANN) });
  r.proxy.usage.set(mine, claudeUsage({ five: 0.3, week: 0.4 }));

  const listed = await call("/v1/accounts");
  assert.equal(listed.status, 200);
  assert.deepEqual(listed.json.proxy, { state: "up" });
  assert.deepEqual(listed.json.accounts.map((a) => [a.id, a.mine]), [[mine, true]]);

  const started = await call("/v1/accounts/sign-in", { method: "POST", body: { service: "claude" } });
  assert.equal(started.status, 200);
  assert.match(started.json.url, /^https:\/\/claude\.ai\/oauth\/authorize\?/);
  const busy = await call("/v1/accounts/sign-in", { method: "POST", body: { service: "claude" }, as: "cat" });
  assert.deepEqual([busy.status, busy.json.ok, busy.json.code], [409, false, "sign_in_busy"]);
  assert.match(busy.json.message, /Someone is signing in to Claude/);
  const forbidden = await call("/v1/accounts/sign-in", { method: "POST", body: { service: "claude" }, as: "bob" });
  assert.deepEqual([forbidden.status, forbidden.json.code], [403, "forbidden"]);

  const state = encodeURIComponent(started.json.state);
  assert.deepEqual((await call(`/v1/accounts/sign-in?state=${state}`)).json, { status: "wait" });
  assert.equal((await call(`/v1/accounts/sign-in?state=${state}`, { as: "cat" })).status, 404);
  assert.equal((await call("/v1/accounts/sign-in/complete", { method: "POST", body: { state: started.json.state, redirectUrl: callbackFor(started.json.state, "ann") }, as: "cat" })).status, 404);
  const completed = await call("/v1/accounts/sign-in/complete", { method: "POST", body: { state: started.json.state, redirectUrl: callbackFor(started.json.state, "ann") } });
  assert.deepEqual([completed.status, completed.json], [200, { status: "wait" }]);
  const done = await until(async () => {
    const answer = (await call(`/v1/accounts/sign-in?state=${state}`)).json;
    return answer.status === "wait" ? null : answer;
  }, "the sign-in to end");
  assert.deepEqual(done, { status: "ok", accountId: "claude-ann@example.com.json" });

  assert.equal((await call("/v1/accounts/sign-in", { method: "POST", body: { service: "codex" } })).status, 403);
  const second = await call("/v1/accounts/sign-in", { method: "POST", body: { service: "claude" } });
  assert.deepEqual((await call(`/v1/accounts/sign-in?state=${encodeURIComponent(second.json.state)}`, { method: "DELETE" })).json, { status: "cancelled" });

  // The id is the proxy's file name: `@` arrives encoded.
  assert.equal((await call(`/v1/accounts/${encodeURIComponent(done.accountId)}`, { method: "DELETE", as: "bob" })).status, 404);
  assert.deepEqual((await call(`/v1/accounts/${encodeURIComponent(done.accountId)}`, { method: "DELETE" })).json, { removed: true, id: done.accountId });
  assert.equal(r.proxy.credentials.has(done.accountId), false);
  assert.equal((await call("/v1/accounts/%E0%A4%A", { method: "DELETE" })).status, 400);
  assert.equal((await call("/v1/accounts", { method: "PUT" })).status, 404);
  assert.equal((await call("/v1/accounts/sign-in", { method: "POST", body: { service: 1 } })).status, 400);
});

test("a request with no identity is 401; the identity must be signed for this service", async (t) => {
  const tenant = makeTenantDir();
  const r = await rig({ tenant: { id: "homebase", features: { subscriptionProxy: false }, access: { owner: "owner@example.com" }, models: { providers: [] }, voices: [] } });
  const access = await loadAccess({ tenantFile: join(tenant.dir, "tenant.yaml"), identityKey: verifier });
  const server = createServer({ settings: {}, accounts: r.accounts, bearer: () => KEY, identify: access.identify });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(async () => {
    server.close();
    await r.done();
    tenant.cleanup();
  });
  const get = async (path, headers = {}) => {
    const res = await fetch(`http://127.0.0.1:${server.address().port}${path}`, { headers: { authorization: `Bearer ${KEY}`, ...headers } });
    return { status: res.status, json: await res.json() };
  };
  const sign = (aud) => signIdentity({ uid: "u1", email: "someone@example.com", aud }, KEYS.head);
  assert.equal((await get("/v1/accounts")).status, 401);
  assert.equal((await get("/v1/accounts", { "x-vera-identity": sign("dispatch") })).status, 401);
  assert.equal((await get("/v1/accounts", { "x-vera-identity": "forged" })).status, 401);
  const ok = await get("/v1/accounts", { "x-vera-identity": sign("settings") });
  assert.deepEqual([ok.status, ok.json], [200, { proxy: { state: "off" }, services: [], accounts: [] }]);
  assert.equal((await fetch(`http://127.0.0.1:${server.address().port}/v1/accounts`)).status, 401);
});

test("the pool's routes: give is an administrator's, route and next answer for the signed identity only and ignore anything the request names", async (t) => {
  const { r, call } = await start(t);
  const one = r.proxy.add({ provider: "claude", email: "one@example.com" });
  const two = r.proxy.add({ provider: "claude", email: "two@example.com" });
  r.proxy.usage.set(one, claudeUsage({ five: 0.2, week: 0.2 }));

  const id = encodeURIComponent(one);
  assert.equal((await call(`/v1/accounts/${id}/access`, { method: "PUT", body: { grants: [ANN.email] }, as: "ann" })).status, 403);
  assert.equal((await call(`/v1/accounts/${id}/access`, { method: "PUT", body: { grants: "x" }, as: "owner" })).status, 400);
  assert.deepEqual((await call(`/v1/accounts/${id}/access`, { method: "PUT", body: { name: " Claude di Ann ", grants: [{ who: ANN.email, models: ["claude-opus-4-8"] }] }, as: "owner" })).json, { id: one, name: "Claude di Ann", grants: [{ who: ANN.email, models: ["claude-opus-4-8"] }] });
  await call(`/v1/accounts/${encodeURIComponent(two)}/access`, { method: "PUT", body: { grants: [CAT.email] }, as: "owner" });

  // The route answers for the model asked: Ann holds Opus only, so a Sonnet turn has no account and an unnamed model counts any grant.
  const opus = await call("/v1/accounts/route?service=claude&model=claude-opus-4-8", { as: "ann" });
  assert.deepEqual(opus.json.accounts.map((a) => a.id), [one]);
  assert.deepEqual((await call("/v1/accounts/route?service=claude&model=claude-sonnet-4-8", { as: "ann" })).json.accounts, []);
  assert.deepEqual((await call("/v1/accounts/route?service=claude&model=claude-sonnet-4-8", { as: "cat" })).json.accounts.map((a) => a.id), [two]);

  // The picker of the caller, and an administrator reading another person's (nobody else may).
  const mine = await call("/v1/accounts/choices", { as: "ann" });
  assert.deepEqual(mine.json.groups.filter((g) => g.kind === "subscription").map((g) => [g.accountId, g.name, g.models.map((m) => m.ref)]), [[one, "Claude di Ann", [`claude/claude-opus-4-8#${one}`]]]);
  assert.equal((await call(`/v1/accounts/choices?person=${CAT.email}`, { as: "ann" })).status, 403);
  const preview = await call(`/v1/accounts/choices?person=${CAT.email}`, { as: "owner" });
  assert.deepEqual([preview.status, preview.json.person, preview.json.groups.filter((g) => g.kind === "subscription").map((g) => g.accountId)], [200, CAT.email, [two]]);

  // The model of a job is the signed person's: nobody named in the query changes it, and an excluded one is not picked.
  const writing = await call(`/v1/accounts/model?job=writing&person=${CAT.email}`, { as: "ann" });
  assert.deepEqual([writing.status, writing.json], [200, { job: "writing", ref: "claude/claude-opus-4-8", source: "automatic" }]);
  const other = await call("/v1/accounts/model?job=writing&not=claude/claude-opus-4-8", { as: "ann" });
  assert.deepEqual(other.json, { job: "writing", ref: null, reason: "no_capable_model" });
  assert.equal((await call("/v1/accounts/model?job=laundry", { as: "ann" })).status, 400);
  assert.equal((await call("/v1/accounts/model", { as: "ann" })).status, 400);

  const route = await call("/v1/accounts/route?service=claude", { as: "ann" });
  assert.deepEqual([route.status, route.json.service, route.json.accounts.map((a) => a.id)], [200, "claude", [one]]);
  // A prefix, an id or a person named in the query or the body picks nothing: the answer is the signed identity's.
  const spoofed = await call(`/v1/accounts/route?service=claude&model=claude-opus-4-8&uid=u-cat&email=${CAT.email}&prefix=abc&account=${encodeURIComponent(two)}`, { as: "ann" });
  assert.deepEqual(spoofed.json, opus.json);
  assert.deepEqual((await call("/v1/accounts/route?service=claude", { as: "bob" })).json.accounts, []);
  assert.equal((await call("/v1/accounts/route?service=gemini", { as: "ann" })).status, 400);
  assert.equal((await call("/v1/accounts/route?service=claude", { as: null })).status, 401);

  const next = await call("/v1/accounts/next?service=claude", { as: "ann" });
  assert.deepEqual([next.status, next.json.accountId, next.json.accountLabel, next.json.reason], [200, one, "one@example.com", "only"]);
  assert.deepEqual(next.json.windows.map((w) => w.id), ["5h", "7d"]);
  assert.equal(JSON.stringify(next.json).includes("prefix"), false);
  assert.deepEqual((await call("/v1/accounts/next?service=codex", { as: "ann" })).json, { service: "codex", autoSwitch: true, accountId: null, accountLabel: null, reason: "none", windows: [] });

  // The preference is the signed person's own: a body or query naming another person changes nothing, an account that is not theirs is not found.
  assert.equal((await call("/v1/accounts/preferences", { method: "PUT", body: { service: "claude", autoSwitch: false, account: two }, as: "ann" })).status, 404);
  const set = await call("/v1/accounts/preferences?uid=u-cat", { method: "PUT", body: { service: "claude", autoSwitch: false, account: one, uid: "u-cat" }, as: "ann" });
  assert.deepEqual([set.status, set.json], [200, { service: "claude", autoSwitch: false, account: one }]);
  assert.equal((await call("/v1/accounts/preferences", { as: "ann" })).json.preferences.claude.autoSwitch, false);
  assert.equal((await call("/v1/accounts/preferences", { as: "cat" })).json.preferences.claude.autoSwitch, true);
  assert.equal((await call("/v1/accounts/route?service=claude", { as: "ann" })).json.autoSwitch, false);
  assert.equal((await call("/v1/accounts/preferences", { as: null })).status, 401);
  // The list of one's own models is the signed person's too, whatever the address names.
  assert.equal((await call("/v1/accounts/jobs?person=cat@example.com", { as: null })).status, 401);
  assert.equal((await call("/v1/accounts/jobs", { as: "ann" })).status, 200);
});

test("a service's own bearer opens the model of its job and the accounts route, for an identity signed for that service; no other identity or route opens", async (t) => {
  const tenant = makeTenantDir();
  const r = await rig();
  const access = await loadAccess({ tenantFile: join(tenant.dir, "tenant.yaml"), identityKey: verifier });
  const WS = "w".repeat(40);
  const SK = "s".repeat(40);
  const GK = "g".repeat(40);
  const server = createServer({ settings: {}, accounts: r.accounts, bearer: () => KEY, serviceKey: (credential) => ({ WEBSEARCH_API_KEY: WS, SKILLS_API_KEY: SK, MEMORY_GATE_KEY: GK })[credential] ?? "", identify: access.identify });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(async () => {
    server.close();
    await r.done();
    tenant.cleanup();
  });
  const base = `http://127.0.0.1:${server.address().port}`;
  const send = async (path, { bearer, aud, as = ANN, method = "GET", body, identity } = {}) => {
    const header = identity ?? (aud ? signIdentity({ uid: as.userId, email: as.email, aud }, KEYS.head) : undefined);
    const res = await fetch(base + path, { method, headers: { authorization: `Bearer ${bearer}`, ...(header ? { "x-vera-identity": header } : {}), ...(body === undefined ? {} : { "content-type": "application/json" }) }, body: body === undefined ? undefined : JSON.stringify(body) });
    const text = await res.text();
    return { status: res.status, json: text ? JSON.parse(text) : null };
  };
  const one = r.proxy.add({ provider: "claude", email: "one@example.com" });
  const given = await send(`/v1/accounts/${encodeURIComponent(one)}/access`, { bearer: KEY, aud: "settings", as: OWNER, method: "PUT", body: { grants: [ANN.email] } });
  assert.equal(given.status, 200);

  // The forwarded identity names the person: Ann's account comes back, and Bob, who holds none, gets none.
  const route = "/v1/accounts/route?service=claude&model=claude-opus-4-8";
  const ann = await send(route, { bearer: WS, aud: "websearch" });
  assert.deepEqual([ann.status, ann.json.accounts.map((a) => a.id)], [200, [one]]);
  const bob = await send(route, { bearer: WS, aud: "websearch", as: BOB });
  assert.deepEqual([bob.status, bob.json.accounts], [200, []]);
  assert.deepEqual((await send(`${route}&account=nothing-like-it`, { bearer: WS, aud: "websearch" })).json.accounts.map((a) => a.id), [one], "an account named in the query is not honoured under this bearer");

  // The model is the one of the service's own job, for the person named, whatever job the query asks about.
  const research = await send("/v1/accounts/model?job=writing&person=nobody", { bearer: WS, aud: "websearch" });
  assert.deepEqual([research.status, research.json.job, research.json.ref], [200, "research", "claude/claude-sonnet-4-8"]);
  const learning = await send("/v1/accounts/model", { bearer: SK, aud: "skills" });
  assert.deepEqual([learning.status, learning.json.job, learning.json.ref], [200, "skills", "claude/claude-sonnet-4-8"]);
  assert.equal((await send("/v1/accounts/model", { bearer: SK, aud: "skills", as: DAN })).json.ref, null, "somebody given nothing has no model");
  assert.equal((await send("/v1/accounts/model", { bearer: SK, aud: "websearch" })).status, 401, "one service's identity does not go with another's bearer");
  const memory = await send("/v1/accounts/model?background=1", { bearer: GK, aud: "memory" });
  assert.deepEqual([memory.status, memory.json.job, typeof memory.json.ref], [200, "memory", "string"], "the gate's key opens the memory job of the archive's person");
  // Work nobody waits for is signed with the job's own key; the web search service forwards what the head signed for the reader or a plan.
  const own = signIdentity({ uid: ANN.userId, email: ANN.email, aud: "skills" }, KEYS.signer("skills"));
  assert.equal((await send("/v1/accounts/model", { bearer: SK, identity: own })).json.job, "skills");
  for (const aud of ["code-read", "planning"]) assert.equal((await send(route, { bearer: WS, aud })).status, 200, aud);

  // An identity the service could not have been given: signed for the Settings service, another audience, forged, absent, or signed with another key.
  for (const [what, options] of [["a Settings identity", { aud: "settings" }], ["a dispatch identity", { aud: "dispatch" }], ["a forged one", { identity: "forged" }], ["none", {}], ["another key", { identity: signIdentity({ uid: ANN.userId, email: ANN.email, aud: "websearch" }, { ...KEYS.head, kid: KEYS.signer("skills").kid }) }], ["another tenant", { identity: signIdentity({ uid: ANN.userId, email: ANN.email, aud: "websearch" }, { ...KEYS.head, tenant: "elsewhere" }) }], ["a job's own key", { identity: signIdentity({ uid: ANN.userId, email: ANN.email, aud: "skills" }, KEYS.signer("skills")) }]]) {
    assert.equal((await send(route, { bearer: WS, ...options })).status, 401, what);
  }
  assert.equal((await send(route, { bearer: KEY, aud: "websearch" })).status, 401, "the Settings key does not take a websearch identity");

  // That bearer opens no other route, read or write, whatever identity it carries.
  for (const [path, method, body] of [["/v1/accounts", "GET"], ["/v1/accounts/choices", "GET"], ["/v1/accounts/preferences", "GET"], ["/v1/accounts/jobs", "GET"], ["/v1/accounts/jobs", "PUT", { job: "research", ref: null }], ["/v1/state", "GET"], [`/v1/accounts/${encodeURIComponent(one)}/access`, "PUT", { grants: [BOB.email] }], ["/v1/accounts/route?service=claude", "POST", {}]]) {
    assert.equal((await send(path, { bearer: WS, aud: "websearch", as: OWNER, method, body })).status, 401, `${method} ${path}`);
    assert.equal((await send(path, { bearer: WS, aud: "settings", as: OWNER, method, body })).status, 401, `${method} ${path} with a Settings identity`);
  }
  const none = createServer({ settings: {}, accounts: r.accounts, bearer: () => KEY, identify: access.identify });
  await new Promise((resolve) => none.listen(0, "127.0.0.1", resolve));
  t.after(() => none.close());
  const res = await fetch(`http://127.0.0.1:${none.address().port}${route}`, { headers: { authorization: "Bearer ", "x-vera-identity": signIdentity({ uid: ANN.userId, email: ANN.email, aud: "websearch" }, KEYS.head) } });
  assert.equal(res.status, 401, "with no service key held, nothing opens it");
});
