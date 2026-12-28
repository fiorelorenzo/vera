import test from "node:test";
import assert from "node:assert/strict";
import { generateKeyPairSync } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { parse, stringify } from "yaml";
import { readCredential } from "../../secrets/vault.mjs";
import { credentialAad } from "../../secrets/vault.mjs";
import { withheldReason } from "./secret-withheld.mjs";
import { ADMIN, EDITOR, FIXTURE, makeSettings } from "./test-support.mjs";

const PEM = generateKeyPairSync("rsa", { modulusLength: 2048 }).privateKey.export({ type: "pkcs1", format: "pem" });
// Built here, not written out: a literal that looks like a key stops the secret scan.
const made = (name) => `lin-${name}-${"0".repeat(10)}`;
const KEYS = { clientId: made("client"), clientSecret: made("secret"), webhookSecret: made("hook") };

const on = (more = {}) => (text) => {
  const tenant = parse(text);
  Object.assign(tenant.features, { code: true, escalation: true, ...more });
  return stringify(tenant);
};
const withProject = (text) => {
  const tenant = parse(on()(text));
  tenant.credentials.APP_ID = "linear.id";
  tenant.credentials.APP_SECRET = "linear.secret";
  tenant.credentials.HOOK = "linear.hook";
  tenant.credentials.GH = "github.token";
  tenant.code = {
    installations: [{ id: "lin", tracker: "linear", app: { clientId: "APP_ID", clientSecret: "APP_SECRET", webhookSecret: "HOOK" } }],
    projects: [{ id: "app", installation: "lin", repos: [{ repo: "example/app" }], credential: "GH" }],
  };
  return stringify(tenant);
};

/** GitHub: `GET /app` for the App, a repository read, and the branch request that tells whether a token writes. */
const github = ({ app = 200, write = 422 } = {}) => {
  const seen = [];
  const fetch = async (url, init = {}) => {
    seen.push(`${init.method ?? "GET"} ${new URL(url).pathname}`);
    const status = url.endsWith("/app") ? app : url.endsWith("/git/refs") ? write : 200;
    return new Response(JSON.stringify({ id: 1, slug: "vera" }), { status });
  };
  return { fetch, seen };
};

const file = (s) => parse(readFileSync(join(s.dir, "tenant.yaml"), "utf8"));
const value = (s, ref) => readCredential(join(s.clients, "homebase", file(s).credentials[ref]), { aad: credentialAad("homebase", ref), tenant: file(s), env: s.env });
const trail = (s) => readFileSync(join(s.state, "audit.jsonl"), "utf8");
const refused = (promise, status, match) => assert.rejects(promise, (error) => error.status === status && [error.message, ...(error.problems ?? []).map((problem) => problem.message)].some((text) => match.test(text)));

test("the three keys of Linear add the installation, sealed, and no key is answered or recorded", async (t) => {
  const s = await makeSettings({ tenantText: on() });
  t.after(s.cleanup);
  await refused(s.settings.codeSetup.linear(EDITOR, KEYS), 403, /administrator/);
  const result = await s.settings.codeSetup.linear(ADMIN, KEYS);
  assert.deepEqual(file(s).code.installations, [{ id: "linear", tracker: "linear", app: { clientId: "VERA_CODE_LINEAR_CLIENT_ID", clientSecret: "VERA_CODE_LINEAR_CLIENT_SECRET", webhookSecret: "VERA_CODE_LINEAR_WEBHOOK_SECRET" } }]);
  assert.equal(value(s, "VERA_CODE_LINEAR_CLIENT_SECRET"), KEYS.clientSecret);
  assert.doesNotMatch(readFileSync(join(s.clients, "homebase", "code-linear-clientsecret.secret"), "utf8"), /lin-secret/);
  for (const text of [JSON.stringify(result), trail(s), JSON.stringify(await s.settings.state(ADMIN))]) assert.doesNotMatch(text, /lin-(client|secret|hook)-/);
  // A second time replaces the values and adds nothing.
  await s.settings.codeSetup.linear(ADMIN, { ...KEYS, clientSecret: made("other") });
  assert.equal(file(s).code.installations.length, 1);
  assert.equal(value(s, "VERA_CODE_LINEAR_CLIENT_SECRET"), made("other"));
});

