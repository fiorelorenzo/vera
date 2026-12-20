import { test } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parse as parseYaml } from "yaml";
import { bindOwner } from "./owner-binding.mjs";
import { PLACEHOLDER_USER_ID } from "./scaffold.mjs";

// A session token the head would answer a login with: only its expiry is read, so it is built here and not written out.
const FAKE_JWT = `header.${Buffer.from(JSON.stringify({ exp: 9999999999 })).toString("base64url")}.sig`;

const SYNC = "vera-sync@vera.example.test";
const TENANT_YAML = `id: vera\naccess:\n  owner: ada@example.test\ninbox:\n  senders:\n    - name: inbox\n      tokenRef: INBOX_TOKEN\n      userId: "${PLACEHOLDER_USER_ID}"\n`;
const tenantOf = (kind = "oidc") => ({ auth: { kind }, access: { owner: "ada@example.test" } });

/** The head's routes the binding uses, in process: the sync account's login and the ADMIN role's member route. */
async function startHead() {
  const seen = [];
  const server = createServer((req, res) => {
    let body = "";
    req.on("data", (chunk) => { body += chunk; });
    req.on("end", () => {
      const url = new URL(req.url, "http://x");
      seen.push(`${req.method} ${url.pathname}${req.headers.authorization ? " (signed in)" : ""}`);
      const json = (status, value) => { res.writeHead(status, { "content-type": "application/json" }); res.end(JSON.stringify(value)); };
      if (url.pathname === "/api/auth/login") return json(JSON.parse(body).password === "p-sync" ? 200 : 401, { token: FAKE_JWT, user: { id: "u-sync" } });
      if (!req.headers.authorization) return json(401, {});
      if (url.pathname === "/api/admin/roles/ADMIN/members") return json(200, { success: JSON.parse(body).userId });
      return json(404, {});
    });
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  return { base: `http://127.0.0.1:${server.address().port}`, seen, close: () => new Promise((resolve) => server.close(resolve)) };
}

/** The fork's script, as the head's database answers `inspect-account`. */
const database = (accounts) => async (args) => {
  assert.deepEqual(args.slice(0, 8), ["exec", "-i", "vera-librechat", "npm", "run", "--silent", "oidc-accounts", "--"]);
  assert.equal(args[8], "inspect-account");
  const found = accounts[args[9]];
  return { code: 0, stdout: `VERA_RESULT ${JSON.stringify({ command: "inspect-account", ...(found ? { found: true, ...found } : { found: false }) })}\n`, stderr: "" };
};

/** A directory that is both the tenant's and its credentials': `tenant.yaml`, and the sync account's login unless `login` is false. */
function files({ login = true } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "owner-binding-"));
  writeFileSync(join(dir, "tenant.yaml"), TENANT_YAML);
  if (login) writeFileSync(join(dir, "librechat-login"), `email: ${SYNC}\npass: p-sync`);
  return { dir, credentialDir: dir, tenantFile: join(dir, "tenant.yaml") };
}

const OWNER = "65f0000000000000000000aa";
const bind = (f, head, accounts, tenant = tenantOf()) => bindOwner({ tenant, tenantFile: f.tenantFile, credentialDir: f.credentialDir, base: head.base, container: "vera-librechat", docker: database(accounts) });

test("before the owner has signed in there is nothing to bind: the reason says what to do, and nothing is written", async () => {
  const f = files();
  const head = await startHead();
  try {
    const out = await bind(f, head, { "bob@example.test": { id: "u-other", provider: "openid", claimed: true } });
    assert.equal(out.bound, false);
    assert.match(out.reason, /ada@example\.test has not signed in yet: open the head, choose the sign-in button/);
    assert.equal(readFileSync(f.tenantFile, "utf8"), TENANT_YAML);
    assert.deepEqual(head.seen, [], "nobody was made an administrator");
  } finally {
    await head.close();
    rmSync(f.dir, { recursive: true, force: true });
  }
});

test("once the owner has signed in they become an administrator of the head, and their id is recorded as the owner's and as the inbox's user, once", async () => {
  const f = files();
  const head = await startHead();
  const accounts = { "ada@example.test": { id: OWNER, provider: "openid", claimed: true } };
  try {
    const first = await bind(f, head, accounts);
    assert.deepEqual(first, { bound: true, userId: OWNER, changedFile: true });
    assert.ok(head.seen.includes("POST /api/admin/roles/ADMIN/members (signed in)"));
    const tenantFile = parseYaml(readFileSync(f.tenantFile, "utf8"));
    assert.equal(tenantFile.access.ownerUserId, OWNER);
    assert.equal(tenantFile.inbox.senders[0].userId, OWNER);
    const again = await bind(f, head, accounts, { ...tenantOf(), access: { owner: "ada@example.test", ownerUserId: OWNER } });
    assert.equal(again.bound, true);
    assert.equal(again.changedFile, false, "a bound owner changes nothing in the file");
  } finally {
    await head.close();
    rmSync(f.dir, { recursive: true, force: true });
  }
});

test("an account that merely holds the owner's address is not bound: a password account, or one the provider has not claimed", async () => {
  for (const held of [{ id: "u-local", provider: "local", claimed: false }, { id: "u-converted", provider: "openid", claimed: false }]) {
    const f = files();
    const head = await startHead();
    try {
      const out = await bind(f, head, { "ada@example.test": held });
      assert.equal(out.bound, false);
      assert.match(out.reason, /has an account in the head that the provider has not claimed/);
      assert.equal(readFileSync(f.tenantFile, "utf8"), TENANT_YAML);
      assert.deepEqual(head.seen, [], "nobody was made an administrator");
    } finally {
      await head.close();
      rmSync(f.dir, { recursive: true, force: true });
    }
  }
});

test("an owner id the tenant already names that is not the account's is refused, changing nothing", async () => {
  const f = files();
  const head = await startHead();
  try {
    const out = await bind(f, head, { "ada@example.test": { id: OWNER, provider: "openid", claimed: true } }, { ...tenantOf(), access: { owner: "ada@example.test", ownerUserId: "65f000000000000000000099" } });
    assert.equal(out.bound, false);
    assert.match(out.reason, /access\.ownerUserId is 65f000000000000000000099 but the account of ada@example\.test is 65f0000000000000000000aa: nothing was changed/);
    assert.deepEqual(head.seen, []);
    assert.equal(readFileSync(f.tenantFile, "utf8"), TENANT_YAML);
  } finally {
    await head.close();
    rmSync(f.dir, { recursive: true, force: true });
  }
});

test("a tenant that is not on company sign-in, and an installation with no sync account login, are not bound and ask nothing of the head", async () => {
  const f = files({ login: false });
  const head = await startHead();
  const never = async () => { throw new Error("must not reach the database"); };
  try {
    const email = await bindOwner({ tenant: tenantOf("email-only"), tenantFile: f.tenantFile, credentialDir: f.credentialDir, base: head.base, container: "c", docker: never });
    assert.deepEqual(email, { bound: false, reason: "auth.kind is not oidc: the installer made the owner's account", changedFile: false });
    const noLogin = await bindOwner({ tenant: tenantOf(), tenantFile: f.tenantFile, credentialDir: f.credentialDir, base: head.base, container: "c", docker: never });
    assert.match(noLogin.reason, /no sync account login in .*librechat-login: run `veractl auth sync-account`/);
    assert.deepEqual(head.seen, []);
  } finally {
    await head.close();
    rmSync(f.dir, { recursive: true, force: true });
  }
});
