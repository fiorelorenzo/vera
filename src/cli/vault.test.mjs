// `veractl vault status|rekey|drop-old-keys`.
import "./scratch-home.fixture.mjs";
import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { credentialAad, envelopeInfo, keyId, loadKeyRing, loadVaultKey, openSealed, seal, vaultRingDir } from "../secrets/vault.mjs";
import { holdBackupLock, rekeyRunning } from "../install/update/state.mjs";
import { INSTALLATION, readHolders } from "../secrets/holder-keys.mjs";
import { memoryMongo } from "../services/settings/mongo.fixture.mjs";
import { makeTenantDir } from "../services/settings/test-support.mjs";
import { runVaultCommand } from "./lib/vault.mjs";
import { CliError } from "./lib/errors.mjs";

function setup(t) {
  const fx = makeTenantDir();
  t.after(() => fx.cleanup());
  const env = { ...process.env, VERA_TENANT_DIR: fx.dir, VERA_CLIENTS_DIR: fx.clients, VERA_VAULT_KEY_FILE: join(fx.scratch, "config", "vault.key"), VERA_STATE_DIR: join(fx.scratch, "state") };
  const saved = { ...process.env };
  Object.assign(process.env, env);
  t.after(() => {
    for (const key of Object.keys(env)) if (saved[key] === undefined) delete process.env[key]; else process.env[key] = saved[key];
  });
  const key = loadVaultKey({ env, create: true });
  const value = `fx-${Math.random().toString(36).slice(2)}`;
  const aad = credentialAad("homebase", "LINEAR_HOMEBASE_API_KEY");
  mkdirSync(join(fx.clients, "homebase"), { recursive: true });
  writeFileSync(join(fx.clients, "homebase", "linear-homebase.pat"), `${seal(value, { key, aad })}\n`, { mode: 0o600 });
  writeFileSync(join(fx.clients, "homebase", "hindsight.token"), "a-bare-value\n", { mode: 0o600 });
  const lines = [];
  const io = { out: (line) => lines.push(line), env };
  const run = async (...argv) => ({ code: await runVaultCommand(argv, io), lines: lines.splice(0) });
  return { fx, env, io, run, value, aad, file: join(fx.clients, "homebase", "linear-homebase.pat") };
}

const installationOf = (env) => readHolders("homebase", { env }).holders[INSTALLATION];

test("status lists what the installation holds without changing it, then rekey moves the sealed value to a key of its owner, here the installation, and keeps the earlier one until it is dropped", async (t) => {
  const { fx, env, run, value, aad, file } = setup(t);
  const before = readFileSync(file, "utf8");
  const status = await run("status", "--tenant", "homebase");
  assert.equal(status.code, 0);
  assert.ok(status.lines.some((l) => /credential\/LINEAR_HOMEBASE_API_KEY\s+token\s+shared\s+key [0-9a-f]{16}/.test(l)), status.lines.join("\n"));
  assert.ok(status.lines.some((l) => /credential\/HINDSIGHT_API_KEY\s.*plain/.test(l)));
  assert.ok(status.lines.some((l) => /index not written yet/.test(l)));
  assert.equal(readFileSync(file, "utf8"), before, "status changes nothing");
  assert.equal(existsSync(join(fx.scratch, "state", "settings", "secret-index.sealed")), false);

  const installationKid = keyId(loadVaultKey({ env }));
  const rekeyed = await run("rekey", "--tenant", "homebase");
  assert.equal(rekeyed.code, 0, rekeyed.lines.join("\n"));
  const first = installationOf(env).current;
  assert.match(rekeyed.lines.join("\n"), new RegExp(`new keys made\n  the installation: ${installationKid} -> ${first}`));
  assert.match(rekeyed.lines.join("\n"), /1 moved/);
  assert.equal(envelopeInfo(readFileSync(file, "utf8")).kid, first);
  assert.equal(openSealed(readFileSync(file, "utf8").trim(), { aad, tenant: fx.tenant(), env }), value);

  const again = await run("status", "--tenant", "homebase", "--json");
  const parsed = JSON.parse(again.lines.join("\n"));
  assert.equal(parsed.active, first);
  assert.deepEqual(parsed.retired, [installationKid]);
  assert.equal(parsed.counts.vault, 1);
  assert.equal(parsed.index.kid, first);

  const second = await run("rekey", "--tenant", "homebase", "--drop-old");
  assert.equal(second.code, 0, second.lines.join("\n"));
  const current = installationOf(env).current;
  assert.match(second.lines.join("\n"), new RegExp(`earlier key ${first} removed`));
  assert.deepEqual(Object.keys(installationOf(env).keys), [current]);
  assert.deepEqual([...loadKeyRing({ env }).keys()].sort(), [current, installationKid].sort(), "the installation's key stays, and the copy of the key that seals");
  assert.equal(openSealed(readFileSync(file, "utf8").trim(), { aad, tenant: fx.tenant(), env }), value);

  const wrappedBefore = installationOf(env).keys[current].wrappedBy;
  const rewrapped = await run("rekey", "--tenant", "homebase", "--wrapping");
  assert.equal(rewrapped.code, 0, rewrapped.lines.join("\n"));
  assert.match(rewrapped.lines.join("\n"), /new wrapping key: 1 key wrapped again/);
  assert.notEqual(installationOf(env).keys[current].wrappedBy, wrappedBefore);
  assert.equal(openSealed(readFileSync(file, "utf8").trim(), { aad, tenant: fx.tenant(), env }), value);
  const dropped = await run("drop-old-keys", "--tenant", "homebase");
  assert.equal(dropped.code, 0);
  assert.match(dropped.lines.join("\n"), new RegExp(`earlier wrapping keys removed: ${wrappedBefore}`));
  assert.equal(openSealed(readFileSync(file, "utf8").trim(), { aad, tenant: fx.tenant(), env }), value);
});

