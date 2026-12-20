import "./scratch-home.fixture.mjs";
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { stringify as stringifyYaml, parse as parseYaml } from "yaml";
import { readFileSync } from "node:fs";
import { dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { runAuthCommand } from "./lib/auth.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));

/** The example tenant as an `oidc` (or `email-only`) one in a directory of its own, with a clients directory beside it. */
function installation({ oidc = true } = {}) {
  const root = mkdtempSync(join(tmpdir(), "cli-auth-"));
  const tenantDir = join(root, "tenant");
  mkdirSync(tenantDir);
  const tenant = parseYaml(readFileSync(join(HERE, "../tenant/tenant.example.yaml"), "utf8"));
  if (oidc) {
    tenant.auth = { kind: "oidc", provider: "google", allowedDomains: ["example.com"] };
    Object.assign(tenant.credentials, { OIDC_CLIENT_ID: "id.secret", OIDC_CLIENT_SECRET: "secret.secret", OPENID_SESSION_SECRET: "session.secret" });
  }
  writeFileSync(join(tenantDir, "tenant.yaml"), stringifyYaml(tenant));
  const env = { VERA_TENANT_DIR: tenantDir, VERA_CLIENTS_DIR: join(root, "clients") };
  return { root, env, tenantId: tenant.id, credentialDir: join(root, "clients", tenant.id) };
}

async function inside(env, fn) {
  const before = Object.fromEntries(Object.keys(env).map((key) => [key, process.env[key]]));
  Object.assign(process.env, env);
  try {
    return await fn();
  } finally {
    for (const [key, value] of Object.entries(before)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
}

test("a subcommand that does not exist, and a missing --tenant, are usage errors", async () => {
  await assert.rejects(runAuthCommand(["rotate", "--tenant", "x"]), /unknown subcommand "rotate"/);
  await assert.rejects(runAuthCommand(["bind-owner"]), /--tenant <id> is required/);
  await assert.rejects(runAuthCommand(["bind-owner", "--tenant", "x", "--force"]), /unexpected argument "--force"/);
  await assert.rejects(runAuthCommand(["sync-account", "--tenant", "x", "--dry-run"]), /unexpected argument "--dry-run"/);
});

test("a tenant on email sign-in is refused, saying what to set first, and the machine is not touched", async () => {
  const w = installation({ oidc: false });
  try {
    const exec = async () => { throw new Error("must not run docker"); };
    await inside(w.env, () => assert.rejects(runAuthCommand(["sync-account", "--tenant", w.tenantId], { env: w.env, exec }), /has auth\.kind "email-only": set auth\.kind: oidc in its tenant\.yaml first/));
  } finally {
    rmSync(w.root, { recursive: true, force: true });
  }
});

test("sync-account runs the fork's script in the head's container and says where the login is", async () => {
  const w = installation();
  try {
    const out = [];
    const calls = [];
    const exec = async (cmd, args, opts) => { calls.push({ cmd, args, input: opts.input }); return { code: 0, stdout: `VERA_RESULT ${JSON.stringify({ created: true })}\n`, stderr: "" }; };
    const code = await inside(w.env, () => runAuthCommand(["sync-account", "--tenant", w.tenantId], { env: w.env, exec, out: (l) => out.push(l) }));
    assert.equal(code, 0);
    assert.equal(calls[0].cmd, "docker");
    assert.deepEqual(calls[0].args.slice(0, 8), ["exec", "-i", "vera-librechat", "npm", "run", "--silent", "oidc-accounts", "--"]);
    assert.match(out[0], /^made the sync account vera-sync@vera\.example\.com; its login is in .*librechat-login$/);
    assert.match(readFileSync(join(w.credentialDir, "librechat-login"), "utf8"), /^email: vera-sync@vera\.example\.com\npass: /);
  } finally {
    rmSync(w.root, { recursive: true, force: true });
  }
});

test("bind-owner before the owner has signed in exits 1 saying so; link-accounts before the sync account exists refuses", async () => {
  const w = installation();
  try {
    const out = [];
    const exec = async () => { throw new Error("must not run docker"); };
    const bound = await inside(w.env, () => runAuthCommand(["bind-owner", "--tenant", w.tenantId], { env: w.env, exec, out: (l) => out.push(l) }));
    assert.equal(bound, 1);
    assert.match(out.join("\n"), /the owner is not bound yet: no sync account login in .*run `veractl auth sync-account`/);
    await inside(w.env, () => assert.rejects(runAuthCommand(["link-accounts", "--tenant", w.tenantId], { env: w.env, exec }), /run `veractl auth sync-account` first/));
  } finally {
    rmSync(w.root, { recursive: true, force: true });
  }
});
