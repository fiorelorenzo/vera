import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { mkdirSync } from "node:fs";
import { deriveToken } from "../harness-container/token.mjs";
import { PASSPHRASE_ENV, UsageError, completeRestoredCredentials, parseBackupArgs, resolveSecret } from "./backup-cli.mjs";

const scratch = () => mkdtempSync(join(tmpdir(), "backup-cli-"));
const how = (extra = {}) => ({ mode: "write", env: {}, log: () => {}, ...extra });

test("a secret is never an argument: no flag takes a passphrase, and the ones that name a file take only a file", () => {
  assert.throws(() => parseBackupArgs("backup", ["--passphrase", "hunter2hunter2"]), (err) => err instanceof UsageError && /unknown option/.test(err.message));
  assert.throws(() => parseBackupArgs("backup", ["--passphrase-file"]), /needs a value/);
  assert.throws(() => parseBackupArgs("backup", ["--key-file", "a", "--new-key-file", "b"]), /one of/);
  assert.throws(() => parseBackupArgs("backup", ["--from-devbox"]), /--tenant <id> is required/);
  assert.throws(() => parseBackupArgs("restore", []), /name the archive/);
  assert.throws(() => parseBackupArgs("restore", ["a.asbk", "--out", "x"]), /does not take --out/);
  const { opts, archive } = parseBackupArgs("restore", ["a.asbk", "--force", "--key-file", "k"]);
  assert.equal(archive, "a.asbk");
  assert.equal(opts.force, true);
  assert.equal(opts.keyFile, "k");
});

test("a new key is 64 hex characters in a private file, is never written over, and is never written next to the backup", async () => {
  const out = scratch();
  const elsewhere = scratch();
  await assert.rejects(resolveSecret({ newKeyFile: join(out, "backup.key") }, how({ outDir: out })), /next to the backup/);
  assert.ok(!existsSync(join(out, "backup.key")));
  const file = join(elsewhere, "keys", "backup.key");
  const secret = await resolveSecret({ newKeyFile: file }, how({ outDir: out }));
  assert.equal(secret.key.length, 32);
  assert.equal(readFileSync(file, "utf8").trim(), secret.key.toString("hex"));
  assert.equal(statSync(file).mode & 0o777, 0o600);
  await assert.rejects(resolveSecret({ newKeyFile: file }, how({ outDir: out })), /never replaces a key/);
  assert.deepEqual((await resolveSecret({ keyFile: file }, how({ mode: "read", kind: "key" }))).key, secret.key);
  await assert.rejects(resolveSecret({ keyFile: file }, how({ outDir: elsewhere + "/keys" })), /next to the backup/);
});

test("a passphrase comes from a file or the environment, is at least 8 characters on a new backup, and a prompt is asked twice", async () => {
  const dir = scratch();
  const file = join(dir, "pass");
  writeFileSync(file, "a long passphrase\n");
  assert.equal((await resolveSecret({ passphraseFile: file }, how())).passphrase, "a long passphrase");
  assert.equal((await resolveSecret({}, how({ env: { [PASSPHRASE_ENV]: "from the environment" } }))).passphrase, "from the environment");
  await assert.rejects(resolveSecret({}, how({ env: { [PASSPHRASE_ENV]: "short" } })), /at least 8/);
  await assert.rejects(resolveSecret({}, how()), /no secret/);
  const answers = ["first typed", "second typed"];
  await assert.rejects(resolveSecret({}, how({ ask: async () => answers.shift() })), /two passphrases differ/);
  assert.equal((await resolveSecret({}, how({ mode: "read", ask: async () => "typed once" }))).passphrase, "typed once", "opening a backup asks once");
});

test("a backup that is opened with a key file says so when none is given", async () => {
  await assert.rejects(resolveSecret({}, how({ mode: "read", kind: "key", env: { [PASSPHRASE_ENV]: "irrelevant value" } })), /opened with a key file/);
  const dir = scratch();
  const bad = join(dir, "k");
  writeFileSync(bad, "not a key");
  await assert.rejects(resolveSecret({ keyFile: bad }, how({ mode: "read", kind: "key" })), /64 hex/);
});

test("a restored tenant's missing credentials are made before the render, the ones the copy has are kept, and each browser voice's bearer is derived from the master it came with (LOR-768)", () => {
  const dir = scratch();
  const tenantDir = join(dir, "config/tenants/vera");
  const clientsDir = join(dir, "config/credentials");
  const creds = join(clientsDir, "vera");
  for (const d of [tenantDir, creds]) mkdirSync(d, { recursive: true });
  writeFileSync(join(tenantDir, "tenant.yaml"), [
    "id: vera", "containerBrowser:", "  secretFile: browser-master", "  voices:", "    chat: { port: 9391 }", "    work: { port: 9392 }",
    "servers:",
    ...[["chat", 9391, "BROWSER_TOKEN_CHAT"], ["work", 9392, "BROWSER_TOKEN_WORK"]].flatMap(([voice, port, ref]) => [`  - name: browser-${voice}`, "    transport:", "      kind: stdio", "      command: node", `      args: [shim.mjs, --browserUrl, "http://127.0.0.1:${port}"]`, `      env: { BROWSER_TOKEN: ${ref} }`]),
    "credentials:", "  JWT_SECRET: jwt-secret.secret", "  MONGO_PASSWORD: mongo-password.secret", "  BROWSER_TOKEN_CHAT: browser-chat.token", "  BROWSER_TOKEN_WORK: browser-work.token", "  VENDOR_TOKEN: vendor.token", "",
  ].join("\n"));
  writeFileSync(join(creds, "jwt-secret.secret"), "from-the-copy\n");
  writeFileSync(join(creds, "browser-master"), "a-master-the-copy-carried-over\n");
  // The scaffold the install made before the restore derived this bearer from a master the copy then replaced.
  writeFileSync(join(creds, "browser-chat.token"), `${deriveToken("the-masters-the-scaffold-made", { tenantId: "vera", profile: "chat" })}\n`);
  const said = [];
  const result = completeRestoredCredentials({ tenantDir, clientsDir, configHome: join(dir, "config") }, { log: (l) => said.push(l) });
  assert.deepEqual(result.kept, ["JWT_SECRET"]);
  assert.deepEqual(result.created.sort(), ["BROWSER_TOKEN_CHAT", "BROWSER_TOKEN_WORK", "MONGO_PASSWORD", "VENDOR_TOKEN"], "the chat bearer of the scaffold is made again from the copy's master");
  assert.deepEqual(result.unset, ["VENDOR_TOKEN"], "a vendor's token is a marker, reported, never made up");
  assert.equal(readFileSync(join(creds, "jwt-secret.secret"), "utf8"), "from-the-copy\n");
  assert.equal(readFileSync(join(creds, "browser-chat.token"), "utf8").trim(), deriveToken("a-master-the-copy-carried-over", { tenantId: "vera", profile: "chat" }));
  assert.notEqual(readFileSync(join(creds, "browser-work.token"), "utf8"), readFileSync(join(creds, "browser-chat.token"), "utf8"), "a voice's bearer opens its own browser only");
  assert.equal(statSync(join(creds, "browser-work.token")).mode & 0o777, 0o600);
  assert.match(said[0], /4 made; to provide in Settings: VENDOR_TOKEN/);
  // A second run has nothing left to make and says nothing.
  said.length = 0;
  assert.deepEqual(completeRestoredCredentials({ tenantDir, clientsDir, configHome: join(dir, "config") }, { log: (l) => said.push(l) }).created, []);
  assert.deepEqual(said.length, 1, "the marker is still reported until a value is given");
});
