import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { parse as parseYaml } from "yaml";
import { ADMIN, EDITOR, makeSettings } from "./test-support.mjs";
import { loadTenant } from "../../tenant/tenant.mjs";
import { renderEnv, renderSecrets } from "../../render/render-env.mjs";

// Built at run time, and holding what compose would read as its own in an env file.
const PASSWORD = `smtpword-${"p".repeat(12)} $x 'y' #z`;
const owned = (text) => text.replace("owner: sam@example.com", `owner: ${ADMIN.email}`);
const set = (key, value) => ({ op: "set", path: ["mail", key], value });
const server = () => ({
  ops: [set("host", "smtp.example.test"), set("port", 465), set("security", "tls"), set("from", "Vera@Example.test"), set("user", "vera")],
  credentials: [{ ref: "MAIL_PASSWORD", action: "set", value: PASSWORD }],
});
const refusedWith = (code) => (err) => {
  assert.equal(err.code, code, err.message);
  return true;
};
const line = (text, name) => text.split("\n").find((each) => each.startsWith(`${name}=`))?.slice(name.length + 1);

async function setup(t) {
  const s = await makeSettings({ tenantText: owned });
  t.after(s.cleanup);
  return { s, tenantFile: () => parseYaml(readFileSync(join(s.dir, "tenant.yaml"), "utf8")) };
}

test("the owner sets the mail server: the head gets its settings and its password, which is in no file in clear", async (t) => {
  const { s, tenantFile } = await setup(t);
  const result = await s.settings.change(ADMIN, server());
  assert.equal(result.restart, "render");
  assert.equal(tenantFile().mail.host, "smtp.example.test");
  assert.doesNotMatch(readFileSync(join(s.dir, "tenant.yaml"), "utf8"), /smtpword/);

  const tenant = loadTenant(s.dir);
  assert.deepEqual(JSON.parse(line(renderEnv(tenant), "TENANT_MAIL").slice(1, -1)), { host: "smtp.example.test", port: 465, security: "tls", from: "vera@example.test", user: "vera" });
  // The other keys of the fixture, which `renderSecrets` reads too.
  mkdirSync(join(s.clients, tenant.id), { recursive: true });
  for (const [ref, file] of Object.entries(tenant.credentials)) {
    const path = join(s.clients, tenant.id, String(file));
    if (typeof file === "string" && !existsSync(path)) writeFileSync(path, `value-of-${ref}\n`);
  }
  process.env.VERA_VAULT_KEY_FILE = join(s.scratch, "vault.key");
  const secrets = readFileSync(renderSecrets(tenant, { clientsDir: s.clients, outDir: join(s.scratch, "rendered") }).path, "utf8");
  assert.equal(Buffer.from(line(secrets, "TENANT_MAIL_PASSWORD_B64"), "base64").toString("utf8"), PASSWORD);
  assert.equal(line(secrets, "MAIL_PASSWORD"), undefined);
});

test("an administrator who is not the owner changes neither the mail server nor its password", async (t) => {
  // The fixture's owner is somebody else: this administrator holds every capability and still may not.
  const s = await makeSettings();
  t.after(s.cleanup);
  await assert.rejects(s.settings.change(ADMIN, server()), refusedWith("not_owner"));
  await assert.rejects(s.settings.change(ADMIN, { credentials: [{ ref: "MAIL_PASSWORD", action: "set", value: PASSWORD }] }), refusedWith("not_owner"));
  assert.equal(parseYaml(readFileSync(join(s.dir, "tenant.yaml"), "utf8")).mail, undefined);
});

test("a password is never accepted for a server reached without TLS elsewhere than this machine", async (t) => {
  const { s } = await setup(t);
  const change = server();
  change.ops.push(set("security", "none"));
  await assert.rejects(s.settings.change(ADMIN, change), /without TLS/);
});

test("without mail the head is told nothing of it", async (t) => {
  const { s } = await setup(t);
  assert.equal(line(renderEnv(loadTenant(s.dir)), "TENANT_MAIL"), undefined);
});

test("who owns the installation is changed by the owner alone, so no administrator makes themselves the one who reads the links", async (t) => {
  const { s, tenantFile } = await setup(t);
  const set = (key, value) => ({ ops: [{ op: "set", path: ["access", key], value }] });
  await s.settings.change(ADMIN, set("ownerUserId", ADMIN.userId));
  assert.equal(tenantFile().access.ownerUserId, ADMIN.userId);

  // An administrator who holds every capability, where somebody else owns the installation.
  const other = await makeSettings({ can: () => true });
  t.after(other.cleanup);
  await assert.rejects(other.settings.change(ADMIN, set("owner", ADMIN.email)), refusedWith("owner_change"));
  await assert.rejects(other.settings.change(ADMIN, set("ownerUserId", ADMIN.userId)), refusedWith("owner_change"));
  assert.equal(parseYaml(readFileSync(join(other.dir, "tenant.yaml"), "utf8")).access.owner, "sam@example.com");
});

test("a credential of an installation that happens to be named MAIL_PASSWORD stays a variable while there is no mail", async (t) => {
  const { s } = await setup(t);
  const tenant = loadTenant(s.dir);
  const clientsDir = join(s.scratch, "plain");
  mkdirSync(join(clientsDir, tenant.id), { recursive: true });
  writeFileSync(join(clientsDir, tenant.id, "mine"), "value-of-mine\n");
  const secrets = readFileSync(renderSecrets({ ...tenant, credentials: { MAIL_PASSWORD: "mine" }, models: { ...tenant.models, providers: [] }, inbox: undefined }, { clientsDir, outDir: join(s.scratch, "plain-out") }).path, "utf8");
  assert.equal(line(secrets, "MAIL_PASSWORD"), "value-of-mine");
});
