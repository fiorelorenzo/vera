// LOR-1148: `assistant vault status|rekey|drop-old-keys`.
import "./scratch-home.fixture.mjs";
import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { credentialAad, keyId, loadKeyRing, loadVaultKey, openSealed, vaultRingDir } from "@assistant/core/vault.mjs";
import { sealV1 } from "@assistant/core/vault-v1.fixture.mjs";
import { makeTenantDir } from "../settings/test-support.mjs";
import { runVaultCommand } from "./lib/vault.mjs";
import { CliError } from "./lib/errors.mjs";

function setup(t) {
  const fx = makeTenantDir();
  t.after(() => fx.cleanup());
  const env = { ...process.env, ASSISTANT_TENANT_DIR: fx.dir, ASSISTANT_CLIENTS_DIR: fx.clients, ASSISTANT_VAULT_KEY_FILE: join(fx.scratch, "config", "vault.key"), ASSISTANT_STATE_DIR: join(fx.scratch, "state") };
  const saved = { ...process.env };
  Object.assign(process.env, env);
  t.after(() => {
    for (const key of Object.keys(env)) if (saved[key] === undefined) delete process.env[key]; else process.env[key] = saved[key];
  });
  const key = loadVaultKey({ env, create: true });
  const value = `fx-${Math.random().toString(36).slice(2)}`;
  const aad = credentialAad("homebase", "LINEAR_HOMEBASE_API_KEY");
  mkdirSync(join(fx.clients, "homebase"), { recursive: true });
  writeFileSync(join(fx.clients, "homebase", "linear-homebase.pat"), `${sealV1(value, { key, aad })}\n`, { mode: 0o600 });
  writeFileSync(join(fx.clients, "homebase", "hindsight.token"), "a-bare-value\n", { mode: 0o600 });
  const lines = [];
  const run = async (...argv) => ({ code: await runVaultCommand(argv, { out: (line) => lines.push(line), env }), lines: lines.splice(0) });
  return { fx, env, run, value, aad, file: join(fx.clients, "homebase", "linear-homebase.pat") };
}

test("status lists what the installation holds without changing it, then rekey moves the sealed value to a new key and keeps the old one until it is dropped", async (t) => {
  const { fx, env, run, value, aad, file } = setup(t);
  const before = readFileSync(file, "utf8");
  const status = await run("status", "--tenant", "homebase");
  assert.equal(status.code, 0);
  assert.ok(status.lines.some((l) => /credential\/LINEAR_HOMEBASE_API_KEY\s+token\s+shared\s+v1 \(no key id\)/.test(l)), status.lines.join("\n"));
  assert.ok(status.lines.some((l) => /credential\/HINDSIGHT_API_KEY\s.*plain/.test(l)));
  assert.ok(status.lines.some((l) => /index not written yet/.test(l)));
  assert.equal(readFileSync(file, "utf8"), before, "status changes nothing");
  assert.equal(existsSync(join(fx.scratch, "state", "settings", "secret-index.sealed")), false);

  const oldKid = keyId(loadVaultKey({ env }));
  const rekeyed = await run("rekey", "--tenant", "homebase");
  assert.equal(rekeyed.code, 0, rekeyed.lines.join("\n"));
  const newKid = keyId(loadVaultKey({ env }));
  assert.notEqual(newKid, oldKid);
  assert.match(rekeyed.lines.join("\n"), new RegExp(`new key made: ${oldKid} -> ${newKid}`));
  assert.match(rekeyed.lines.join("\n"), /1 moved/);
  assert.equal(openSealed(readFileSync(file, "utf8").trim(), { aad, env }), value);
  assert.deepEqual([...loadKeyRing({ env }).keys()].sort(), [oldKid, newKid].sort());

  const again = await run("status", "--tenant", "homebase", "--json");
  const parsed = JSON.parse(again.lines.join("\n"));
  assert.equal(parsed.active, newKid);
  assert.deepEqual(parsed.retired, [oldKid]);
  assert.equal(parsed.counts.v1, 0);
  assert.equal(parsed.index.kid, newKid);

  const dropped = await run("drop-old-keys", "--tenant", "homebase");
  assert.equal(dropped.code, 0);
  assert.match(dropped.lines.join("\n"), new RegExp(oldKid));
  assert.deepEqual(readdirSync(vaultRingDir(env)).filter((n) => n.endsWith(".key")).sort(), [`${newKid}.key`]);
  assert.equal(openSealed(readFileSync(file, "utf8").trim(), { aad, env }), value, "the value still opens with the new key alone");
});

test("rekey --same-key makes v1 envelopes v2 without a new key, and --drop-old on a rotating run removes the old key when everything moved", async (t) => {
  const { env, run, value, aad, file } = setup(t);
  const kid = keyId(loadVaultKey({ env }));
  const same = await run("rekey", "--tenant", "homebase", "--same-key");
  assert.equal(same.code, 0);
  assert.match(same.lines.join("\n"), new RegExp(`kept the active key: ${kid} -> ${kid}`));
  assert.match(readFileSync(file, "utf8"), new RegExp(`^assistant-vault:v2:${kid}:`));
  const dropping = await run("rekey", "--tenant", "homebase", "--drop-old");
  assert.equal(dropping.code, 0);
  assert.match(dropping.lines.join("\n"), /removed from the ring/);
  assert.equal(loadKeyRing({ env }).size, 1);
  assert.equal(openSealed(readFileSync(file, "utf8").trim(), { aad, env }), value);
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
  await assert.rejects(runVaultCommand(["rekey", "--tenant", "homebase", "--same-key", "--drop-old"], { out: () => {}, env }), /nothing to drop/);
  await assert.rejects(runVaultCommand(["status", "--tenant", "homebase", "--drop-old"], { out: () => {}, env }), /unexpected argument/);
});
