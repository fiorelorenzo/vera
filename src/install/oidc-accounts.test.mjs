import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ensureSyncAccount, inspectAccount, leftoverLocalAccounts, leftoverMessage, linkPasswordAccounts, loginFileOf, parseResult, readLogin, syncAccountEmail } from "./oidc-accounts.mjs";

// A session token the head would answer a login with: only its expiry is read, so it is built here and not written out.
const FAKE_JWT = `header.${Buffer.from(JSON.stringify({ exp: 9999999999 })).toString("base64url")}.sig`;

const tenant = { domain: "vera.example.test" };
const dir = () => mkdtempSync(join(tmpdir(), "oidc-accounts-"));
const result = (value) => `Warming up the engines...\n\x1b[33mVERA_RESULT ${JSON.stringify(value)}\x1b[0m\nignored\n`;

test("the script's result is read out of the banner lines and colour codes around it", () => {
  assert.deepEqual(parseResult(result({ created: true })), { created: true });
  assert.equal(parseResult("Error: nothing printed\n"), null);
});

test("the sync account is on the installation's own host name, so on no allowed domain and no company mailbox", () => {
  assert.equal(syncAccountEmail(tenant), "vera-sync@vera.example.test");
});

test("making the sync account hands the password over on stdin, records the login private, and drops a session saved for another account", async () => {
  const credentialDir = dir();
  try {
    writeFileSync(join(credentialDir, "librechat-session"), JSON.stringify({ base: "b", email: "old@example.test", token: "t" }));
    const calls = [];
    const docker = async (args, input) => { calls.push({ args, input }); return { code: 0, stdout: result({ created: true }), stderr: "" }; };
    const made = await ensureSyncAccount({ tenant, credentialDir, container: "vera-librechat", docker });
    assert.deepEqual(made, { email: "vera-sync@vera.example.test", created: true });
    const login = readLogin(loginFileOf(credentialDir));
    assert.equal(login.email, "vera-sync@vera.example.test");
    assert.equal(login.pass.length, 20);
    assert.equal(calls[0].input, `${login.pass}\n`);
    assert.ok(!calls[0].args.join(" ").includes(login.pass), "the password is never an argument");
    assert.equal(statSync(loginFileOf(credentialDir)).mode & 0o777, 0o600);
    assert.ok(!existsSync(join(credentialDir, "librechat-session")));
    // Again: the password the file holds for this account stays, so the account and the file keep agreeing.
    await ensureSyncAccount({ tenant, credentialDir, container: "vera-librechat", docker });
    assert.equal(calls[1].input, `${login.pass}\n`);
    // A login of another account (the first admin of an email installation) is replaced, with a new password.
    writeFileSync(loginFileOf(credentialDir), "email: ada@example.test\npass: her-old-password");
    await ensureSyncAccount({ tenant, credentialDir, container: "vera-librechat", docker });
    assert.notEqual(calls[2].input, "her-old-password\n");
    assert.equal(readLogin(loginFileOf(credentialDir)).email, "vera-sync@vera.example.test");
  } finally {
    rmSync(credentialDir, { recursive: true, force: true });
  }
});

