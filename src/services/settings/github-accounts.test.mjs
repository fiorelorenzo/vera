// The installation's GitHub App made from a manifest in one step, written through the Settings service's own change pipeline, with Vera
// Code off: a double of GitHub converts the code.
import test from "node:test";
import assert from "node:assert/strict";
import { generateKeyPairSync } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { parse } from "yaml";
import { credentialAad, readCredential } from "../../secrets/vault.mjs";
import { fakeGitHub } from "../code/github.fixture.mjs";
import { createGitHubAccounts } from "./github-accounts.mjs";
import { memoryMongo } from "./mongo.fixture.mjs";
import { ADMIN, EDITOR, can, makeSettings } from "./test-support.mjs";

const PEM = generateKeyPairSync("rsa", { modulusLength: 2048 }).privateKey.export({ type: "pkcs1", format: "pem" });
// Built here, not written out: a literal that looks like a key stops the secret scan.
const SECRET = `ghs-client-${"0".repeat(20)}`;

async function world(t) {
  const s = await makeSettings();
  t.after(s.cleanup);
  const github = fakeGitHub();
  const file = () => parse(readFileSync(join(s.dir, "tenant.yaml"), "utf8"));
  const accounts = createGitHubAccounts({
    tenantNow: async () => file(),
    credential: () => "",
    mongo: memoryMongo(),
    person: async (userId) => [ADMIN, EDITOR].find((each) => each.userId === userId) ?? null,
    can,
    keepApp: s.settings.codeSetup.githubAppMade,
    audit: s.audit,
    env: s.env,
    fetch: github.fetch,
  });
  const value = (ref) => readCredential(join(s.clients, "homebase", file().credentials[ref]), { aad: credentialAad("homebase", ref), env: s.env });
  return { s, github, accounts, file, value };
}

test("an administrator's one step on GitHub leaves the App set up, sealed, writing issues and boards and nothing else", async (t) => {
  const { s, github, accounts, file, value } = await world(t);
  await assert.rejects(accounts.startApp(EDITOR, {}), { status: 403 });
  const started = await accounts.startApp(ADMIN, { organization: "acme" });
  assert.match(started.action, /^https:\/\/github\.com\/organizations\/acme\/settings\/apps\/new\?state=/);
  const manifest = JSON.parse(started.manifest);
  assert.deepEqual(manifest.default_permissions, { contents: "read", metadata: "read", issues: "write", pull_requests: "read", organization_projects: "write" });
  assert.equal(manifest.public, false);
  const code = github.create(started.manifest, { id: 4242, slug: "vera-acme", pem: PEM, clientId: "Iv1.0123456789", clientSecret: SECRET });
  const state = new URL(started.action).searchParams.get("state");
  await assert.rejects(accounts.finishApp({ state, code, binding: "somebody-else" }), { status: 403 });
  assert.equal(file().code?.githubApp, undefined);
  assert.deepEqual(await accounts.finishApp({ state, code, binding: started.binding }), { returnTo: "/settings?area=code" });
  assert.deepEqual(file().code.githubApp, { appId: 4242, privateKey: "VERA_CODE_GITHUB_APP_KEY", slug: "vera-acme", clientId: "Iv1.0123456789", clientSecret: "VERA_CODE_GITHUB_CLIENT_SECRET" });
  assert.equal(value("VERA_CODE_GITHUB_CLIENT_SECRET"), SECRET);
  assert.equal(value("VERA_CODE_GITHUB_APP_KEY"), PEM.trimEnd());
  assert.doesNotMatch(readFileSync(join(s.state, "audit.jsonl"), "utf8"), /PRIVATE KEY|ghs-client/);
  await assert.rejects(accounts.startApp(ADMIN, {}), { status: 409 }, "one App per installation");
});

test("an App set up by hand takes its sign-in values with Vera Code off, and keeps them when its key is replaced", async (t) => {
  const own = await makeSettings({ codeFetch: async () => new Response(JSON.stringify({ id: 1, slug: "vera" }), { status: 200 }) });
  t.after(own.cleanup);
  const tenant = () => parse(readFileSync(join(own.dir, "tenant.yaml"), "utf8"));
  await assert.rejects(own.settings.codeSetup.githubSignIn(ADMIN, { clientId: "Iv1.0123456789", clientSecret: SECRET }), { status: 422 });
  await own.settings.codeSetup.githubApp(ADMIN, { appId: "7", privateKey: PEM });
  await own.settings.codeSetup.githubSignIn(ADMIN, { clientId: "Iv1.0123456789", clientSecret: SECRET });
  await own.settings.codeSetup.githubApp(ADMIN, { appId: "7", privateKey: PEM });
  assert.equal(tenant().code.githubApp.clientId, "Iv1.0123456789");
  await own.settings.codeSetup.githubApp(ADMIN, { appId: "8", privateKey: PEM });
  assert.deepEqual(tenant().code.githubApp, { appId: 8, privateKey: "VERA_CODE_GITHUB_APP_KEY", slug: "vera" }, "another App keeps nothing of the first");
  assert.equal(tenant().credentials.VERA_CODE_GITHUB_CLIENT_SECRET, undefined);
});
