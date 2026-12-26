import assert from "node:assert/strict";
import { readdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, test } from "node:test";
import { signIdentity, verifyIdentity } from "../../secrets/identity.mjs";
import { serviceAccess } from "../../tenant/service-access.mjs";
import { serveMcp } from "../skills/mcp-http.mjs";
import { createHttp } from "./http.mjs";
import { createReader } from "./reader.mjs";
import { accessDouble, APOLLO, BOREAS, startRig } from "./reader.fixture.mjs";

const identityKey = `identity-key-${"k".repeat(36)}`;
const bearer = `code-reader-key-${"b".repeat(36)}`;
let rig;
let server;
let base;
let commit;

before(async () => {
  const keyFile = join(tmpdir(), `identity-${process.pid}.key`);
  writeFileSync(keyFile, identityKey, { mode: 0o600 });
  process.env.VERA_IDENTITY_KEY_FILE = keyFile;
  rig = await startRig();
  const repo = rig.server.repo("acme/app");
  commit = await repo.commit({ "a.txt": "x\n" });
  rig.link(APOLLO, "l1", 11, "acme/app");
  rig.link(BOREAS, "l2", 11, "acme/app");
  // The real access service reads who is asking from the header it is handed; so does this one.
  const people = accessDouble({ token: rig.token, members: rig.members, links: rig.links });
  const named = (fn) => ({ identity, ...rest }) => fn({ ...rest, identity: verifyIdentity(identity, identityKey, { aud: "code-read" }).identity.email.split("@")[0] });
  const reader = createReader({ copies: rig.copies, access: { repositories: named(people.repositories), tokenFor: named(people.tokenFor) }, git: rig.git, remote: rig.server.url });
  const authorize = serviceAccess({ aud: "code-read", tenant: {}, tenantId: "test" }).authorize;
  await new Promise((resolve) => {
    server = serveMcp({ port: 0, token: bearer, serverName: "code-reader", tools: [], call: async () => ({ text: "" }), http: createHttp({ reader, authorize }), onListening: (address) => {
      base = `http://127.0.0.1:${address.port}`;
      resolve();
    } });
  });
});
after(async () => {
  server.close();
  await rig.close();
});

/** The identity of a chat of the project the person is in, as the head signs it. */
const identity = (name, claims = {}) => signIdentity({ uid: name, email: `${name}@example.com`, aud: "code-read", project: name === "bo" ? BOREAS : APOLLO, ...claims }, identityKey);

async function post(path, body, { who, key = bearer } = {}) {
  const response = await fetch(`${base}${path}`, { method: "POST", headers: { authorization: `Bearer ${key}`, ...(who ? { "x-vera-identity": who } : {}) }, body: JSON.stringify(body) });
  return { status: response.status, body: await response.json() };
}

test("a member refreshes their project's repository, and nobody else does", async () => {
  const mine = { project: APOLLO, repository: "l1" };
  const answer = await post("/v1/refresh", mine, { who: identity("ada") });
  assert.equal(answer.status, 200);
  assert.deepEqual([answer.body.commit, answer.body.files, answer.body.truncated], [commit, 1, false]);

  assert.equal((await post("/v1/refresh", mine, { who: identity("bo") })).status, 404, "not in the project");
  assert.equal((await post("/v1/refresh", mine)).status, 401, "nobody");
  assert.equal((await post("/v1/refresh", mine, { who: identity("ada", { aud: "projects" }) })).status, 401, "signed for another service");
  assert.equal((await post("/v1/refresh", mine, { who: identity("ada"), key: `${bearer}x` })).status, 401);
});

test("the project of the chat's identity is the one asked about, and no body can name one", async () => {
  assert.equal((await post("/v1/refresh", { repository: "l1" }, { who: identity("ada") })).status, 200);
  assert.equal((await post("/v1/refresh", { project: BOREAS, repository: "l2" }, { who: identity("ada") })).status, 404);
  // A chat outside every project, asked by a member: the body's project is not believed.
  const outside = identity("ada", { project: undefined });
  const answer = await post("/v1/refresh", { project: APOLLO, repository: "l1" }, { who: outside });
  assert.deepEqual([answer.status, answer.body.code, answer.body.commit], [404, "not_found", undefined]);
});

test("a forget that names no link by a string erases nothing", async () => {
  await post("/v1/refresh", { repository: "l1" }, { who: identity("ada") });
  for (const repository of [5, "", null, ["l1"]]) {
    assert.equal((await post("/v1/forget", { project: APOLLO, repository })).status, 400, JSON.stringify(repository));
  }
  assert.equal(readdirSync(join(rig.root, "repos")).length, 1);
});

test("a paused link says why, and a removed one is erased", async () => {
  rig.links[APOLLO][0].state = "paused";
  rig.links[APOLLO][0].reason = "lost-access";
  const paused = await post("/v1/refresh", { project: APOLLO, repository: "l1" }, { who: identity("ada") });
  assert.deepEqual([paused.status, paused.body.code, paused.body.reason], [409, "paused", "lost-access"]);

  assert.equal((await post("/v1/forget", { project: APOLLO, repository: "l1" }, { key: "wrong" })).status, 401);
  assert.equal((await post("/v1/forget", { project: APOLLO })).status, 200);
  assert.equal((await post("/v1/forget", { project: BOREAS, repository: "l2" })).status, 200);
  assert.deepEqual(readdirSync(join(rig.root, "repos")), []);
});
