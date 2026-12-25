import test from "node:test";
import assert from "node:assert/strict";
import { generateKeyPairSync } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { parse, stringify } from "yaml";
import { readCredential } from "../../secrets/vault.mjs";
import { credentialAad } from "../../secrets/vault.mjs";
import { ADMIN, EDITOR, makeSettings } from "./test-support.mjs";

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
const value = (s, ref) => readCredential(join(s.clients, "homebase", file(s).credentials[ref]), { aad: credentialAad("homebase", ref), env: s.env });
const trail = (s) => readFileSync(join(s.state, "audit.jsonl"), "utf8");
const refused = (promise, status, match) => assert.rejects(promise, (error) => error.status === status && match.test(error.message));

test("the three keys of Linear add the installation, sealed, and no key is answered or recorded", async (t) => {
  const s = await makeSettings({ tenantText: on() });
  t.after(s.cleanup);
  await refused(s.settings.codeSetup.linear(EDITOR, KEYS), 403, /administrator/);
  const result = await s.settings.codeSetup.linear(ADMIN, KEYS);
  assert.deepEqual(file(s).code.installations, [{ id: "linear", tracker: "linear", app: { clientId: "CONN_CODE_LINEAR_CLIENT_ID", clientSecret: "CONN_CODE_LINEAR_CLIENT_SECRET", webhookSecret: "CONN_CODE_LINEAR_WEBHOOK_SECRET" } }]);
  assert.equal(value(s, "CONN_CODE_LINEAR_CLIENT_SECRET"), KEYS.clientSecret);
  assert.doesNotMatch(readFileSync(join(s.clients, "homebase", "code-linear-clientsecret.secret"), "utf8"), /lin-secret/);
  for (const text of [JSON.stringify(result), trail(s), JSON.stringify(await s.settings.state(ADMIN))]) assert.doesNotMatch(text, /lin-(client|secret|hook)-/);
  // A second time replaces the values and adds nothing.
  await s.settings.codeSetup.linear(ADMIN, { ...KEYS, clientSecret: made("other") });
  assert.equal(file(s).code.installations.length, 1);
  assert.equal(value(s, "CONN_CODE_LINEAR_CLIENT_SECRET"), made("other"));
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
  assert.deepEqual(file(s).code.githubApp, { appId: 123, privateKey: "CONN_CODE_GITHUB_APP_KEY" });
  assert.equal(value(s, "CONN_CODE_GITHUB_APP_KEY"), PEM.trimEnd());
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
  assert.equal(file(s).code.projects[0].credential, "CONN_CODE_TOKEN_APP");
  assert.equal(value(s, "CONN_CODE_TOKEN_APP"), "github_pat_0123456789");
});

test("choosing a voice writes the code server and its key, and unchoosing the last takes the server away", async (t) => {
  const s = await makeSettings({ tenantText: on() });
  t.after(s.cleanup);
  const [voice] = file(s).voices;
  await refused(s.settings.codeSetup.voices(ADMIN, { voices: ["nobody"] }), 422, /no voice/);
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
