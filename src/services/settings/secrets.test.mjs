// The keys a paired machine reads. The grant on each key decides a read, every attempt is audited, no other route returns a value,
// and a name is made, granted and set only by someone who holds `secrets.write`.
import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync, readdirSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { openSecretIndex } from "../../secrets/secret-index.mjs";
import { isEnvelope, writeVaultCredential } from "../../secrets/vault.mjs";
import { ADMIN, EDITOR, KEEPER, makeSettings } from "./test-support.mjs";
import { createServer } from "./http.mjs";

// Invented per run; it must never appear in anything but the one answer that is meant to carry it.
const VALUE = `kv-${Math.random().toString(36).slice(2)}-never-shown`;
const NEW_VALUE = `nv-${Math.random().toString(36).slice(2)}-never-shown`;
const ENV_TEXT = `ALPHA=${VALUE}-a\nBETA=${VALUE}-b`;

const withSecrets = (text) => `${text.replace("\ncredentials:\n", "\ncredentials:\n  ORPHAN_REF: orphan.token\n  SHARED_REF: { path: other/shared.token }\n")}
secrets:
  linear-vortex:
    credential: LINEAR_HOMEBASE_API_KEY
    note: Linear API key, Vortex Labs workspace
    owner: ${ADMIN.email}
    grants:
      - { surface: machine:desktop-2 }
  pitchbox-env:
    file: secrets/pitchbox-env.secret
    type: env
    path: ~/projects/pitchbox/.env
    owner: ${ADMIN.email}
    grants:
      - { surface: machine:desktop-2 }
  nobody-yet:
    file: secrets/nobody-yet.secret
    owner: ${ADMIN.email}
  instance-token:
    credential: HINDSIGHT_API_KEY
    owner: ${ADMIN.email}
    grants:
      - { surface: machine:desktop-2 }
  operators-own:
    credential: ORPHAN_REF
    owner: ${ADMIN.email}
    grants:
      - { surface: machine:desktop-2 }
  other-folder:
    credential: SHARED_REF
    owner: ${ADMIN.email}
    grants:
      - { surface: machine:desktop-2 }
`;

async function setup(t) {
  const s = await makeSettings({ tenantText: withSecrets });
  t.after(() => s.cleanup());
  const seal = (name, value) => writeVaultCredential(join(s.clients, "homebase", "secrets", `${name}.secret`), value, { aad: `homebase/secrets/${name}`, tenant: s.tenant(), env: s.env });
  seal("pitchbox-env", ENV_TEXT);
  // A hand-made credential file, as the connector's key is today.
  return { s, seal, api: s.settings.secrets, read: (who, name, body) => s.settings.secrets.read(who, name, body) };
}

const auditOf = (s, action) => s.audit.list({ limit: 200 }).filter((entry) => entry.action === action);
const everything = (s) => JSON.stringify([s.audit.list({ limit: 500 })]);

test("a granted machine and person get the value, and the read is in the audit without it", async (t) => {
  const { s, read } = await setup(t);
  const answer = await read(ADMIN, "pitchbox-env", { machineId: "desktop-2", owner: ADMIN.email });
  const { lease, ...rest } = answer;
  assert.deepEqual(rest, { name: "pitchbox-env", type: "env", path: "~/projects/pitchbox/.env", value: ENV_TEXT });
  assert.match(lease.id, /^ls_[0-9a-f]{24}$/);
  assert.ok(Date.parse(lease.expiresAt) > Date.now(), "the value comes with a lease that ends");
  const [entry] = auditOf(s, "secret.read");
  assert.equal(entry.outcome, "ok");
  assert.equal(entry.target, "pitchbox-env");
  assert.deepEqual(entry.detail, { machine: "desktop-2", person: ADMIN.email, lease: lease.id });
  assert.equal(entry.actor.email, ADMIN.email);
  assert.ok(!everything(s).includes(VALUE), "no audit entry holds a value");
  assert.equal(s.audit.verify().ok, true);
});