test("a script that fails leaves the login file as it was, and the reason is the script's own", async () => {
  const credentialDir = dir();
  try {
    writeFileSync(loginFileOf(credentialDir), "email: ada@example.test\npass: keep-me-please");
    const docker = async () => ({ code: 1, stdout: "", stderr: "Error: vera-sync@vera.example.test is an account of the openid provider, not a local one" });
    await assert.rejects(ensureSyncAccount({ tenant, credentialDir, container: "c", docker }), /could not be made \(Error: vera-sync@vera\.example\.test is an account of the openid provider/);
    assert.equal(readFileSync(loginFileOf(credentialDir), "utf8"), "email: ada@example.test\npass: keep-me-please");
  } finally {
    rmSync(credentialDir, { recursive: true, force: true });
  }
});

/** A head whose login route knows one account. */
const head = (accounts) => async (url, init) => {
  const { email, password } = JSON.parse(init.body);
  return accounts[email] === password ? { ok: true, status: 200, json: async () => ({ token: "t", user: { id: "u1" } }) } : { ok: false, status: 403 };
};

test("linking the password accounts keeps the sync account out and asks the script for exactly that, a dry run included", async () => {
  const credentialDir = dir();
  try {
    writeFileSync(loginFileOf(credentialDir), "email: vera-sync@vera.example.test\npass: p-sync");
    const asked = [];
    const docker = async (args) => { asked.push(args.slice(8)); return { code: 0, stdout: result({ linked: ["ada@example.test"], dryRun: args.includes("--dry-run") }), stderr: "" }; };
    const fetchImpl = head({ "vera-sync@vera.example.test": "p-sync" });
    const done = await linkPasswordAccounts({ tenant, credentialDir, container: "c", base: "http://head", docker, fetchImpl });
    assert.deepEqual(done, { linked: ["ada@example.test"], adopted: [], dryRun: false });
    assert.deepEqual(asked[0], ["link-password-accounts", "--keep=vera-sync@vera.example.test"]);
    const dry = await linkPasswordAccounts({ tenant, credentialDir, container: "c", base: "http://head", docker, fetchImpl, dryRun: true });
    assert.equal(dry.dryRun, true);
    assert.deepEqual(asked[1], ["link-password-accounts", "--keep=vera-sync@vera.example.test", "--dry-run"]);
  } finally {
    rmSync(credentialDir, { recursive: true, force: true });
  }
});

test("linking refuses, changing nothing, while the installation has no sync account that signs in", async () => {
  const credentialDir = dir();
  try {
    const docker = async () => { throw new Error("must not reach the head's database"); };
    await assert.rejects(linkPasswordAccounts({ tenant, credentialDir, container: "c", base: "http://head", docker }), /has no login in .*librechat-login: run `veractl auth sync-account` first/);
    writeFileSync(loginFileOf(credentialDir), "email: ada@example.test\npass: hers");
    await assert.rejects(linkPasswordAccounts({ tenant, credentialDir, container: "c", base: "http://head", docker }), /has no login/, "the login of another account is not the sync account's");
    writeFileSync(loginFileOf(credentialDir), "email: vera-sync@vera.example.test\npass: wrong");
    await assert.rejects(linkPasswordAccounts({ tenant, credentialDir, container: "c", base: "http://head", docker, fetchImpl: head({ "vera-sync@vera.example.test": "right" }) }), /cannot sign in to the head \(answered 403\): nothing was changed/);
  } finally {
    rmSync(credentialDir, { recursive: true, force: true });
  }
});

test("the voices the last sync recorded are handed to the sync account in the same call that links the accounts", async () => {
  const credentialDir = dir();
  try {
    writeFileSync(loginFileOf(credentialDir), "email: vera-sync@vera.example.test\npass: p-sync");
    const asked = [];
    const docker = async (args) => { asked.push(args.slice(8)); return { code: 0, stdout: result({ linked: ["ada@example.test"], adopted: ["agent_chat"], dryRun: false }), stderr: "" }; };
    const done = await linkPasswordAccounts({ tenant, credentialDir, container: "c", base: "http://head", docker, fetchImpl: head({ "vera-sync@vera.example.test": "p-sync" }), agentIds: ["agent_chat", "agent_notes"] });
    assert.deepEqual(asked[0], ["link-password-accounts", "--keep=vera-sync@vera.example.test", "--adopt=agent_chat,agent_notes"]);
    assert.deepEqual(done.adopted, ["agent_chat"]);
  } finally {
    rmSync(credentialDir, { recursive: true, force: true });
  }
});

test("inspecting an address asks the script for it and refuses an answer it cannot read", async () => {
  const asked = [];
  const found = await inspectAccount({ container: "c", email: "ada@example.test", docker: async (args) => { asked.push(args.slice(8)); return { code: 0, stdout: result({ found: true, id: "u1", provider: "openid", claimed: true }), stderr: "" }; } });
  assert.deepEqual(asked[0], ["inspect-account", "ada@example.test"]);
  assert.equal(found.claimed, true);
  await assert.rejects(inspectAccount({ container: "c", email: "x@example.test", docker: async () => ({ code: 1, stdout: "", stderr: "Error: no database" }) }), /could not be read \(Error: no database\)/);
});

/** A head's login and admin user list, over fetch. */
const listing = (users) => async (url, init) => {
  if (url.endsWith("/api/auth/login")) return { ok: true, status: 200, json: async () => ({ token: FAKE_JWT }) };
  const offset = Number(new URL(url).searchParams.get("offset"));
  const page = users.slice(offset, offset + 100);
  return { ok: true, status: 200, json: async () => ({ users: page, total: users.length }) };
};

test("the local accounts left in the head are every password account but the sync account, across pages", async () => {
  const credentialDir = dir();
  try {
    writeFileSync(loginFileOf(credentialDir), "email: vera-sync@vera.example.test\npass: p-sync");
    const users = [
      { email: "vera-sync@vera.example.test", provider: "local" },
      { email: "owner@example.test", provider: "openid" },
      ...Array.from({ length: 120 }, (_, i) => ({ email: `p${i}@example.test`, provider: i === 110 || i === 3 ? "local" : "openid" })),
    ];
    const left = await leftoverLocalAccounts({ tenant, credentialDir, base: "http://head", fetchImpl: listing(users) });
    assert.deepEqual(left, ["p3@example.test", "p110@example.test"]);
    assert.match(leftoverMessage(left, "vera"), /^2 password accounts can still sign in to the head, past the provider: p3@example\.test, p110@example\.test\. .*veractl auth link-accounts --tenant vera/);
    assert.deepEqual(await leftoverLocalAccounts({ tenant, credentialDir, base: "http://head", fetchImpl: listing(users.filter((u) => u.provider !== "local" || u.email.startsWith("vera-sync"))) }), []);
    assert.match(leftoverMessage(["a@example.test"], "vera"), /^1 password account can still/);
    // a guest from outside has a password account on purpose and is no leftover of a person's
    assert.deepEqual(await leftoverLocalAccounts({ tenant, credentialDir, base: "http://head", fetchImpl: listing([...users.filter((u) => u.provider !== "local" || u.email.startsWith("vera-sync")), { email: "guest@example.test", provider: "local", role: "GUEST" }]) }), []);
  } finally {
    rmSync(credentialDir, { recursive: true, force: true });
  }
});

test("looking for left-behind accounts without the sync account's login is an error, not an empty answer", async () => {
  const credentialDir = dir();
  try {
    await assert.rejects(leftoverLocalAccounts({ tenant, credentialDir, base: "http://head", fetchImpl: listing([]) }), /no sync account login/);
  } finally {
    rmSync(credentialDir, { recursive: true, force: true });
  }
});
