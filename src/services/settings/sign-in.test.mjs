// Testing and changing how people sign in from Settings (`sign-in.mjs`), against the provider double of the sign-in proof (`tools/oidc`).
import test from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { parse as parseYaml, stringify as stringifyYaml } from "yaml";
import { startIdpDouble } from "../../../tools/oidc/idp-double.mjs";
import { ADMIN, EDITOR, fakeExecutor, makeSettings } from "./test-support.mjs";

const ISSUER = "https://idp.example.test/realms/acme";
const REDIRECT = "https://vera.homebase.example.com/oauth/openid/callback";
const CLIENT = "vera-client";
const SAVED = "saved-client-secret";
const TYPED = "typed-client-secret";

const identities = {
  owner: { sub: "sub-owner", email: "admin@example.com", name: "Ada Admin" },
  listed: { sub: "sub-marta", email: "editor@example.com", name: "Marta Rossi" },
  outsider: { sub: "sub-zed", email: "zed@other.example.net", name: "Zed" },
  noEmail: { sub: "sub-none", name: "No Address" },
};

/** The fixture tenant on company sign-in with a generic provider, its owner the admin who tests. */
const tenantText = (text) => {
  const doc = parseYaml(text);
  doc.auth = { kind: "oidc", provider: "generic", issuer: ISSUER, allowedDomains: ["example.com"] };
  doc.access = { ...doc.access, owner: ADMIN.email };
  doc.roles = [{ name: "staff", members: ["editor@example.com"], capabilities: {} }];
  Object.assign(doc.credentials, { OIDC_CLIENT_ID: "oidc-client-id.secret", OIDC_CLIENT_SECRET: "oidc-client-secret.secret", OPENID_SESSION_SECRET: "openid-session-secret.secret" });
  return stringifyYaml(doc);
};

/** Settings with a saved client, and the provider double behind `https://idp.example.test` answering the secret `secret`. */
async function setup(t, { secret = TYPED, ...options } = {}) {
  const idp = await startIdpDouble({ clientId: CLIENT, clientSecret: secret, redirectUris: [REDIRECT], identities, issuer: ISSUER });
  t.after(idp.close);
  const local = (url) => String(url).replace("https://idp.example.test", `http://127.0.0.1:${idp.port}`);
  const s = await makeSettings({ tenantText, signInFetch: (url, init) => fetch(local(url), init), ...options });
  t.after(s.cleanup);
  mkdirSync(join(s.clients, "homebase"), { recursive: true });
  for (const [file, value] of [["oidc-client-id.secret", CLIENT], ["oidc-client-secret.secret", SAVED], ["openid-session-secret.secret", "a-session-secret"]]) writeFileSync(join(s.clients, "homebase", file), `${value}\n`);
  /** What the person's browser does with the address a test gave: the provider's login page, and the address it sends back to. */
  const visit = async (url, as) => {
    const res = await fetch(`${local(url)}&as=${as}`, { redirect: "manual" });
    const back = new URL(res.headers.get("location"));
    assert.equal(`${back.origin}${back.pathname}`, REDIRECT);
    return Object.fromEntries(back.searchParams);
  };
  /** A whole test: start, the provider, the callback, the result. */
  const run = async (as, values = { clientSecret: TYPED }) => {
    const started = await s.settings.signIn.start(ADMIN, values);
    await s.settings.signIn.finish({ ...(await visit(started.url, as)), binding: started.binding });
    return (await s.settings.signIn.result(ADMIN, started.id)).result;
  };
  return { ...s, visit, run };
}

const refused = (promise, status, match) => assert.rejects(promise, (err) => err.status === status && match.test(err.message));
const secretOf = (value) => ({ credentials: [{ ref: "OIDC_CLIENT_SECRET", action: "set", value }] });
const domains = (value) => ({ ops: [{ op: "set", path: ["auth", "allowedDomains"], value }] });

/** Everything the service keeps or answers, to look for a value that must be in none of it. */
async function everything(s) {
  const files = readdirSync(s.state, { recursive: true, withFileTypes: true }).filter((e) => e.isFile()).map((e) => readFileSync(join(e.parentPath, e.name), "utf8"));
  return JSON.stringify([files, await s.settings.state(ADMIN), await s.settings.history(ADMIN), await s.settings.audit(ADMIN, { limit: 100 })]);
}

test("a test with a typed secret shows what the provider said, keeps the secret nowhere, and only those values can then be saved", async (t) => {
  const s = await setup(t);
  await refused(s.settings.change(ADMIN, secretOf(TYPED)), 422, /test the sign-in/);

  const result = await s.run("listed");
  assert.deepEqual({ ...result, at: "" }, { ok: true, at: "", email: "editor@example.com", name: "Marta Rossi", emailVerified: true, domain: { name: "example.com", allowed: true }, listed: { role: "staff", kind: "custom" } });
  assert.doesNotMatch(await everything(s), new RegExp(TYPED), "not written, not audited, not answered before Save");

  await refused(s.settings.change(ADMIN, secretOf("another-secret")), 422, /test the sign-in/);
  const saved = await s.settings.change(ADMIN, secretOf(TYPED));
  assert.equal(saved.unchanged, false);
  await s.jobs.idle();
  assert.deepEqual(s.jobs.get(saved.job.id).guard, { reverted: false });
  assert.doesNotMatch(await everything(s), new RegExp(TYPED), "sealed, not readable in anything kept");
});

