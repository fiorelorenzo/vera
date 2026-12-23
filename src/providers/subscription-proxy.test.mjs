import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readdirSync, rmSync, statSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parse } from "yaml";
import {
  API_KEY_FILE,
  MANAGEMENT_KEY_FILE,
  accountPrefix,
  ProxyError,
  SUBSCRIPTION_PROXY_IMAGE,
  accountsOfCredentials,
  claudeWindows,
  codexWindows,
  createProxyClient,
  ensureProxyKeys,
  listProxyModels,
  ownerOfNote,
  poolNote,
  poolOfNote,
  proxyConfig,
  sweepRefreshReceipts,
  readApiKey,
  readManagementKey,
  stateOfCredential,
  subscriptionPrefix,
} from "./subscription-proxy.mjs";

const KEY = "k".repeat(32);

test("a person's prefix is a keyed function of the user id: stable, per person, per installation, never the id itself", () => {
  assert.equal(subscriptionPrefix(KEY, "user-1"), "u6046414e92a675afdd330bac");
  assert.notEqual(subscriptionPrefix(KEY, "user-2"), subscriptionPrefix(KEY, "user-1"));
  assert.notEqual(subscriptionPrefix(`${KEY}x`, "user-1"), subscriptionPrefix(KEY, "user-1"));
  assert.match(subscriptionPrefix(KEY, "user-1"), /^u[0-9a-f]{24}$/);
  assert.throws(() => subscriptionPrefix("short", "user-1"), /identity key/);
  assert.throws(() => subscriptionPrefix(KEY, ""), /no user id/);
});

