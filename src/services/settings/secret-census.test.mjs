// The index of every secret on a realistic installation, built in a temp directory the way an installation looks before its index is written: the index made
// at the service's start, a rekey on a copy, and a backup and restore that keep every entry. Never the live state directory.
import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { cpSync, createReadStream, createWriteStream, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import { stringify } from "yaml";
import { loadTenant } from "../../tenant/tenant.mjs";
import { MAX_CREDENTIAL_BYTES, readCredential, credentialAad, envelopeInfo, keyId, loadVaultKey, open, openSealed, loadKeyRing, seal } from "../../secrets/vault.mjs";
import { canonical, inspect, openSecretIndex, readStore } from "../../secrets/secret-index.mjs";
import { rekey, vaultStatus } from "../../secrets/secret-rekey.mjs";
import { INSTALLATION, readHolders } from "../../secrets/holder-keys.mjs";
import { buildTenant, tenantFiles } from "../../install/scaffold.mjs";
import { createDocker } from "../../install/backup/docker.mjs";
import { writeBackup } from "../../install/backup/run.mjs";
import { installPlan } from "../../install/backup/sources.mjs";
import { installContext } from "../../install/backup/context.mjs";
import { restoreBackup } from "../../install/backup/restore.mjs";
import { adoptHolderKeys, censusOf, indexFileFor, reconcileIndex, secretRoots } from "./secret-census.mjs";

const PASS = { passphrase: "a long enough passphrase" };
const OWNER = "owner@example.test";
const MEMBER = "member@example.test";
const ID = "vera";

// Invented per run (AGENTS.md: a secret-shaped literal in a test is a finding).
const fake = (name) => `fx-${name}-${Math.random().toString(36).slice(2)}${Math.random().toString(36).slice(2)}`;

const header = (ref) => ({ kind: "header", header: "Authorization", ref, scheme: "Bearer" });
const server = (name, url, extra = {}) => ({ name, transport: { kind: "streamable-http", url }, auth: { kind: "none" }, chatMenu: false, timeout: 60000, identity: name, ...extra });

/** An installation before its index is written: the layout of `veractl install`, a tenant that uses every store, every sealed value under the one key. */
function realInstall(root = mkdtempSync(join(tmpdir(), "census-"))) {
  const home = join(root, "admin");
  const svc = join(root, "home");
  const state = join(home, ".local/state/vera", ID);
  const config = join(home, ".config/vera");
  const product = join(root, "product");
  const clients = join(config, "credentials");
  const creds = join(clients, ID);
  const tenantDir = join(config, "tenants", ID);
  mkdirSync(join(product, "deploy/compose"), { recursive: true });
  writeFileSync(join(product, "deploy/compose/compose.yml"), "name: vera\nservices:\n  mongodb:\n    image: mongo:8.0.20\nvolumes:\n  librechat-data:\n");
  for (const dir of [join(state, "data"), join(state, "push"), join(state, "settings"), tenantDir, creds, join(creds, "secrets"), join(clients, "shared"), join(svc, ".local/state")]) mkdirSync(dir, { recursive: true });
  writeFileSync(join(state, "compose.env"), [
    `VERA_STATE=${state}`, `VERA_REPO=${product}`, `VERA_DATA=${join(state, "data")}`, `VERA_PUSH_STATE=${join(state, "push")}`,
    `VERA_SKILLS=${join(state, "skills-none")}`, `VERA_ARTIFACTS=${join(state, "artifacts-none")}`,
    `VERA_HOME=${home}`, `VERA_SVC_HOME=${svc}`, `VERA_CONFIG_HOME=${config}`, `VERA_TENANT_ID=${ID}`,
    `VERA_TENANT_DIR=${tenantDir}`, `VERA_CLIENTS_DIR=${clients}`,
    "VERA_DB_URI=mongodb://vera:pw@127.0.0.1:27018/LibreChat?authSource=admin", "VERA_SERVICES_IMAGE=services:test",
  ].join("\n") + "\n");

  const env = { VERA_CLIENTS_DIR: clients, VERA_VAULT_KEY_FILE: join(config, "vault.key"), VERA_STATE_DIR: state, VERA_DATA: join(state, "data") };
  const key = loadVaultKey({ env, create: true });
  const values = new Map(); // id -> { value, aad }
  const sealedOld = (id, value, aad, path) => {
    writeFileSync(path, `${seal(value, { key, aad })}\n`, { mode: 0o600 });
    values.set(id, { value, aad });
  };

  // The tenant: connector credentials (sealed, bare, in the shared folder), machine keys of every class and type, and hosted accounts.
  const tenant = buildTenant({ domain: "vera.example.test", adminEmail: "admin@vera.example.test", id: ID });
  tenant.servers.push(
    server("gws-work", "http://127.0.0.1:8772/mcp", { hosted: { kind: "google-workspace", clientFile: "google-oauth-work.pat", email: "work@example.test" } }),
    server("openwa", "http://127.0.0.1:2785/mcp", { owner: OWNER, auth: header("OPENWA_API_KEY"), hosted: { kind: "openwa", account: "owner", adminKeyFile: "openwa-admin.key" } }),
    server("telegram", "http://127.0.0.1:2786/mcp", { owner: OWNER, auth: header("TELEGRAM_MCP_TOKEN"), hosted: { kind: "telegram", account: "owner", apiIdFile: "telegram-api-id.secret", apiHashFile: "telegram-api-hash.secret" } }),
  );
  Object.assign(tenant.credentials, { CONN_ALPHA: "alpha.token", CONN_BETA: "beta.token", CONN_PLAIN: "plain.token", CONN_SHARED: { path: "shared/other.token" }, OPENWA_API_KEY: "openwa-api-key.secret", TELEGRAM_MCP_TOKEN: "telegram-mcp-token.secret" });
  tenant.secrets = {
    "pitchbox-env": { file: "secrets/pitchbox-env.secret", type: "env", path: "~/projects/pitchbox/.env", owner: OWNER, grants: [{ surface: "machine:desktop-2" }] },
    "stripe-key": { file: "secrets/stripe-key.secret", owner: OWNER, grants: [{ surface: "machine:desktop-2" }] },
    "prod-ssh": { file: "secrets/prod-ssh.secret", type: "ssh-key", owner: OWNER, grants: [{ surface: "machine:desktop-2" }] },
    "alpha-alias": { credential: "CONN_ALPHA", owner: OWNER, grants: [{ surface: "machine:desktop-2" }] },
    "team-dsn": { file: "secrets/team-dsn.secret", class: "shared", roles: ["member"], type: "dsn", grants: [{ surface: "machine:ci-1" }] },
    "member-own": { file: "secrets/member-own.secret", owner: MEMBER, grants: [{ surface: "machine:laptop" }] },
  };
  for (const [rel, text] of Object.entries(tenantFiles(tenant))) {
    mkdirSync(join(tenantDir, rel, ".."), { recursive: true });
    writeFileSync(join(tenantDir, rel), text);
  }
  const loaded = loadTenant(tenantDir);

  sealedOld("credential/CONN_ALPHA", fake("alpha"), credentialAad(ID, "CONN_ALPHA"), join(creds, "alpha.token"));
  sealedOld("credential/CONN_BETA", fake("beta"), credentialAad(ID, "CONN_BETA"), join(creds, "beta.token"));
  writeFileSync(join(creds, "plain.token"), `${fake("plain")}\n`, { mode: 0o600 });
  sealedOld("credential/CONN_SHARED", fake("shared"), credentialAad(ID, "CONN_SHARED"), join(clients, "shared", "other.token"));
  for (const name of ["pitchbox-env", "stripe-key", "prod-ssh", "team-dsn", "member-own", "retired-key"]) {
    sealedOld(`${name === "retired-key" ? "orphan" : "machine-key"}/${name}`, name === "pitchbox-env" ? `A=${fake("a")}\nB=${fake("b")}` : fake(name), credentialAad(ID, `secrets/${name}`), join(creds, "secrets", `${name}.secret`));
  }
  sealedOld("hosted/gws-work/client", JSON.stringify({ installed: { client_id: fake("id"), client_secret: fake("secret") } }), credentialAad(ID, "google-oauth-work.pat"), join(creds, "google-oauth-work.pat"));
  mkdirSync(join(state, "data/gws-accounts/gws-work/credentials"), { recursive: true });
  writeFileSync(join(state, "data/gws-accounts/gws-work/credentials/work@example.test.json"), JSON.stringify({ token: fake("signin") }), { mode: 0o600 });
  for (const file of ["openwa-api-key.secret", "telegram-mcp-token.secret", "openwa-admin.key", "telegram-api-id.secret", "telegram-api-hash.secret"]) writeFileSync(join(creds, file), `${fake(file)}\n`, { mode: 0o600 });

  return { root, home, state, config, clients, creds, tenantDir, env, tenant: loaded, values, settingsDir: join(state, "settings") };
}

/** `relative path -> sha256` of every file under `dir`. */
function digest(dir) {
  const out = new Map();
  const walk = (d) => {
    for (const entry of readdirSync(d, { withFileTypes: true })) {
      const path = join(d, entry.name);
      if (entry.isDirectory()) walk(path);
      else out.set(relative(dir, path), createHash("sha256").update(readFileSync(path)).digest("hex"));
    }
  };
  walk(dir);
  return out;
}

/** Every secret the install sealed, opened the way the services open it, compared with what was put in. */
function assertAllReadable(fx, records) {
  const roots = secretRoots({ tenant: fx.tenant, env: fx.env, settingsDir: fx.settingsDir });
  let checked = 0;
  for (const record of records) {
    const wanted = fx.values.get(record.id);
    if (!wanted || record.store.kind === "alias") continue;
    const { store } = record;
    const file = join(roots[store.root], store.path);
    const text = store.kind === "sealed-field" ? JSON.parse(readFileSync(file, "utf8"))[store.field] : readFileSync(file, "utf8").trim();
    assert.equal(openSealed(text, { aad: store.aad, tenant: fx.tenant, env: fx.env }), wanted.value, record.id);
    checked += 1;
  }
  assert.equal(checked, fx.values.size, "every value of the installation was checked");
}

/** The key each holder seals with now, by the address they are known by. */
const keysOf = (env) => Object.fromEntries(Object.entries(readHolders(ID, { env }).holders).map(([id, holder]) => [id === INSTALLATION ? "installation" : holder.names.addresses[0], holder.current]));

/** The installation, the owner and the member each have a key of their own, and what is a person's is under theirs. */
function assertOwnersKeys(env, records, roots) {
  const keys = keysOf(env);
  assert.deepEqual(Object.keys(keys).sort(), ["installation", MEMBER, OWNER].sort());
  const under = (id) => inspect(records.find((record) => record.id === id), roots).kid;
  assert.deepEqual(
    ["credential/CONN_BETA", "orphan/retired-key", "hosted/gws-work/client", "machine-key/stripe-key", "machine-key/member-own", "machine-key/pitchbox-env"].map(under),
    [keys.installation, keys.installation, keys.installation, keys[OWNER], keys[MEMBER], keys[OWNER]],
  );
}

const IDS = [
  "credential/CONN_ALPHA", "credential/CONN_BETA", "credential/CONN_PLAIN", "credential/CONN_SHARED", "credential/OPENWA_API_KEY", "credential/TELEGRAM_MCP_TOKEN",
  "hosted/gws-work/client", "hosted/gws-work/sign-in", "hosted/openwa", "hosted/telegram", "hosted/openwa/admin-key", "hosted/telegram/api-id", "hosted/telegram/api-hash",
  "machine-key/alpha-alias", "machine-key/member-own", "machine-key/pitchbox-env", "machine-key/prod-ssh", "machine-key/stripe-key", "machine-key/team-dsn", "orphan/retired-key",
];

test("the census finds every secret of the installation, typed, classed and placed, the hosted accounts included", () => {
  const fx = realInstall();
  const roots = secretRoots({ tenant: fx.tenant, env: fx.env, settingsDir: fx.settingsDir });
  const records = canonical(ID, censusOf({ tenant: fx.tenant, roots })).entries;
  const byId = Object.fromEntries(records.map((r) => [r.id, r]));
  const found = records.map((r) => r.id).filter((id) => !/^credential\/(?!CONN_|OPENWA|TELEGRAM)/.test(id));
  for (const wanted of IDS) assert.ok(found.includes(wanted), `${wanted} is in the index`);
  assert.equal(records.some((r) => r.id.startsWith("github/")), false, "the GitHub App is gone: its records are not listed");
  assert.deepEqual([byId["machine-key/prod-ssh"].type, byId["machine-key/prod-ssh"].class, byId["machine-key/prod-ssh"].owner], ["ssh-key", "personal", OWNER]);
  assert.deepEqual([byId["machine-key/team-dsn"].type, byId["machine-key/team-dsn"].class, byId["machine-key/team-dsn"].roles], ["dsn", "shared", ["member"]]);
  assert.deepEqual(byId["machine-key/alpha-alias"].store, { kind: "alias", of: "credential/CONN_ALPHA" }, "an alias is a record with no value of its own");
  assert.deepEqual([byId["hosted/gws-work/client"].type, byId["hosted/gws-work/sign-in"].store.kind, byId["hosted/openwa"].store.kind], ["hosted-account", "container", "container"]);
  assert.equal(byId["hosted/openwa"].owner, OWNER);
  assert.equal(byId["orphan/retired-key"].origin, "orphan", "a sealed file no key names is found, so a rekey moves it too");
  assert.equal(new Set(records.map((r) => r.id)).size, records.length);
});

test("the index written at the service's start changes no value, is idempotent, and leaves every old envelope readable", () => {
  const fx = realInstall();
  const before = digest(fx.root);
  const first = reconcileIndex({ tenant: fx.tenant, env: fx.env, settingsDir: fx.settingsDir });
  assert.equal(first.wrote, true);
  assert.ok(first.total >= 19);
  const afterFirst = digest(fx.root);
  const changed = [...afterFirst].filter(([path, hash]) => before.get(path) !== hash).map(([path]) => path);
  assert.deepEqual(changed.filter((path) => !path.startsWith("admin/.config/vera/vault-keys/")), [relative(fx.root, indexFileFor(fx.settingsDir))], "no value or envelope moved: the index is the one file written, beside the tenant key it is sealed with");
  assert.ok(![...before].some(([path, hash]) => afterFirst.get(path) !== hash), "no file of the installation was changed");
  const second = reconcileIndex({ tenant: fx.tenant, env: fx.env, settingsDir: fx.settingsDir });
  assert.equal(second.wrote, false, "an index that says what the installation holds is left as it is");
  assert.deepEqual(digest(fx.root), afterFirst);

  const records = canonical(ID, censusOf({ tenant: fx.tenant, roots: secretRoots({ tenant: fx.tenant, env: fx.env, settingsDir: fx.settingsDir }) })).entries;
  assertAllReadable(fx, records);
  // A service reads a credential by name (`readCredential`), and that still works on every one.
  assert.equal(readCredential(join(fx.creds, "alpha.token"), { aad: credentialAad(ID, "CONN_ALPHA"), tenant: fx.tenant, env: fx.env }), fx.values.get("credential/CONN_ALPHA").value);

  // The index holds no value and no envelope: nothing is stored twice.
  const index = openSecretIndex({ file: indexFileFor(fx.settingsDir), tenantId: ID, env: fx.env });
  const plain = JSON.stringify(index.read());
  const raw = readFileSync(indexFileFor(fx.settingsDir), "utf8");
  for (const { value } of fx.values.values()) {
    assert.ok(!plain.includes(value) && !raw.includes(value), "no value in the index");
    for (const part of value.split(/[=\n]/)) if (part.startsWith("fx-")) assert.ok(!plain.includes(part), "no part of a value in the index");
  }
  assert.ok(!plain.includes("vera-vault:"), "no envelope in the index");
  assert.deepEqual(index.sealing(), { kid: keysOf(fx.env).installation });
  assert.equal(statSync(indexFileFor(fx.settingsDir)).mode & 0o777, 0o600);
});

test("the start of the service writes an index larger than a credential may be, on an installation that has none, and everything that reads it still does", async () => {
  const fx = realInstall();
  for (let i = 0; i < 200; i += 1) {
    const name = `retired-${String(i).padStart(3, "0")}`;
    const value = fake(name);
    const aad = credentialAad(ID, `secrets/${name}`);
    writeFileSync(join(fx.creds, "secrets", `${name}.secret`), `${seal(value, { key: loadVaultKey({ env: fx.env }), aad })}\n`, { mode: 0o600 });
    fx.values.set(`orphan/${name}`, { value, aad });
  }
  assert.equal(existsSync(indexFileFor(fx.settingsDir)), false, "the installation has no index yet");
  const first = reconcileIndex({ tenant: fx.tenant, env: fx.env, settingsDir: fx.settingsDir });
  assert.equal(first.wrote, true);
  assert.ok(first.total > 200);
  const index = openSecretIndex({ file: indexFileFor(fx.settingsDir), tenantId: ID, env: fx.env });
  const read = index.read();
  assert.ok(Buffer.byteLength(JSON.stringify(read)) > MAX_CREDENTIAL_BYTES, "the index is larger than a credential may be");
  assert.equal(read.entries.length, first.total, "every record is in the file");
  assert.equal(reconcileIndex({ tenant: fx.tenant, env: fx.env, settingsDir: fx.settingsDir }).wrote, false, "the next start leaves it alone");
  const roots = secretRoots({ tenant: fx.tenant, env: fx.env, settingsDir: fx.settingsDir });
  const records = canonical(ID, censusOf({ tenant: fx.tenant, roots })).entries;
  assertAllReadable(fx, records);
  const report = await rekey({ tenant: fx.tenant, records, roots, env: fx.env, index });
  assert.deepEqual([report.failed, report.leftover], [[], []]);
  assert.equal(report.rekeyed, fx.values.size);
  assert.deepEqual(index.sealing(), { kid: keysOf(fx.env).installation });
  assert.equal(index.read().entries.length, first.total);
});

test("a rekey on a copy of the installation leaves every secret readable, moves every sealed value to its owner's key, and leaves the original alone", async () => {
  const fx = realInstall();
  reconcileIndex({ tenant: fx.tenant, env: fx.env, settingsDir: fx.settingsDir });
  const original = digest(fx.root);

  const copyRoot = mkdtempSync(join(tmpdir(), "census-copy-"));
  cpSync(fx.root, copyRoot, { recursive: true });
  const swap = (text) => text.split(fx.root).join(copyRoot);
  const env = Object.fromEntries(Object.entries(fx.env).map(([k, v]) => [k, swap(v)]));
  const copy = { ...fx, root: copyRoot, env, creds: swap(fx.creds), state: swap(fx.state), settingsDir: swap(fx.settingsDir), clients: swap(fx.clients) };
  const roots = secretRoots({ tenant: fx.tenant, env, settingsDir: copy.settingsDir });
  const records = canonical(ID, censusOf({ tenant: fx.tenant, roots })).entries;
  const index = openSecretIndex({ file: indexFileFor(copy.settingsDir), tenantId: ID, env });
  const oldKid = keysOf(env).installation;
  const unsealed = [...records].filter((r) => r.store.kind.startsWith("sealed")).length;

  const report = await rekey({ tenant: fx.tenant, records, roots, env, index });
  const newKid = keysOf(env).installation;
  assert.notEqual(newKid, oldKid);
  assert.deepEqual([report.failed, report.leftover], [[], []]);
  assert.equal(report.rekeyed + report.current, vaultStatus({ tenantId: ID, records, roots, env }).counts.vault);
  assert.equal(report.rekeyed, fx.values.size, "every sealed value of the installation was moved");
  assertAllReadable(copy, records);
  const status = vaultStatus({ tenantId: ID, records, roots, env, index });
  assertOwnersKeys(env, records, roots);
  assert.equal(status.counts.plain, 1 + 5, "the bare values stay bare: a service that reads its own file expects one");
  assert.equal(status.counts.container, 3);
  assert.equal(status.counts.alias, 1);
  assert.deepEqual(index.sealing(), { kid: newKid });
  assert.equal(unsealed >= status.counts.vault, true);
  assert.deepEqual(digest(fx.root), original, "the installation the copy was made from is as it was: the old key still opens all of it");
  assertAllReadable(fx, records);
});

test("nothing is stored twice: after a rekey every envelope is in one file once, and no plain value is anywhere but where it was put", async () => {
  const fx = realInstall();
  reconcileIndex({ tenant: fx.tenant, env: fx.env, settingsDir: fx.settingsDir });
  const roots = secretRoots({ tenant: fx.tenant, env: fx.env, settingsDir: fx.settingsDir });
  const records = canonical(ID, censusOf({ tenant: fx.tenant, roots })).entries;
  await rekey({ tenant: fx.tenant, records, roots, env: fx.env, index: openSecretIndex({ file: indexFileFor(fx.settingsDir), tenantId: ID, env: fx.env }) });
  const texts = new Map();
  const walk = (dir) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const path = join(dir, entry.name);
      if (entry.isDirectory()) walk(path);
      else texts.set(path, readFileSync(path, "utf8"));
    }
  };
  walk(fx.home);
  const envelopes = [...texts.values()].flatMap((text) => text.match(/vera-vault:v\d:[A-Za-z0-9_:-]+/g) ?? []);
  assert.equal(new Set(envelopes).size, envelopes.length, "no envelope is in two places");
  for (const [id, { value }] of fx.values) {
    const holders = [...texts].filter(([, text]) => text.includes(value.split("\n")[0]));
    assert.equal(holders.length, 0, `${id}: the value is in no file in the clear`);
  }
  const bare = readFileSync(join(fx.creds, "plain.token"), "utf8").trim();
  assert.equal([...texts.values()].filter((text) => text.includes(bare)).length, 1, "a bare value stays in the one file it was put in");
});