test("nothing is set up while Vera Code is off, or from a key with spaces in it", async (t) => {
  const s = await makeSettings();
  t.after(s.cleanup);
  await refused(s.settings.codeSetup.linear(ADMIN, KEYS), 422, /turn Vera Code on/);
  await refused(s.settings.codeSetup.voices(ADMIN, { voices: [] }), 422, /turn Vera Code on/);
  const on_ = await makeSettings({ tenantText: on() });
  t.after(on_.cleanup);
  await refused(on_.settings.codeSetup.linear(ADMIN, { ...KEYS, clientId: "two words" }), 422, /Client ID/);
});

test("the GitHub App is saved with its PEM only when GitHub takes it", async (t) => {
  const bad = await makeSettings({ tenantText: on(), codeFetch: github({ app: 401 }).fetch });
  t.after(bad.cleanup);
  await refused(bad.settings.codeSetup.githubApp(ADMIN, { appId: "123", privateKey: PEM }), 422, /GitHub refuses/);
  assert.equal(file(bad).code?.githubApp, undefined);
  const s = await makeSettings({ tenantText: on(), codeFetch: github().fetch });
  t.after(s.cleanup);
  await refused(s.settings.codeSetup.githubApp(ADMIN, { appId: "123", privateKey: "not a key" }), 422, /\.pem/);
  await refused(s.settings.codeSetup.githubApp(EDITOR, { appId: "123", privateKey: PEM }), 403, /administrator/);
  await s.settings.codeSetup.githubApp(ADMIN, { appId: "123", privateKey: PEM.replaceAll("\n", "\r\n") });
  assert.deepEqual(file(s).code.githubApp, { appId: 123, privateKey: "VERA_CODE_GITHUB_APP_KEY", slug: "vera" });
  assert.equal(value(s, "VERA_CODE_GITHUB_APP_KEY"), PEM.trimEnd());
  assert.doesNotMatch(trail(s), /PRIVATE KEY/);
});

test("a project's token is saved only when it may write its repository", async (t) => {
  const bad = await makeSettings({ tenantText: withProject, codeFetch: github({ write: 403 }).fetch });
  t.after(bad.cleanup);
  await refused(bad.settings.codeSetup.projectToken(ADMIN, "app", { value: "github_pat_0123456789" }), 422, /cannot merge on example\/app/);
  assert.equal(file(bad).code.projects[0].credential, "GH");
  const git = github();
  const s = await makeSettings({ tenantText: withProject, codeFetch: git.fetch });
  t.after(s.cleanup);
  await refused(s.settings.codeSetup.projectToken(EDITOR, "app", { value: "github_pat_0123456789" }), 403, /administrator/);
  assert.deepEqual(git.seen, [], "nobody but an administrator sends a token anywhere");
  await s.settings.codeSetup.projectToken(ADMIN, "app", { value: "github_pat_0123456789" });
  const ref = file(s).code.projects[0].credential;
  assert.match(ref, /^VERA_CODE_TOKEN_APP_[0-9A-F]{8}$/);
  assert.equal(value(s, ref), "github_pat_0123456789");
});

test("choosing a voice writes the code server and its key, and unchoosing the last takes the server away", async (t) => {
  const s = await makeSettings({ tenantText: on() });
  t.after(s.cleanup);
  const [voice] = file(s).voices;
  await refused(s.settings.codeSetup.voices(ADMIN, { voices: ["nobody"] }), 422, /no agent/);
  await s.settings.codeSetup.voices(ADMIN, { voices: [voice.id] });
  assert.equal(file(s).servers.find((server) => server.name === "code").transport.url, "http://127.0.0.1:8329/mcp");
  assert.ok(file(s).voices[0].servers.includes("code"));
  assert.match(value(s, "CODE_API_KEY"), /^[0-9a-f]{64}$/);
  const key = value(s, "CODE_API_KEY");
  await s.settings.codeSetup.voices(ADMIN, { voices: [] });
  assert.equal(file(s).servers.find((server) => server.name === "code"), undefined);
  assert.ok(!file(s).voices[0].servers.includes("code"));
  await s.settings.codeSetup.voices(ADMIN, { voices: [voice.id] });
  assert.equal(value(s, "CODE_API_KEY"), key, "the key is made once");
});