test("the keys are made once, 0600, and a second call returns the same ones", () => {
  const root = mkdtempSync(join(tmpdir(), "proxy-keys-"));
  try {
    const first = ensureProxyKeys(root);
    assert.match(first.apiKey, /^[0-9a-f]{64}$/);
    assert.notEqual(first.apiKey, first.managementKey);
    for (const file of [API_KEY_FILE, MANAGEMENT_KEY_FILE]) assert.equal(statSync(join(root, file)).mode & 0o777, 0o600);
    assert.deepEqual(ensureProxyKeys(root), first);
    assert.equal(readApiKey(root), first.apiKey);
    assert.equal(readManagementKey(root), first.managementKey);
    writeFileSync(join(root, API_KEY_FILE), "short\n");
    assert.throws(() => ensureProxyKeys(root), /holds no key/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("the config is loopback only, forces the prefix, keeps the management API local and the panel off", () => {
  const config = parse(proxyConfig({ port: 9, apiKey: "client", managementKey: "manage" }));
  assert.equal(config.server.host, "127.0.0.1");
  assert.equal(config.server.port, 9);
  assert.equal(config.management["allow-remote"], false);
  assert.equal(config.management["secret-key"], "manage");
  assert.equal(config.management["disable-control-panel"], true);
  assert.deepEqual(config.access["api-keys"], ["client"]);
  assert.equal(config.routing["force-model-prefix"], true);
  assert.equal(config.oauth["auth-dir"], "/auths");
  // What a newer proxy does unless told not to: ask a person's Claude consent for `org:create_api_key`, and write `kv.db` beside their tokens.
  assert.equal(config.oauth.providers.claude["oauth-include-create-api-key"], false);
  assert.equal(config.server["kv-store"].disabled, true);
  assert.equal(config.server["response-compression"].enabled, false);
  // Without it the proxy writes each refused request, the words of the conversation included, to a file beside the sign-ins.
  assert.equal(config.server["commercial-mode"], true);
  assert.equal(config.observability.usage["usage-statistics-enabled"], false);
  assert.throws(() => proxyConfig({ apiKey: "a" }), /both keys/);
});

test("the renewal receipts of a ChatGPT account that is gone are deleted, those of the accounts left are kept", (t) => {
  const auths = mkdtempSync(join(tmpdir(), "receipts-"));
  t.after(() => rmSync(auths, { recursive: true, force: true }));
  assert.equal(sweepRefreshReceipts(join(auths, "not-made")), 0);
  writeFileSync(join(auths, "codex-ann.json"), JSON.stringify({ type: "codex", account_id: "workspace", email: "ann@example.com" }));
  const receipt = (name, body, file = "receipt") => {
    mkdirSync(join(auths, ".codex-refresh", name), { recursive: true });
    writeFileSync(join(auths, ".codex-refresh", name, file), JSON.stringify(body));
  };
  const tokens = (account_id, email) => ({ value: { access_token: "a", refresh_token: "r", id_token: "i", account_id, email } });
  receipt("kept", tokens("workspace", "ann@example.com"));
  receipt("removed", tokens("own", "bob@example.com"));
  // Another member of the same workspace is another account.
  receipt("colleague", tokens("workspace", "bob@example.com"));
  receipt("half-written", tokens("own", "bob@example.com"), ".receipt-123");
  receipt("refused", { rejected: "invalid_grant" });
  mkdirSync(join(auths, ".codex-refresh", "claimed"));
  assert.equal(sweepRefreshReceipts(auths), 3);
  assert.deepEqual(readdirSync(join(auths, ".codex-refresh")).sort(), ["claimed", "kept", "refused"]);
});

test("a credential list becomes accounts: claude and codex only, with the state in words and no token", () => {
  const answer = {
    files: [
      { id: "claude-a.json", name: "claude-a.json", auth_index: "i1", provider: "claude", email: "a@example.com", label: "a@example.com", status: "active", note: '{"o":"u1"}', created_at: "2026-10-23T10:00:00Z" },
      { id: "codex-b.json", name: "codex-b.json", auth_index: "i2", provider: "codex", email: "b@example.com", status: "error", status_message: "token expired", id_token: { chatgpt_account_id: "acc-1", plan_type: "plus" } },
      { id: "gem.json", name: "gem.json", provider: "gemini" },
      { id: "c.json", name: "c.json", auth_index: "i3", provider: "claude", disabled: true },
      { id: "d.json", name: "d.json", auth_index: "i4", provider: "claude", status: "error", status_message: "upstream 500" },
    ],
  };
  const accounts = accountsOfCredentials(answer);
  assert.deepEqual(accounts.map((a) => [a.name, a.service, a.state]), [["claude-a.json", "claude", "ok"], ["codex-b.json", "codex", "expired"], ["c.json", "claude", "disabled"], ["d.json", "claude", "error"]]);
  assert.equal(accounts[1].accountId, "acc-1");
  assert.equal(accounts[1].planType, "plus");
  assert.equal(accounts[0].note, '{"o":"u1"}');
  assert.equal(stateOfCredential({ status: "active" }), "ok");
  // CLIProxyAPI words a revoked refresh token "invalid grant (retrying)", with a space (v8.0.40, measured 2026-11-30).
  assert.equal(stateOfCredential({ status: "error", status_message: "invalid grant (retrying)" }), "expired");
  // A ChatGPT refresh the proxy lost the answer of is never sent again (v8.1.36): only a new sign-in mends the account.
  const lost = "refresh_outcome_unknown: pending; reconcile the refresh result or sign in again";
  assert.deepEqual(accountsOfCredentials({ files: [{ name: "e.json", provider: "codex", status: "error", status_message: lost }] }).map((a) => [a.state, a.refused]), [["expired", true]]);
  assert.deepEqual(accountsOfCredentials(null), []);
});

test("Anthropic's usage: utilization is a percent (0.5 is half a percent), resets_at kept, absent windows skipped", () => {
  const windows = claudeWindows({ five_hour: { utilization: 8, resets_at: "2026-10-23T14:00:00Z" }, seven_day: { utilization: 0.5, resets_at: null }, seven_day_sonnet: { utilization: 99, resets_at: "x" } });
  assert.deepEqual(windows, [
    { id: "5h", label: "5 hours", utilization: 0.08, resetsAt: "2026-10-23T14:00:00.000Z" },
    { id: "7d", label: "Weekly", utilization: 0.005, resetsAt: null },
  ]);
  assert.deepEqual(claudeWindows({ five_hour: { utilization: 250 } }).map((w) => w.utilization), [1]);
  assert.deepEqual(claudeWindows({}), []);
  assert.deepEqual(claudeWindows(null), []);
});

test("ChatGPT's usage: windows told apart by their length, reset from epoch seconds or the seconds left", () => {
  const now = Date.parse("2026-10-23T12:00:00Z");
  const windows = codexWindows({ rate_limit: { primary_window: { used_percent: 42, limit_window_seconds: 18000, reset_after_seconds: 600, reset_at: 1792756800 }, secondary_window: { used_percent: 7, limit_window_seconds: 604800, reset_after_seconds: 3600 } } }, now);
  assert.deepEqual(windows, [
    { id: "5h", label: "5 hours", utilization: 0.42, resetsAt: "2026-10-23T12:00:00.000Z" },
    { id: "7d", label: "Weekly", utilization: 0.07, resetsAt: "2026-10-23T13:00:00.000Z" },
  ]);
  // A free plan may report one weekly window as the primary one: the length decides, not the position.
  assert.deepEqual(codexWindows({ rate_limit: { primary_window: { used_percent: 10, limit_window_seconds: 604800, reset_at: 1792756800 } } }, now).map((w) => w.id), ["7d"]);
  // The free plan as it answered on 2026-10-23: one 30-day primary window, no secondary. Read by position it was a "5-hour" window.
  assert.deepEqual(
    codexWindows({ rate_limit: { primary_window: { used_percent: 2, limit_window_seconds: 2592000, reset_after_seconds: 2311853, reset_at: 1795077752 }, secondary_window: null } }, now),
    [{ id: "30d", label: "30 days", utilization: 0.02, resetsAt: "2026-11-19T08:42:32.000Z" }],
  );
  assert.deepEqual(codexWindows({ rate_limit: null }), []);
});

/** A fake of the proxy's management API: records every call, answers by route. */
function fakeProxy(routes) {
  const calls = [];
  const fetch = async (url, init) => {
    const u = new URL(url);
    const body = init.body ? JSON.parse(init.body) : undefined;
    calls.push({ method: init.method, path: u.pathname, query: Object.fromEntries(u.searchParams), body, auth: init.headers.authorization });
    const handler = routes[`${init.method} ${u.pathname}`];
    const [status, json] = handler ? await handler({ query: Object.fromEntries(u.searchParams), body }) : [404, { error: "no route" }];
    return new Response(JSON.stringify(json), { status });
  };
  return { fetch, calls };
}

test("the client lists accounts and starts, finishes, polls and cancels a sign-in with the management key", async () => {
  const proxy = fakeProxy({
    "GET /v8/management/credentials": () => [200, { files: [{ id: "claude-a.json", name: "claude-a.json", auth_index: "i1", provider: "claude", email: "a@example.com", status: "active" }] }],
    "GET /v8/management/oauth/auth-url": ({ query }) => [200, { status: "ok", state: `st-${query.provider}`, url: `https://claude.ai/oauth/authorize?state=st-${query.provider}` }],
    "POST /v8/management/oauth/callback": ({ body }) => (body.state === "st-claude" ? [200, { status: "ok" }] : [404, { status: "error", error: "unknown or expired state" }]),
    "GET /v8/management/oauth/status": ({ query }) => [200, query.state === "st-claude" ? { status: "ok" } : { status: "error", error: "Bad request" }],
    "DELETE /v8/management/oauth/session": () => [200, { status: "ok", cancelled: true }],
    "PATCH /v8/management/credentials/fields": () => [200, { status: "ok" }],
    "DELETE /v8/management/credentials": () => [200, { status: "ok", deleted: 1 }],
  });
  const client = createProxyClient({ port: 9, managementKey: "manage", fetch: proxy.fetch });
  assert.deepEqual((await client.accounts()).map((a) => a.name), ["claude-a.json"]);
  assert.deepEqual(await client.startSignIn("claude"), { state: "st-claude", url: "https://claude.ai/oauth/authorize?state=st-claude", expiresIn: 300 });
  await assert.rejects(client.startSignIn("gemini"), { code: "bad_request" });
  assert.deepEqual(await client.completeSignIn("st-claude", "http://localhost:54545/callback?code=c&state=st-claude"), { status: "wait" });
  assert.deepEqual(await client.completeSignIn("nope", "http://localhost:54545/callback?code=c&state=nope"), { status: "error", error: "the subscription proxy answered 404: unknown or expired state" });
  assert.deepEqual(await client.signInStatus("st-claude"), { status: "ok" });
  assert.deepEqual(await client.signInStatus("other"), { status: "error", error: "Bad request" });
  await client.cancelSignIn("st-claude");
  await client.stamp("claude-a.json", { prefix: "uabc", note: '{"o":"u1"}' });
  await client.remove("claude-a.json");
  assert.ok(proxy.calls.every((c) => c.auth === "Bearer manage"));
  assert.deepEqual(proxy.calls.find((c) => c.method === "PATCH").body, { name: "claude-a.json", prefix: "uabc", note: '{"o":"u1"}' });
  assert.equal(proxy.calls.find((c) => c.method === "DELETE" && c.path.endsWith("/credentials")).query.name, "claude-a.json");
});

test("windows are read by the proxy with the account's own token: the client sends a placeholder, never a token", async () => {
  const proxy = fakeProxy({
    "POST /v8/management/requests/api-call": ({ body }) =>
      body.url.startsWith("https://api.anthropic.com/")
        ? [200, { status_code: 200, body: JSON.stringify({ five_hour: { utilization: 10, resets_at: "2026-10-23T14:00:00Z" }, seven_day: { utilization: 20, resets_at: "2026-10-27T00:00:00Z" } }) }]
        : [200, { status_code: 200, body: JSON.stringify({ rate_limit: { primary_window: { used_percent: 30, limit_window_seconds: 18000, reset_at: 1792756800 } } }) }],
  });
  const client = createProxyClient({ managementKey: "manage", fetch: proxy.fetch });
  const claude = await client.windows({ service: "claude", authIndex: "i1" });
  assert.deepEqual(claude.map((w) => [w.id, w.utilization]), [["5h", 0.1], ["7d", 0.2]]);
  const codex = await client.windows({ service: "codex", authIndex: "i2", accountId: "acc-1" });
  assert.deepEqual(codex.map((w) => [w.id, w.utilization]), [["5h", 0.3]]);
  const [a, b] = proxy.calls.map((c) => c.body);
  assert.equal(a.auth_index, "i1");
  assert.equal(a.header.authorization, "Bearer $TOKEN$");
  assert.equal(a.header["anthropic-beta"], "oauth-2025-04-20");
  assert.match(a.header["user-agent"], /^claude-code\//);
  assert.equal(b.url, "https://chatgpt.com/backend-api/wham/usage");
  assert.equal(b.header["chatgpt-account-id"], "acc-1");
  assert.ok(!JSON.stringify(proxy.calls).includes("sk-"), "no token in anything sent");
});

test("a usage answer that is not 200 or not JSON is an error of its own, a refused key and an unreachable proxy are told apart", async () => {
  const stub = (status, body) => createProxyClient({ managementKey: "m", fetch: async () => new Response(body, { status }) });
  const apiCall = (inner) => stub(200, JSON.stringify(inner));
  await assert.rejects(apiCall({ status_code: 429, body: "" }).windows({ service: "claude", authIndex: "i" }), { code: "usage_unavailable", status: 429 });
  await assert.rejects(apiCall({ status_code: 200, body: "<html>" }).windows({ service: "claude", authIndex: "i" }), { code: "usage_unavailable" });
  await assert.rejects(stub(401, '{"error":"invalid management key"}').accounts(), { code: "refused", status: 401 });
  const down = createProxyClient({ managementKey: "m", fetch: async () => { throw Object.assign(new TypeError("fetch failed"), { cause: { code: "ECONNREFUSED" } }); } });
  await assert.rejects(down.accounts(), (err) => err instanceof ProxyError && err.code === "unreachable" && /ECONNREFUSED/.test(err.message) && !/m$/.test(err.message));
  assert.throws(() => createProxyClient({}), { code: "not_configured" });
});

test("the compose file pins the same image the code does", () => {
  const compose = readFileSync(new URL("../../deploy/compose/compose.yml", import.meta.url), "utf8");
  assert.ok(compose.includes(SUBSCRIPTION_PROXY_IMAGE));
  assert.match(SUBSCRIPTION_PROXY_IMAGE, /^eceasy\/cli-proxy-api:v\d+\.\d+\.\d+@sha256:[0-9a-f]{64}$/);
});

test("an account's owner is the note's `o` and `e`; no note, or one that is not ours, is unassigned; a file's two dates are both read", () => {
  assert.deepEqual(ownerOfNote(poolNote({ uid: "u1", email: "a@example.com", grants: [] })), { id: "u1", email: "a@example.com" });
  assert.deepEqual(ownerOfNote('{"o":"u1"}'), { id: "u1", email: null });
  for (const note of ["", "free text", "[]", "null", '{"o":""}', '{"o":7}', undefined]) assert.equal(ownerOfNote(note), null);
  const [account] = accountsOfCredentials({ files: [{ name: "a.json", provider: "claude", created_at: "2026-10-23T10:00:00Z", modtime: "2026-10-23T11:00:00Z" }] });
  assert.deepEqual([account.addedAt, account.modifiedAt], ["2026-10-23T10:00:00Z", "2026-10-23T11:00:00Z"]);
});

test("an account's prefix is a keyed function of its name; the note says who it is given to, and an earlier note is its connector's alone", () => {
  assert.match(accountPrefix(KEY, "claude-a.json"), /^a[0-9a-f]{24}$/);
  assert.notEqual(accountPrefix(KEY, "claude-b.json"), accountPrefix(KEY, "claude-a.json"));
  assert.notEqual(accountPrefix(`${KEY}x`, "claude-a.json"), accountPrefix(KEY, "claude-a.json"));
  assert.notEqual(accountPrefix(KEY, "claude-a.json"), subscriptionPrefix(KEY, "claude-a.json"));
  assert.throws(() => accountPrefix("short", "claude-a.json"), /identity key/);
  assert.throws(() => accountPrefix(KEY, ""), /named account/);

  const note = poolNote({ uid: "u1", email: "A@Example.com", name: " Claude di Ann ", grants: [{ who: "Ann@example.com", models: ["*"] }, { who: "ann@example.com ", models: ["*"] }, { who: "bob@example.com", models: ["claude-opus-5", "claude-opus-5"] }, { who: "role:sales", models: ["*"] }, { who: "", models: ["*"] }, { who: "cat@example.com", models: [] }] });
  assert.deepEqual(JSON.parse(note), { o: "u1", e: "A@Example.com", v: 3, n: "Claude di Ann", g: ["ann@example.com", { w: "bob@example.com", m: ["claude-opus-5"] }, "role:sales"] });
  assert.deepEqual(poolOfNote(note), {
    owner: { id: "u1", email: "A@Example.com" },
    name: "Claude di Ann",
    grants: [{ who: "ann@example.com", models: ["*"] }, { who: "bob@example.com", models: ["claude-opus-5"] }, { who: "role:sales", models: ["*"] }],
    holders: ["ann@example.com", "bob@example.com", "role:sales"],
  });
  // The pool before grants (`v: 2`, emails only) is "these people, every model".
  assert.deepEqual(poolOfNote('{"o":"u1","e":"A@example.com","v":2,"g":["Ann@example.com","bob@example.com"]}'), { owner: { id: "u1", email: "A@example.com" }, name: null, grants: [{ who: "ann@example.com", models: ["*"] }, { who: "bob@example.com", models: ["*"] }], holders: ["ann@example.com", "bob@example.com"] });
  assert.equal(poolOfNote('{"o":"u1","e":"A@example.com"}'), null, "a note that is not a pool note is not ours");
  assert.equal(JSON.parse(poolNote({ uid: "u1", email: "a@example.com", grants: [] })).n, undefined, "no name, no field");
  for (const bad of ["", "free text", undefined]) assert.equal(poolOfNote(bad), null);
});

test("the model list is read with the client key, every person's prefix stripped, the services told apart by owner, images and duplicates left out", async () => {
  const calls = [];
  const listed = [
    ["u0123456789abcdef01234567/claude-opus-5", "anthropic"],
    ["ufedcba9876543210fedcba98/claude-opus-5", "anthropic"],
    ["a0123456789abcdef01234567/claude-opus-5", "anthropic"],
    ["u0123456789abcdef01234567/gpt-6-luna", "openai"],
    ["u0123456789abcdef01234567/gpt-image-2", "openai"],
    ["u0123456789abcdef01234567/gemini-x", "google"],
    ["plain-model", "openai"],
  ];
  const fetch = async (url, init) => {
    calls.push({ url, authorization: init.headers.authorization });
    return new Response(JSON.stringify({ data: listed.map(([id, owned_by]) => ({ id, owned_by })) }), { status: 200 });
  };
  const models = await listProxyModels({ port: 9, apiKey: "client-key", fetch });
  assert.deepEqual(models, [{ id: "claude-opus-5", service: "claude" }, { id: "gpt-6-luna", service: "codex" }, { id: "plain-model", service: "codex" }]);
  assert.deepEqual(calls, [{ url: "http://127.0.0.1:9/v1/models", authorization: "Bearer client-key" }]);
  await assert.rejects(listProxyModels({ port: 9, apiKey: "", fetch }), { code: "not_configured" });
  await assert.rejects(listProxyModels({ port: 9, apiKey: "k", fetch: async () => new Response("{}", { status: 401 }) }), { code: "refused" });
  await assert.rejects(listProxyModels({ port: 9, apiKey: "k", fetch: async () => new Response("nope", { status: 200 }) }), { code: "proxy_error" });
  await assert.rejects(listProxyModels({ port: 9, apiKey: "k", fetch: async () => new Response(JSON.stringify({ data: [] }), { status: 200 }) }), { code: "empty" });
  await assert.rejects(listProxyModels({ port: 9, apiKey: "k", fetch: async () => { throw Object.assign(new TypeError("fetch failed"), { cause: { code: "ECONNREFUSED" } }); } }), { code: "unreachable" });
});