test("a machine or a person the key does not list is refused as if the key did not exist, and the refusal is audited", async (t) => {
  const { s, read } = await setup(t);
  const refusals = [];
  for (const [who, name, body] of [
    [ADMIN, "pitchbox-env", { machineId: "laptop", owner: ADMIN.email }],
    [ADMIN, "nobody-yet", { machineId: "desktop-2", owner: ADMIN.email }],
    [ADMIN, "no-such-key", { machineId: "desktop-2", owner: ADMIN.email }],
    [EDITOR, "pitchbox-env", { machineId: "desktop-2", owner: EDITOR.email }],
  ]) {
    await assert.rejects(read(who, name, body), (err) => {
      refusals.push({ status: err.status, code: err.code, message: err.message });
      return true;
    });
  }
  assert.deepEqual(new Set(refusals.map((r) => JSON.stringify(r))).size, 1, "an unknown name and an ungranted one look the same");
  assert.equal(refusals[0].status, 404);
  const denied = auditOf(s, "secret.read").filter((entry) => entry.outcome === "denied");
  assert.equal(denied.length, 4);
  assert.deepEqual(denied.map((entry) => entry.detail.reason).sort(), Array(4).fill("no such secret, or not granted"));
});

test("the owner in the body must be the person the request is signed for", async (t) => {
  const { read } = await setup(t);
  await assert.rejects(read(EDITOR, "pitchbox-env", { machineId: "desktop-2", owner: ADMIN.email }), (err) => err.status === 403);
  await assert.rejects(read(ADMIN, "pitchbox-env", { machineId: "desktop-2" }), (err) => err.status === 403);
  await assert.rejects(read(ADMIN, "pitchbox-env", { machineId: "Not A Machine", owner: ADMIN.email }), (err) => err.status === 400);
  await assert.rejects(read(ADMIN, "Bad_Name", { machineId: "desktop-2", owner: ADMIN.email }), (err) => err.status === 400);
});