/** A connector of the head's own that signs in with `ref`. */
const holding = (ref, more = (tenant) => tenant) => (text) => {
  const tenant = parse(more(text));
  tenant.credentials[ref] = "held.secret";
  tenant.servers.push({ name: "code-github-app", transport: { kind: "streamable-http", url: "https://mcp.example.com/mcp" }, auth: { kind: "header", header: "Authorization", ref, scheme: "Bearer" }, healthcheck: { tool: "ping", args: {} }, chatMenu: false, timeout: 1000, identity: "homebase", writeTools: [] });
  tenant.voices[0].servers.push("code-github-app");
  return stringify(tenant);
};

test("a key typed here never replaces one a connector signs in with", async (t) => {
  // A connector may hold any `CONN_` name, so Vera Code's keys are not among them.
  const s = await makeSettings({ tenantText: holding("CONN_CODE_GITHUB_APP_KEY", on()), codeFetch: github().fetch });
  t.after(s.cleanup);
  await s.settings.codeSetup.githubApp(ADMIN, { appId: "123", privateKey: PEM });
  assert.equal(file(s).servers.find((server) => server.name === "code-github-app").auth.ref, "CONN_CODE_GITHUB_APP_KEY");
  assert.equal(file(s).code.githubApp.privateKey, "VERA_CODE_GITHUB_APP_KEY");
  // And where a hand edit gave a connector one of Vera Code's names, nothing is written over it.
  const held = await makeSettings({ tenantText: holding("VERA_CODE_GITHUB_APP_KEY", on()), codeFetch: github().fetch });
  t.after(held.cleanup);
  await refused(held.settings.codeSetup.githubApp(ADMIN, { appId: "123", privateKey: PEM }), 422, /already used elsewhere/);
});

test("no connector is given a key of Vera Code, and Vera Code is pointed at none of a connector's", async (t) => {
  const s = await makeSettings({ tenantText: holding("CONN_HELD", withProject) });
  t.after(s.cleanup);
  const at = file(s).servers.findIndex((server) => server.name === "code-github-app");
  const change = (ops) => s.settings.change(ADMIN, { ops });
  await refused(change([{ op: "set", path: ["servers", at, "auth", "ref"], value: "GH" }]), 403, /cannot share the credential GH/);
  await refused(change([{ op: "set", path: ["code", "projects", 0, "credential"], value: "CONN_HELD" }]), 403, /cannot share the credential CONN_HELD/);
});

test("replacing the App takes the old key's entry with it, and two long projects get a token each", async (t) => {
  const handMade = (text) => {
    const tenant = parse(withProject(text));
    tenant.credentials.OLD_APP_KEY = "old-app.pem";
    tenant.code.githubApp = { appId: 1, privateKey: "OLD_APP_KEY" };
    const long = "a".repeat(40);
    /** Two ids that differ only in their last character, past where a credential's name is cut. */
    tenant.code.projects = ["1", "2"].map((tail) => ({ id: `${long}${tail}`, installation: "lin", team: `T${tail}`, repos: [{ repo: `example/${tail}` }], credential: "GH" }));
    return stringify(tenant);
  };
  const s = await makeSettings({ tenantText: handMade, codeFetch: github().fetch });
  t.after(s.cleanup);
  await s.settings.codeSetup.githubApp(ADMIN, { appId: "123", privateKey: PEM });
  assert.equal(file(s).credentials.OLD_APP_KEY, undefined);
  // The old key's value is not kept by the file: the history says the change is not undone, rather than failing on it.
  const [latest] = await s.store.history({ limit: 1 });
  assert.equal(latest.kind, "code-keys");
  await refused(s.settings.undo(ADMIN, { commit: latest.id }), 409, /old value is not kept/);
  for (const { id } of file(s).code.projects) await s.settings.codeSetup.projectToken(ADMIN, id, { value: "github_pat_0123456789" });
  const [one, two] = file(s).code.projects.map((project) => project.credential);
  assert.notEqual(one, two);
  // Taken away by an ordinary change, the App's entry goes in the same one.
  await refused(s.settings.change(ADMIN, { ops: [{ op: "unset", path: ["code", "githubApp"] }] }), 403, /remove the credential VERA_CODE_GITHUB_APP_KEY/);
});