test("the start of the service moves every value sealed before there were holders to its owner's key, in envelopes a release from before still opens, and then moves nothing", () => {
  const fx = realInstall();
  const roots = secretRoots({ tenant: fx.tenant, env: fx.env, settingsDir: fx.settingsDir });
  const records = canonical(ID, censusOf({ tenant: fx.tenant, roots })).entries;
  reconcileIndex({ tenant: fx.tenant, env: fx.env, settingsDir: fx.settingsDir });

  const moved = adoptHolderKeys({ tenant: fx.tenant, env: fx.env, settingsDir: fx.settingsDir });
  assert.deepEqual(moved, { moved: fx.values.size, failed: [] });
  assertOwnersKeys(fx.env, records, roots);
  assertAllReadable(fx, records);
  // What a release from before there were holders does with an envelope: the key it names, from the installation's file or its ring.
  const ring = loadKeyRing({ env: fx.env });
  for (const record of records) {
    const found = readStore(record, roots);
    if (found?.text && envelopeInfo(found.text)) assert.equal(open(found.text, { key: ring.get(envelopeInfo(found.text).kid), aad: record.store.aad }), fx.values.get(record.id).value, record.id);
  }
  const after = digest(fx.root);
  assert.deepEqual(adoptHolderKeys({ tenant: fx.tenant, env: fx.env, settingsDir: fx.settingsDir }), { moved: 0, failed: [] });
  assert.deepEqual(digest(fx.root), after, "a second start writes nothing");
});