test("an address outside the domains on the form and in no role is told apart, without failing the test", async (t) => {
  const s = await setup(t);
  const result = await s.run("outsider", { clientSecret: TYPED, allowedDomains: ["example.com", "example.net"] });
  assert.deepEqual([result.domain, result.listed], [{ name: "other.example.net", allowed: false }, null]);
});

test("a state is used once, and one nobody started is refused", async (t) => {
  const s = await setup(t);
  const started = await s.settings.signIn.start(ADMIN, { clientSecret: TYPED });
  const back = await s.visit(started.url, "owner");
  await refused(s.settings.signIn.finish({ ...back, state: "vera-test.forged", binding: started.binding }), 409, /no sign-in test is waiting/);
  await s.settings.signIn.finish({ ...back, binding: started.binding });
  await refused(s.settings.signIn.finish({ ...back, binding: started.binding }), 409, /no sign-in test is waiting/);
});

test("a test finished in another browser session is refused and stays the starter's to finish; nobody but the owner starts or reads one", async (t) => {
  const s = await setup(t);
  const started = await s.settings.signIn.start(ADMIN, { clientSecret: TYPED });
  const back = await s.visit(started.url, "owner");
  await refused(s.settings.signIn.finish(back), 403, /another browser session/);
  await refused(s.settings.signIn.finish({ ...back, binding: "a-binding-of-another-test" }), 403, /another browser session/);
  assert.equal((await s.settings.signIn.result(ADMIN, started.id)).status, "waiting");
  await s.settings.signIn.finish({ ...back, binding: started.binding });
  assert.equal((await s.settings.signIn.result(ADMIN, started.id)).result.ok, true);

  await refused(s.settings.signIn.start(EDITOR, { clientSecret: TYPED }), 403, /owner/);
  await refused(s.settings.signIn.result(EDITOR, started.id), 403, /owner/);
  await refused(s.settings.change(EDITOR, domains(["example.com", "example.net"])), 403, /owner/);
  assert.deepEqual(await s.settings.signIn.view(EDITOR), { owner: false });
});

test("a provider error, a wrong secret and a claim set without an email fail the test, and none lets the client be saved", async (t) => {
  const s = await setup(t);
  assert.deepEqual(await s.run("nobody-the-provider-knows").then(({ ok, code, detail }) => ({ ok, code, detail })), { ok: false, code: "provider", detail: "access_denied" });
  assert.equal((await s.run("owner", { clientSecret: "wrong-secret" })).code, "secret");
  await refused(s.settings.change(ADMIN, secretOf("wrong-secret")), 422, /test the sign-in/);
  assert.equal((await s.run("noEmail")).code, "no_email");
  await refused(s.settings.change(ADMIN, secretOf(TYPED)), 422, /test the sign-in/);
});

test("the owner changes the allowed domains: written in the history, and checked after it is applied", async (t) => {
  const s = await setup(t);
  const result = await s.settings.change(ADMIN, domains(["example.com", "example.net"]));
  await s.jobs.idle();
  assert.equal(s.jobs.get(result.job.id).status, "done");
  assert.deepEqual((await s.settings.state(ADMIN)).config.auth.allowedDomains, ["example.com", "example.net"]);
  const [entry] = (await s.settings.history(ADMIN)).entries;
  assert.deepEqual([entry.kind, entry.fields], ["change", ["auth.allowedDomains[1]"]]);
});

test("a change whose sign-in check fails after applying is put back, the earlier secret with it", async (t) => {
  // The provider's document names another issuer than the tenant asks for: the doctor's `openid` row fails.
  const openidFetch = async () => new Response(JSON.stringify({ issuer: "https://elsewhere.example.test", authorization_endpoint: "https://elsewhere.example.test/authorize" }));
  const s = await setup(t, { openidFetch });
  await s.run("owner");
  const result = await s.settings.change(ADMIN, { ...domains(["example.com", "example.net"]), ...secretOf(TYPED) });
  await s.jobs.idle();
  const job = s.jobs.get(result.job.id);
  assert.deepEqual([job.status, job.guard.reverted, job.guard.code], ["failed", true, "issuer"]);
  assert.deepEqual((await s.settings.state(ADMIN)).config.auth.allowedDomains, ["example.com"]);
  const [undo] = (await s.settings.history(ADMIN)).entries;
  assert.equal(undo.kind, "undo");
  assert.equal(await s.run("owner", {}).then((r) => r.code), "secret", "the saved secret is the earlier one again, which this provider refuses");
  await refused(s.settings.retry(ADMIN, result.job.id), 409, /put back/);
});

test("a change of the client alone that cannot be applied is put back and applied again", async (t) => {
  const executor = fakeExecutor({ fail: { "apply:render": true } });
  const s = await setup(t, { executor });
  await s.run("owner");
  const result = await s.settings.change(ADMIN, secretOf(TYPED));
  await s.jobs.idle();
  assert.deepEqual(s.jobs.get(result.job.id).guard, { code: "apply", reason: "the change could not be applied", reverted: true });
  await s.jobs.idle(); // the job the put back queued
  assert.equal(executor.steps.filter((step) => step.class === "render").length, 2, "the earlier client is applied");
  assert.equal(await s.run("owner", {}).then((r) => r.code), "secret");
});