test("a vault that holds nothing sealed has no key to change, and a mistyped command is refused before anything is read", async (t) => {
  const { env, run, file } = setup(t);
  writeFileSync(file, "now-a-bare-value\n");
  const none = await run("rekey", "--tenant", "homebase");
  assert.equal(none.code, 0);
  assert.match(none.lines.join("\n"), /nothing in this installation is sealed/);
  assert.equal(existsSync(vaultRingDir(env)), false);
  await assert.rejects(runVaultCommand(["rekey"], { out: () => {}, env }), (err) => err instanceof CliError && /--tenant <id> is required/.test(err.message));
  await assert.rejects(runVaultCommand(["forget", "--tenant", "homebase"], { out: () => {}, env }), /unknown subcommand/);
  await assert.rejects(runVaultCommand(["rekey", "--tenant", "homebase", "--same-key"], { out: () => {}, env }), /unexpected argument/);
  await assert.rejects(runVaultCommand(["status", "--tenant", "homebase", "--drop-old"], { out: () => {}, env }), /unexpected argument/);
});

test("a rekey is refused while a backup runs, and changes nothing", async (t) => {
  const { env, run, file } = setup(t);
  const release = holdBackupLock(env.VERA_STATE_DIR);
  t.after(release);
  const before = readFileSync(file, "utf8");
  for (const argv of [["rekey"], ["rekey", "--wrapping"], ["drop-old-keys"]]) await assert.rejects(run(...argv, "--tenant", "homebase"), (err) => err instanceof CliError && /a backup is running/.test(err.message));
  assert.equal(rekeyRunning(env.VERA_STATE_DIR), false, "a refused command lets go of its own lock");
  assert.equal(readFileSync(file, "utf8"), before);
  assert.equal(readHolders("homebase", { env }), null);
  release();
  assert.equal((await run("rekey", "--tenant", "homebase")).code, 0);
});

test("a sign-in kept in the database moves before an earlier key is dropped, although the tenant file no longer configures GitHub", async (t) => {
  const { env, io, run } = setup(t);
  env.VERA_MONGO_URI = "mongodb://database.example.test";
  const signIn = "homebase/github-user/u1";
  const mongo = memoryMongo({ veragithubaccounts: [{ _id: "u1", sealed: seal('{"access":"a"}', { key: loadVaultKey({ env }), aad: signIn }) }] });
  io.database = () => mongo;
  assert.equal((await run("rekey", "--tenant", "homebase", "--drop-old")).code, 0);
  const { sealed } = mongo.data.veragithubaccounts[0];
  assert.equal(envelopeInfo(sealed).kid, Object.values(readHolders("homebase", { env }).holders).find((holder) => holder.names?.userIds.includes("u1")).current, "their own key, not the installation's");
  assert.equal(openSealed(sealed, { aad: signIn, env }), '{"access":"a"}');

  io.database = () => ({ db: async () => { throw new Error("connect ECONNREFUSED"); } });
  const refused = await run("rekey", "--tenant", "homebase", "--drop-old");
  assert.equal(refused.code, 1);
  assert.match(refused.lines.join("\n"), /FAILED the GitHub sign-ins in the database: connect ECONNREFUSED/);
  assert.equal(Object.keys(installationOf(env).keys).length, 2, "the earlier key is kept");
});