test("a key with no value answers 409, and a credential the head may not write is never handed over, whoever named it", async (t) => {
  const { s, read } = await setup(t);
  await assert.rejects(read(ADMIN, "linear-vortex", { machineId: "desktop-2", owner: ADMIN.email }), (err) => err.status === 409 && err.code === "not_set");
  await assert.rejects(read(ADMIN, "instance-token", { machineId: "desktop-2", owner: ADMIN.email }), (err) => err.status === 403 && /installation/.test(err.message));
  // The operator's own variables and a file in another folder: plaintext files that exist and would open, and are still refused.
  writeFileSync(join(s.clients, "homebase", "orphan.token"), `${VALUE}-orphan\n`);
  mkdirSync(join(s.clients, "other"), { recursive: true });
  writeFileSync(join(s.clients, "other", "shared.token"), `${VALUE}-shared\n`);
  await assert.rejects(read(ADMIN, "operators-own", { machineId: "desktop-2", owner: ADMIN.email }), (err) => err.status === 403 && /operator's/.test(err.message));
  await assert.rejects(read(ADMIN, "other-folder", { machineId: "desktop-2", owner: ADMIN.email }), (err) => err.status === 403 && /another folder/.test(err.message));
  assert.deepEqual(auditOf(s, "secret.read").map((e) => e.outcome).sort(), ["denied", "denied", "denied", "failed"]);
  assert.ok(!everything(s).includes(VALUE));
});

test("a stored value that does not open is a failed read in the audit, not a missing value", async (t) => {
  const { s, read } = await setup(t);
  // Sealed for another name: the vault refuses it for this one.
  writeVaultCredential(join(s.clients, "homebase", "secrets", "nobody-yet.secret"), VALUE, { aad: "homebase/secrets/another-name", tenant: s.tenant(), env: s.env });
  const head = await s.store.head();
  await s.settings.change(ADMIN, { ops: [{ op: "set", path: ["secrets", "nobody-yet", "grants"], value: [{ surface: "machine:desktop-2" }] }], expectedRevision: head });
  await assert.rejects(read(ADMIN, "nobody-yet", { machineId: "desktop-2", owner: ADMIN.email }), (err) => err.status === 500 && err.code === "unreadable");
  assert.deepEqual(auditOf(s, "secret.read").map((e) => [e.outcome, e.detail.reason]), [["failed", "the stored value does not open"]]);
});

test("a malformed read is refused with 400 and is in the audit, whatever the body is", async (t) => {
  const { s, read } = await setup(t);
  for (const body of [null, [], "x", {}, { machineId: "desktop-2" }, { machineId: "Not A Machine", owner: ADMIN.email }]) {
    await assert.rejects(read(ADMIN, "pitchbox-env", body), (err) => err.status === 400 || err.status === 403, JSON.stringify(body));
  }
  await assert.rejects(read(ADMIN, "Bad_Name", { machineId: "desktop-2", owner: ADMIN.email }), (err) => err.status === 400);
  assert.equal(auditOf(s, "secret.read").filter((e) => e.outcome === "denied").length, 7);
  await assert.rejects(s.settings.secrets.put(KEEPER, "k", null), (err) => err.status === 400);
});

test("a key that is one of the credentials reads the credential's value, so the two stay one", async (t) => {
  const { s, read } = await setup(t);
  writeVaultCredential(join(s.clients, "homebase", "linear-homebase.pat"), VALUE, { aad: "homebase/LINEAR_HOMEBASE_API_KEY", tenant: s.tenant(), env: s.env });
  const answer = await read(ADMIN, "linear-vortex", { machineId: "desktop-2", owner: ADMIN.email });
  assert.equal(answer.value, VALUE);
  assert.equal(answer.type, "token");
});

test("the list says what is set and when it was last read, and holds no value", async (t) => {
  const { s, api, read } = await setup(t);
  await read(ADMIN, "pitchbox-env", { machineId: "desktop-2", owner: ADMIN.email });
  const { secrets } = await api.list(ADMIN);
  const byName = Object.fromEntries(secrets.map((row) => [row.name, row]));
  assert.deepEqual(Object.keys(byName), ["instance-token", "linear-vortex", "nobody-yet", "operators-own", "other-folder", "pitchbox-env"]);
  assert.equal(byName["pitchbox-env"].set, true);
  assert.equal(byName["nobody-yet"].set, false);
  assert.equal(byName["linear-vortex"].set, false);
  assert.equal(byName["pitchbox-env"].lastRead.machine, "desktop-2");
  assert.equal(byName["pitchbox-env"].lastRead.person, ADMIN.email);
  assert.equal(byName["nobody-yet"].lastRead, null);
  assert.deepEqual(byName["pitchbox-env"].machines, ["desktop-2"]);
  assert.ok(!JSON.stringify(secrets).includes(VALUE));
  await assert.rejects(api.list({ email: "nobody@example.com" }), (err) => err.status === 403);
  void s;
});

test("a machine's own list holds the names granted to it for its person, and nothing else", async (t) => {
  const { api } = await setup(t);
  const mine = await api.listFor(ADMIN, "desktop-2");
  assert.deepEqual(mine.secrets.map((row) => row.name), ["linear-vortex", "pitchbox-env"], "a key whose read would be refused by rule is not offered");
  assert.deepEqual(mine.secrets.find((row) => row.name === "pitchbox-env"), { name: "pitchbox-env", type: "env", note: null, path: "~/projects/pitchbox/.env" });
  assert.deepEqual((await api.listFor(ADMIN, "laptop")).secrets, []);
  assert.deepEqual((await api.listFor(EDITOR, "desktop-2")).secrets, []);
});

test("a value is set by a holder of secrets.write: a new name is owned by them and granted to the asking machine", async (t) => {
  const { s, api, read } = await setup(t);
  const made = await api.put(KEEPER, "stripe-pitchbox", { value: NEW_VALUE, machineId: "desktop-2", note: "Stripe test key", type: "token" });
  assert.equal(made.created, true);
  const file = join(s.clients, "homebase", "secrets", "stripe-pitchbox.secret");
  assert.ok(isEnvelope(readFileSync(file, "utf8")), "the file holds an envelope, not the value");
  assert.ok(!readFileSync(file, "utf8").includes(NEW_VALUE));
  assert.equal(statSync(file).mode & 0o777, 0o600);
  const yaml = readFileSync(join(s.dir, "tenant.yaml"), "utf8");
  assert.match(yaml, /stripe-pitchbox:\n\s+file: secrets\/stripe-pitchbox\.secret\n\s+note: Stripe test key\n\s+owner: keeper@example\.com\n\s+grants:\n\s+- surface: machine:desktop-2/);
  assert.ok(!yaml.includes(NEW_VALUE));
  assert.equal((await read(KEEPER, "stripe-pitchbox", { machineId: "desktop-2", owner: KEEPER.email })).value, NEW_VALUE);
  // Another machine, another person: refused.
  await assert.rejects(read(KEEPER, "stripe-pitchbox", { machineId: "laptop", owner: KEEPER.email }), (err) => err.status === 404);
  await assert.rejects(read(ADMIN, "stripe-pitchbox", { machineId: "desktop-2", owner: ADMIN.email }), (err) => err.status === 404);
  assert.deepEqual(auditOf(s, "secret.set").map((e) => [e.target, e.outcome, e.detail.created]), [["stripe-pitchbox", "ok", true]]);
  assert.ok(!everything(s).includes(NEW_VALUE));
});

test("a key made from Settings is in the index of every secret at once, typed and placed, and the index holds neither its value nor its envelope", async (t) => {
  const { s, api } = await setup(t);
  await api.put(KEEPER, "deploy-key", { value: NEW_VALUE, type: "ssh-key", machineId: "desktop-2" });
  const index = openSecretIndex({ file: join(s.state, "secret-index.sealed"), tenantId: "homebase", env: s.env });
  const row = index.read().entries.find((entry) => entry.id === "machine-key/deploy-key");
  assert.deepEqual([row.type, row.class, row.owner, row.origin], ["ssh-key", "personal", KEEPER.email, "machine-key"]);
  assert.deepEqual(row.store, { kind: "sealed-file", root: "credentials", path: "secrets/deploy-key.secret", aad: "homebase/secrets/deploy-key" });
  assert.equal(index.read().entries.find((entry) => entry.id === "machine-key/linear-vortex").store.kind, "alias", "a key that is a credential is not stored a second time");
  const stored = readFileSync(join(s.clients, "homebase", "secrets", "deploy-key.secret"), "utf8").trim();
  assert.ok(!JSON.stringify(index.read()).includes(NEW_VALUE) && !JSON.stringify(index.read()).includes(stored), "no value and no envelope in the index");
  assert.match(readFileSync(join(s.state, "secret-index.sealed"), "utf8"), /^vera-vault:v2:[0-9a-f]{16}:/);
});

test("an env value may have several lines, a plain value may not, and a path belongs to an env value", async (t) => {
  const { api } = await setup(t);
  await api.put(KEEPER, "app-env", { value: ENV_TEXT, type: "env", path: "~/app/.env", machineId: "desktop-2" });
  await assert.rejects(api.put(KEEPER, "one-line", { value: "a\nb" }), (err) => err.status === 422);
  await assert.rejects(api.put(KEEPER, "one-path", { value: "a", path: "~/x" }), (err) => err.status === 422);
  await assert.rejects(api.put(KEEPER, "rel-path", { value: "a", type: "env", path: "relative/.env" }), (err) => err.status === 422);
  await assert.rejects(api.put(KEEPER, "up-path", { value: "a", type: "env", path: "~/../etc/.env" }), (err) => err.status === 422);
  await assert.rejects(api.put(KEEPER, "empty-one", { value: "  " }), (err) => err.status === 422);
  await assert.rejects(api.put(KEEPER, "Bad_Name", { value: "a" }), (err) => err.status === 400);
  await assert.rejects(api.put(KEEPER, "bad-type", { value: "a", type: "pem" }), (err) => err.status === 422);
});

test("without secrets.write nothing is set or made, and the refusal is audited", async (t) => {
  const { s, api } = await setup(t);
  await assert.rejects(api.put(EDITOR, "stripe-pitchbox", { value: "x" }), (err) => err.status === 403);
  await assert.rejects(api.put(EDITOR, "pitchbox-env", { value: "x" }), (err) => err.status === 403);
  assert.equal(existsSync(join(s.clients, "homebase", "secrets", "stripe-pitchbox.secret")), false);
  assert.equal(auditOf(s, "secret.set").filter((e) => e.outcome === "denied").length, 2);
});

test("a value for a name that exists replaces it, from a machine it is granted to and from no other", async (t) => {
  const { s, api, read } = await setup(t);
  await assert.rejects(api.put(KEEPER, "pitchbox-env", { value: "x", machineId: "laptop" }), (err) => err.status === 404);
  await assert.rejects(api.put(ADMIN, "pitchbox-env", { value: "x", machineId: "desktop-2", note: "changed" }), (err) => err.status === 409);
  const answer = await api.put(ADMIN, "pitchbox-env", { value: "NEW=1\nOTHER=2", machineId: "desktop-2" });
  assert.equal(answer.created, false);
  assert.equal((await read(ADMIN, "pitchbox-env", { machineId: "desktop-2", owner: ADMIN.email })).value, "NEW=1\nOTHER=2");
  void s;
});

test("a value for a key that is a credential goes through the credential's own rules and is never the installation's", async (t) => {
  const { s, api, read } = await setup(t);
  const answer = await api.put(ADMIN, "linear-vortex", { value: VALUE, machineId: "desktop-2" });
  assert.equal(answer.created, false);
  assert.equal((await read(ADMIN, "linear-vortex", { machineId: "desktop-2", owner: ADMIN.email })).value, VALUE);
  assert.ok(isEnvelope(readFileSync(join(s.clients, "homebase", "linear-homebase.pat"), "utf8")));
  assert.ok(auditOf(s, "credential.set").some((e) => e.target === "LINEAR_HOMEBASE_API_KEY"));
  // The keeper holds secrets.write but the key is not theirs: for them it is not there.
  await assert.rejects(api.put(KEEPER, "linear-vortex", { value: "x" }), (err) => err.status === 404);
  await assert.rejects(api.put(ADMIN, "instance-token", { value: "x" }), (err) => err.status === 403);
});

test("granting a machine is an ordinary change on secrets.*, held by secrets.write, and what a name points at is not re-pointed from the head", async (t) => {
  const { s, read } = await setup(t);
  await assert.rejects(read(ADMIN, "nobody-yet", { machineId: "laptop", owner: ADMIN.email }), (err) => err.status === 404);
  const head = await s.store.head();
  await s.settings.change(ADMIN, { ops: [{ op: "set", path: ["secrets", "nobody-yet", "grants"], value: [{ surface: "machine:laptop" }] }], expectedRevision: head });
  const sealedFile = join(s.clients, "homebase", "secrets", "nobody-yet.secret");
  writeVaultCredential(sealedFile, "granted-value", { aad: "homebase/secrets/nobody-yet", tenant: s.tenant(), env: s.env });
  assert.equal((await read(ADMIN, "nobody-yet", { machineId: "laptop", owner: ADMIN.email })).value, "granted-value");
  /** The policy's own refusal: a 403 that names the path, never the schema's 422. */
  const refuse = (ops, path) => assert.rejects(s.settings.change(ADMIN, { ops }), (err) => err.status === 403 && err.problems.some((p) => p.path === path), JSON.stringify(ops));
  await refuse([{ op: "set", path: ["secrets", "nobody-yet", "file"], value: "secrets/pitchbox-env.secret" }], "secrets.nobody-yet");
  await refuse([{ op: "set", path: ["secrets", "linear-vortex", "credential"], value: "LINEAR_STUDIO_API_KEY" }], "secrets.linear-vortex");
  const make = (name, entry) => [{ op: "set", path: ["secrets", name], value: { owner: ADMIN.email, grants: [{ surface: "machine:desktop-2" }], ...entry } }];
  await refuse(make("taken", { credential: "HINDSIGHT_API_KEY" }), "secrets.taken.credential");
  await refuse(make("orphan", { credential: "ORPHAN_REF" }), "secrets.orphan.credential");
  await refuse(make("shared", { credential: "SHARED_REF" }), "secrets.shared.credential");
  await refuse(make("elsewhere", { file: "secrets/other.secret" }), "secrets.elsewhere.file");
  // Someone with settings.write but not secrets.write cannot grant.
  await assert.rejects(s.settings.change(EDITOR, { ops: [{ op: "set", path: ["secrets", "nobody-yet", "grants"], value: [{ surface: "machine:desktop-2" }, { surface: "machine:laptop" }] }] }), (err) => err.status === 403);
});

test("no other route returns a stored value", async (t) => {
  const { s, api, read } = await setup(t);
  await read(ADMIN, "pitchbox-env", { machineId: "desktop-2", owner: ADMIN.email });
  await api.put(ADMIN, "linear-vortex", { value: `${VALUE}-cred` });
  const changed = await s.settings.change(ADMIN, { ops: [{ op: "set", path: ["secrets", "nobody-yet", "note"], value: "a note" }] });
  const history = await s.settings.history(ADMIN, { limit: 50, skip: 0 });
  const seen = JSON.stringify([
    changed,
    await s.settings.state(ADMIN),
    await api.list(ADMIN),
    await s.settings.audit(ADMIN, { limit: 200 }),
    history,
    await Promise.all(history.entries.map((entry) => s.settings.diff(ADMIN, entry.id))),
  ]);
  assert.ok(!seen.includes(VALUE), "no listing, state, audit or history carries a value");
  for (const entry of readdirSync(join(s.scratch, "state"))) {
    const file = join(s.scratch, "state", entry);
    if (statSync(file).isFile()) assert.ok(!readFileSync(file, "utf8").includes(VALUE), `${entry} holds no value`);
  }
});

// ---- over HTTP ----------------------------------------------------------------------------------------------------------------

test("over HTTP: the routes, the status codes, no-store, and the key and the signed identity both needed", async (t) => {
  const { s, seal } = await setup(t);
  const KEY = "k".repeat(40);
  const people = { admin: ADMIN, keeper: KEEPER, editor: EDITOR };
  const server = createServer({
    settings: s.settings,
    bearer: () => KEY,
    identify: (headers) => (people[headers["x-vera-identity"]] ? { ok: true, caller: people[headers["x-vera-identity"]] } : { ok: false, status: 401, reason: "the request names nobody" }),
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => server.close());
  const base = `http://127.0.0.1:${server.address().port}`;
  const call = async (method, path, { as = "admin", body, bearer = KEY } = {}) => {
    const res = await fetch(base + path, { method, headers: { ...(bearer ? { authorization: `Bearer ${bearer}` } : {}), "x-vera-identity": as, ...(body ? { "content-type": "application/json" } : {}) }, body: body ? JSON.stringify(body) : undefined });
    return { status: res.status, cache: res.headers.get("cache-control"), json: await res.json().catch(() => null) };
  };
  void seal;
  const read = await call("POST", "/v1/secrets/pitchbox-env/read", { body: { machineId: "desktop-2", owner: ADMIN.email } });
  assert.equal(read.status, 200);
  assert.equal(read.cache, "no-store");
  assert.equal(read.json.value, ENV_TEXT);
  assert.equal((await call("POST", "/v1/secrets/pitchbox-env/read", { body: { machineId: "laptop", owner: ADMIN.email } })).status, 404);
  assert.equal((await call("POST", "/v1/secrets/pitchbox-env/read", { body: { machineId: "desktop-2", owner: ADMIN.email }, bearer: "wrong" })).status, 401);
  assert.equal((await call("POST", "/v1/secrets/pitchbox-env/read", { body: { machineId: "desktop-2", owner: ADMIN.email }, as: "forged" })).status, 401);
  assert.equal((await call("POST", "/v1/secrets/Bad_Name/read", { body: { machineId: "desktop-2", owner: ADMIN.email } })).status, 400);
  assert.equal((await call("GET", "/v1/secrets/pitchbox-env")).status, 404);
  const list = await call("GET", "/v1/secrets");
  assert.equal(list.status, 200);
  assert.ok(!JSON.stringify(list.json).includes(VALUE));
  const mine = await call("GET", "/v1/machine/secrets?machineId=desktop-2");
  assert.deepEqual(mine.json.secrets.map((row) => row.name), ["linear-vortex", "pitchbox-env"]);
  assert.equal((await call("GET", "/v1/machine/secrets")).status, 400);
  const made = await call("PUT", "/v1/secrets/new-one", { as: "keeper", body: { value: "v", machineId: "desktop-2" } });
  assert.equal(made.status, 201);
  assert.equal((await call("PUT", "/v1/secrets/new-one", { as: "keeper", body: { value: "w", machineId: "desktop-2" } })).status, 200);
  assert.equal((await call("PUT", "/v1/secrets/another", { as: "editor", body: { value: "v" } })).status, 403);
});

test("an aws key is checked when it is set: a typo is refused with the field named and never the value, and a good one is sealed like any other", async (t) => {
  const { s, api } = await setup(t);
  const id = `AKIA${"Q".repeat(16)}`;
  const secret = `${"k".repeat(20)}${VALUE.replace(/[^A-Za-z0-9]/g, "")}`;
  const bad = await api.put(KEEPER, "cloud-bad", { value: JSON.stringify({ accessKeyId: id, secretAccessKey: secret, roleArn: "not-an-arn" }), type: "aws", machineId: "desktop-2" }).catch((err) => err);
  assert.equal(bad.status, 422);
  assert.match(bad.message, /roleArn/);
  assert.equal(bad.message.includes(secret) || bad.message.includes(id), false);
  assert.equal(existsSync(join(s.clients, "homebase", "secrets", "cloud-bad.secret")), false, "nothing is sealed for a value that is refused");
  const made = await api.put(KEEPER, "cloud-ok", { value: `aws_access_key_id=${id}\naws_secret_access_key=${secret}\nregion=eu-west-1\n`, type: "aws", machineId: "desktop-2" });
  assert.deepEqual([made.created, made.set], [true, true]);
  assert.equal((await api.list(KEEPER)).secrets.find((row) => row.name === "cloud-ok").type, "aws");
  // Replacing it is judged the same way.
  await assert.rejects(api.put(KEEPER, "cloud-ok", { value: "just words" }), (err) => err.status === 422 && !err.message.includes("just words"));
  assert.ok(!everything(s).includes(secret));
});

test("what makes a key aws or dsn is not changed from the head: its type and its read-only mark are the operator's, who can change them with an import", async (t) => {
  const { s, api } = await setup(t);
  const id = `AKIA${"Q".repeat(16)}`;
  const secret = `${"k".repeat(20)}${VALUE.replace(/[^A-Za-z0-9]/g, "")}`;
  await api.put(ADMIN, "cloud-key", { value: JSON.stringify({ accessKeyId: id, secretAccessKey: secret }), type: "aws", machineId: "desktop-2" });
  await api.put(ADMIN, "db-url", { value: "postgres://u:p@db.example.test/app", type: "dsn", machineId: "desktop-2" });
  const refuse = (ops, path) => assert.rejects(s.settings.change(ADMIN, { ops }), (err) => err.status === 403 && err.problems.some((p) => p.path === path), JSON.stringify(ops));
  // An aws key turned into a token would be handed out as the long key; a dsn turned into a token, or marked read-only, would stop asking a run first.
  await refuse([{ op: "set", path: ["secrets", "cloud-key", "type"], value: "token" }], "secrets.cloud-key.type");
  await refuse([{ op: "set", path: ["secrets", "db-url", "type"], value: "token" }], "secrets.db-url.type");
  await refuse([{ op: "set", path: ["secrets", "db-url", "readOnly"], value: true }], "secrets.db-url.readOnly");
  await refuse([{ op: "set", path: ["secrets", "nobody-yet", "type"], value: "aws" }], "secrets.nobody-yet.type");
  // What is not about delivery is still an ordinary change.
  await s.settings.change(ADMIN, { ops: [{ op: "set", path: ["secrets", "db-url", "note"], value: "reports" }] });
  // The operator at a shell is bound by the schema only.
  const text = readFileSync(join(s.dir, "tenant.yaml"), "utf8");
  const edited = text.replace(/(  db-url:\n(?:    .*\n)*?    type: dsn\n)/, "$1    readOnly: true\n");
  assert.notEqual(edited, text);
  await s.settings.importText(ADMIN, edited);
  assert.equal((await api.list(ADMIN)).secrets.find((row) => row.name === "db-url").readOnly, true);
});
