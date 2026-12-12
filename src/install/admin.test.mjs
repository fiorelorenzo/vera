import { test } from "node:test";
import assert from "node:assert/strict";
import { BROWSER_UA, createUserArgs, ensureAdmin, generatePassword, usernameOf } from "./admin.mjs";

test("the create-user call takes the password on stdin: no argument carries it", () => {
  const args = createUserArgs({ container: "assistant-librechat", email: "Ada.Lovelace@example.test", name: "Ada" });
  assert.deepEqual(args, ["exec", "-i", "assistant-librechat", "npm", "run", "--silent", "create-user", "--", "Ada.Lovelace@example.test", "Ada", "ada.lovelace", "--email-verified=true"]);
  assert.equal(usernameOf("a+b@example.test"), "ab");
  assert.equal(usernameOf("@example.test"), "admin");
});

test("a generated password is 20 characters from an alphabet with no look-alikes and no shell-special character", () => {
  const p = generatePassword();
  assert.match(p, /^[a-hjkmnp-z2-9]{20}$/);
  assert.notEqual(p, generatePassword());
});

/** A head double: `accounts` maps email to `{ password, role, id }`; `create-user` adds one. */
function head(accounts = {}) {
  const calls = [];
  const fetchImpl = async (url, init = {}) => {
    calls.push(`${init.method ?? "GET"} ${new URL(url).pathname}`);
    assert.equal(init.headers["user-agent"], BROWSER_UA, "the head refuses a request that does not look like a browser");
    if (url.endsWith("/api/auth/login")) {
      const { email, password } = JSON.parse(init.body);
      const a = accounts[email];
      return a && a.password === password ? { ok: true, status: 200, json: async () => ({ token: `t-${a.id}`, user: { id: a.id } }) } : { ok: false, status: 401 };
    }
    const account = Object.values(accounts).find((a) => `Bearer t-${a.id}` === init.headers.authorization);
    return { ok: true, status: 200, json: async () => ({ role: account.role }) };
  };
  return { fetchImpl, calls };
}

test("the first admin is created through the head's script with the password on stdin, and proven by signing in as ADMIN", async () => {
  const accounts = {};
  const { fetchImpl } = head(accounts);
  const dockerCalls = [];
  const docker = async (args, input) => {
    dockerCalls.push({ args, input });
    accounts["ada@example.test"] = { password: input.trim(), role: "ADMIN", id: "65f000000000000000000001" };
    return { code: 0, stdout: "User created successfully!", stderr: "" };
  };
  const out = await ensureAdmin({ base: "http://head", container: "c", email: "ada@example.test", name: "Ada", password: "s3cret", docker, fetchImpl });
  assert.deepEqual(out, { userId: "65f000000000000000000001", created: true });
  assert.equal(dockerCalls.length, 1);
  assert.equal(dockerCalls[0].input, "s3cret\n");
  assert.ok(!dockerCalls[0].args.join(" ").includes("s3cret"));
});

test("a second run finds the admin by signing in and creates nothing", async () => {
  const { fetchImpl } = head({ "ada@example.test": { password: "pw", role: "ADMIN", id: "65f0000000000000000000aa" } });
  const docker = async () => { throw new Error("must not create"); };
  assert.deepEqual(await ensureAdmin({ base: "http://head", container: "c", email: "ada@example.test", name: "Ada", password: "pw", docker, fetchImpl }), { userId: "65f0000000000000000000aa", created: false });
});

test("an account that signs in but is not an ADMIN means the database was not empty, and says so", async () => {
  const { fetchImpl } = head({ "ada@example.test": { password: "pw", role: "USER", id: "1" } });
  await assert.rejects(ensureAdmin({ base: "http://head", container: "c", email: "ada@example.test", name: "Ada", password: "pw", docker: async () => ({ code: 0, stdout: "", stderr: "" }), fetchImpl }), /is a USER, not the ADMIN/);
});

test("a failed creation says what the script said, without ANSI colour", async () => {
  const { fetchImpl } = head({});
  const docker = async () => ({ code: 1, stdout: "\x1b[31mError: A user with that email or username already exists!\x1b[0m", stderr: "" });
  await assert.rejects(ensureAdmin({ base: "http://head", container: "c", email: "ada@example.test", name: "Ada", password: "pw", docker, fetchImpl }), /Error: A user with that email or username already exists!/);
});

test("an admin the tenant already names, whose password is not the one given, is left alone: no reset, no sign-in claimed", async () => {
  const { fetchImpl } = head({ "ada@example.test": { password: "the-real-one", role: "ADMIN", id: "65f0000000000000000000aa" } });
  const calls = [];
  const docker = async (args) => (calls.push(args), { code: 1, stdout: "Error: A user with that email or username already exists!", stderr: "" });
  const out = await ensureAdmin({ base: "http://head", container: "c", email: "ada@example.test", name: "Ada", password: "another", docker, fetchImpl, knownUserId: "65f0000000000000000000aa" });
  assert.deepEqual(out, { userId: "65f0000000000000000000aa", created: false, unverified: true });
  assert.ok(calls.every((args) => args.includes("create-user")), "the only thing asked of the head is the create that was refused");
});

test("a refused creation for an account the tenant does not name is still an error", async () => {
  const { fetchImpl } = head({});
  const docker = async () => ({ code: 1, stdout: "Error: A user with that email or username already exists!", stderr: "" });
  await assert.rejects(ensureAdmin({ base: "http://head", container: "c", email: "ada@example.test", name: "Ada", password: "pw", docker, fetchImpl }), /already exists/);
});