test("a key of Vera Code is lent to no machine or run, also where a hand edit made a connector share it", () => {
  const config = parse(holding("CONN_HELD", withProject)(readFileSync(FIXTURE, "utf8")));
  config.code.projects[0].credential = "CONN_HELD";
  assert.match(withheldReason(config, config, { credential: "CONN_HELD" }), /not given to a machine/);
  config.code.projects[0].credential = "GH";
  assert.equal(withheldReason(config, config, { credential: "CONN_HELD" }), null);
});

test("a project's token replaces a hand-named one without leaving its entry behind, and one shared stays", async (t) => {
  const shared = (text) => {
    const tenant = parse(withProject(text));
    tenant.credentials.CONN_SHARED = "shared.token";
    tenant.credentials.CONN_OWN = "own.token";
    tenant.code.projects = [
      { id: "app", installation: "lin", team: "A", repos: [{ repo: "example/app" }], credential: "CONN_OWN" },
      { id: "site", installation: "lin", team: "B", repos: [{ repo: "example/site" }], credential: "CONN_SHARED" },
      { id: "docs", installation: "lin", team: "C", repos: [{ repo: "example/docs" }], credential: "CONN_SHARED" },
    ];
    return stringify(tenant);
  };
  const s = await makeSettings({ tenantText: shared, codeFetch: github().fetch });
  t.after(s.cleanup);
  for (const id of ["app", "site"]) await s.settings.codeSetup.projectToken(ADMIN, id, { value: "github_pat_0123456789" });
  assert.equal(file(s).credentials.CONN_OWN, undefined);
  assert.equal(file(s).credentials.CONN_SHARED, "shared.token");
});

test("a provider of a kind nobody knows is refused as a bad configuration, not as a fault", async (t) => {
  const s = await makeSettings({ tenantText: on() });
  t.after(s.cleanup);
  await assert.rejects(s.settings.change(ADMIN, { ops: [{ op: "append", path: ["models", "providers"], value: { id: "odd", kind: "nope", label: "Odd", models: [] } }] }), (error) => error.status >= 400 && error.status < 500);
});

test("an administrator turns reading the linked code on and off, and the reader's key is made sealed with it", async (t) => {
  const s = await makeSettings({
    tenantText: (text) => {
      const tenant = parse(text);
      tenant.features.settings = true;
      tenant.credentials.SETTINGS_API_KEY = "settings.token";
      return stringify(tenant);
    },
  });
  t.after(s.cleanup);
  await refused(s.settings.codeSetup.reading(EDITOR, { on: true }), 403, /administrator/);
  await s.settings.codeSetup.reading(ADMIN, { on: true });
  assert.equal(file(s).features.codeReader, true);
  assert.equal(file(s).credentials.CODE_READER_API_KEY, "code-reader.token");
  const key = value(s, "CODE_READER_API_KEY");
  assert.ok(key.length >= 32);
  assert.ok(!readFileSync(join(s.clients, "homebase", "code-reader.token"), "utf8").includes(key));
  assert.ok(!trail(s).includes(key));
  await s.settings.codeSetup.reading(ADMIN, { on: false });
  assert.equal(file(s).features.codeReader, false);
  // Turned on again, the key the services hold stays the one they hold.
  await s.settings.codeSetup.reading(ADMIN, { on: true });
  assert.equal(value(s, "CODE_READER_API_KEY"), key);
});