/** The engine of `restore.test.mjs`: the real tar and git children, the container engine scripted. */
function engine() {
  const real = createDocker();
  return {
    ...real,
    async run(args, opts = {}) {
      if (opts.cmd) return real.run(args, opts);
      if (args.some((a) => /mongosh/.test(a))) return { code: 0, stdout: `${JSON.stringify({ conversations: 0, messages: 0, files: 0, users: 1 })}\n`, stderr: "" };
      return { code: 0, stdout: "", stderr: "" };
    },
    async must() { return { code: 0, stdout: "", stderr: "" }; },
    async isRunning() { return false; },
    async listVolumes() { return []; },
    async volumeLabels() { return null; },
    async runningWithLabels() { return []; },
    async pathsPresent() { return []; },
    async containersUsing() { return []; },
    async removeContainers() {},
    async sink(args, what, readable, opts) {
      if (args[0] !== "exec") return real.sink(args, what, readable, opts);
      for await (const chunk of readable) void chunk; // the database dump goes nowhere here
    },
    async start() {},
    async stop() {},
    source(args, what, opts) {
      if (args[0] === "exec") return (async function* dump() { yield Buffer.from("mongo dump bytes"); })();
      return real.source(args, what, opts);
    },
  };
}

test("a backup and a restore keep every entry: the index, the keys of the ring and every value, after a rekey as well as before", async () => {
  for (const rekeyed of [false, true]) {
    const source = realInstall();
    reconcileIndex({ tenant: source.tenant, env: source.env, settingsDir: source.settingsDir });
    const sourceRoots = secretRoots({ tenant: source.tenant, env: source.env, settingsDir: source.settingsDir });
    const sourceRecords = canonical(ID, censusOf({ tenant: source.tenant, roots: sourceRoots })).entries;
    if (rekeyed) await rekey({ tenant: source.tenant, records: sourceRecords, roots: sourceRoots, env: source.env, index: openSecretIndex({ file: indexFileFor(source.settingsDir), tenantId: ID, env: source.env }) });
    const kidAtBackup = keyId(loadVaultKey({ env: source.env }));
    const holdersAtBackup = keysOf(source.env);
    const ringAtBackup = [...loadKeyRing({ env: source.env }).keys()].sort();

    const docker = engine();
    const steps = await installPlan(installContext({ stateDir: source.state }), { docker });
    const config = steps.find((s) => s.meta.key === "config");
    assert.ok(config.meta.paths.includes("vault-keys"), "the wrapped keys, their wrapping key and the ring are in the copy");
    const file = join(source.root, "backup.asbk");
    await writeBackup({ about: { tenantId: ID, source: { kind: "install" } }, steps, sink: createWriteStream(file), secret: PASS });

    // A fresh installation of the same tenant: the installer's own state, and a key of its own that the restore replaces.
    const target = realInstall();
    for (const dir of [target.creds, join(target.state, "settings"), join(target.state, "data")]) for (const name of readdirSync(dir)) rmSync(join(dir, name), { recursive: true, force: true });
    rmSync(join(target.config, "vault.key"), { force: true });
    loadVaultKey({ env: target.env, create: true });
    const result = await restoreBackup({ open: () => createReadStream(file), secret: PASS, stateDir: target.state, docker, deps: { render: async () => {}, up: async () => ({ exitCode: 0 }), buildHead: async () => {} }, force: true, skipUp: true, sleep: async () => {} });
    assert.ok(result.applied.includes("tree:config") && result.applied.includes("tree:state") && result.applied.includes("tree:credentials"));

    // The restored installation holds every entry: the key, the ring, the index, and each value opens to what it was.
    assert.equal(keyId(loadVaultKey({ env: target.env })), kidAtBackup);
    assert.deepEqual(keysOf(target.env), holdersAtBackup);
    assert.deepEqual([...loadKeyRing({ env: target.env }).keys()].sort(), ringAtBackup);
    const restoredRoots = secretRoots({ tenant: target.tenant, env: target.env, settingsDir: target.settingsDir });
    const restoredRecords = canonical(ID, censusOf({ tenant: target.tenant, roots: restoredRoots })).entries;
    assert.deepEqual(restoredRecords.map((r) => r.id), sourceRecords.map((r) => r.id), "the census of the restored installation lists the same secrets");
    const restoredIndex = openSecretIndex({ file: indexFileFor(target.settingsDir), tenantId: ID, env: target.env });
    assert.deepEqual(restoredIndex.read().entries, sourceRecords, "the restored index lists every entry the source's did");
    assert.deepEqual(vaultStatus({ tenantId: ID, records: restoredRecords, roots: restoredRoots, env: target.env }).counts, vaultStatus({ tenantId: ID, records: sourceRecords, roots: sourceRoots, env: source.env }).counts);
    assertAllReadable({ ...target, values: new Map([...source.values].map(([id, v]) => [id, v])) }, restoredRecords);
    for (const dir of [join(target.config, "vault-keys")]) assert.equal(existsSync(dir) ? statSync(dir).mode & 0o777 : 0o700, 0o700);
  }
});
