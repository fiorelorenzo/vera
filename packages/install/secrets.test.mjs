import { test } from "node:test";
import assert from "node:assert/strict";
import { createPublicKey, createPrivateKey, sign, verify } from "node:crypto";
import { mkdtempSync, readFileSync, statSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { deriveToken } from "@assistant/harness-container/token.mjs";
import { UNSET_VALUE, ensureCredentials, generate, vapidKeyPair } from "./secrets.mjs";

const rng = (n) => Buffer.alloc(n, 0xab);
const mode = (path) => statSync(path).mode & 0o777;

test("generated secrets have the lengths LibreChat refuses to start without", () => {
  assert.equal(generate("hex32", rng).length, 64);
  assert.equal(generate("hex16", rng).length, 32);
  assert.match(generate("hex32"), /^[0-9a-f]{64}$/);
  assert.notEqual(generate("hex32"), generate("hex32"), "random");
  assert.throws(() => generate("given"), /not a recipe/);
});

test("the Web Push pair is a P-256 key whose public half is the uncompressed point and whose private half signs for it", () => {
  const pair = vapidKeyPair("mailto:ops@example.test");
  const raw = Buffer.from(pair.publicKey, "base64url");
  assert.equal(raw.length, 65);
  assert.equal(raw[0], 4);
  const priv = createPrivateKey({ key: pair.privateKeyJwk, format: "jwk" });
  const pub = createPublicKey({ key: { kty: "EC", crv: "P-256", x: raw.subarray(1, 33).toString("base64url"), y: raw.subarray(33).toString("base64url") }, format: "jwk" });
  const sig = sign("sha256", Buffer.from("jwt"), { key: priv, dsaEncoding: "ieee-p1363" });
  assert.equal(verify("sha256", Buffer.from("jwt"), { key: pub, dsaEncoding: "ieee-p1363" }, sig), true);
  assert.equal(pair.subject, "mailto:ops@example.test");
});

test("every credential file is 0600 in a 0700 directory, nothing is overwritten, and a value is never returned", () => {
  const dir = join(mkdtempSync(join(tmpdir(), "secrets-")), "tenant");
  try {
    const plan = [
      { ref: "A", file: "a.secret", recipe: "hex32" },
      { ref: "B", file: "b.secret", recipe: "given" },
      { ref: "C", file: "c.secret", recipe: "given" },
      { ref: "D", file: "d.secret", recipe: "vapid-public" },
      { ref: "E", file: "e.token", recipe: "derived-browser-token" },
    ];
    const first = ensureCredentials({ dir, plan, given: { B: "typed-by-person" }, vapid: "PUBLICKEY", browser: { id: "assistant", masterFile: "browser-master" }, rng });
    assert.deepEqual(first, { created: ["A", "B", "C", "D", "E"], kept: [], unset: ["C"] });
    assert.equal(mode(dir), 0o700);
    for (const f of ["a.secret", "b.secret", "c.secret", "d.secret", "e.token", "browser-master"]) assert.equal(mode(join(dir, f)), 0o600, f);
    assert.equal(readFileSync(join(dir, "b.secret"), "utf8"), "typed-by-person\n");
    assert.equal(readFileSync(join(dir, "c.secret"), "utf8").trim(), UNSET_VALUE);
    assert.equal(readFileSync(join(dir, "d.secret"), "utf8").trim(), "PUBLICKEY");
    // The browser bearer is the HMAC of the master the container harness derives, so the voice's mount and the container agree.
    const master = readFileSync(join(dir, "browser-master"), "utf8").trim();
    assert.equal(readFileSync(join(dir, "e.token"), "utf8").trim(), deriveToken(master, { tenantId: "assistant", profile: "chat" }));

    // A second run keeps all of it, even when asked for another value.
    const before = readFileSync(join(dir, "a.secret"), "utf8");
    const second = ensureCredentials({ dir, plan, given: { B: "another", C: "now-given" }, vapid: "OTHER", browser: { id: "assistant", masterFile: "browser-master" } });
    assert.deepEqual(second, { created: ["C"], kept: ["A", "B", "D", "E"], unset: [] }, "a marker left for later is replaced once a value is given; nothing else is touched");
    assert.equal(readFileSync(join(dir, "c.secret"), "utf8"), "now-given\n");
    const third = ensureCredentials({ dir, plan, given: { C: "again" }, vapid: "OTHER", browser: { id: "assistant", masterFile: "browser-master" } });
    assert.deepEqual(third.created, [], "a real value is never replaced");
    assert.equal(readFileSync(join(dir, "c.secret"), "utf8"), "now-given\n");
    // A marker that is still a marker is kept and still reported.
    const dir2 = join(dir, "..", "tenant2");
    ensureCredentials({ dir: dir2, plan: [{ ref: "C", file: "c.secret", recipe: "given" }] });
    assert.deepEqual(ensureCredentials({ dir: dir2, plan: [{ ref: "C", file: "c.secret", recipe: "given" }] }), { created: [], kept: ["C"], unset: ["C"] });
    assert.equal(readFileSync(join(dir, "a.secret"), "utf8"), before);
    assert.equal(readFileSync(join(dir, "b.secret"), "utf8"), "typed-by-person\n");
  } finally {
    rmSync(join(dir, ".."), { recursive: true, force: true });
  }
});

test("a recipe that needs something it was not given fails naming it", () => {
  const dir = mkdtempSync(join(tmpdir(), "secrets-"));
  try {
    assert.throws(() => ensureCredentials({ dir, plan: [{ ref: "D", file: "d", recipe: "vapid-public" }] }), /push public key/);
    assert.throws(() => ensureCredentials({ dir, plan: [{ ref: "E", file: "e", recipe: "derived-browser-token" }] }), /tenant id and the master file/);
    writeFileSync(join(dir, "browser-master"), "short\n");
    assert.throws(() => ensureCredentials({ dir, plan: [{ ref: "E", file: "e2", recipe: "derived-browser-token" }], browser: { id: "t", masterFile: "browser-master" } }), /at least 24 characters/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("LOR-768: a browser voice's bearer is derived for that voice, so its mount and its container agree", () => {
  const dir = join(mkdtempSync(join(tmpdir(), "secrets-")), "tenant");
  try {
    ensureCredentials({ dir, plan: [{ ref: "A", file: "a.token", recipe: "derived-browser-token", profile: "seaview" }, { ref: "B", file: "b.token", recipe: "derived-browser-token" }], browser: { id: "assistant", masterFile: "browser-master" } });
    const master = readFileSync(join(dir, "browser-master"), "utf8").trim();
    assert.equal(readFileSync(join(dir, "a.token"), "utf8").trim(), deriveToken(master, { tenantId: "assistant", profile: "seaview" }));
    assert.equal(readFileSync(join(dir, "b.token"), "utf8").trim(), deriveToken(master, { tenantId: "assistant", profile: "chat" }), "no voice named: the chat voice's");
  } finally {
    rmSync(join(dir, ".."), { recursive: true, force: true });
  }
});

test("LOR-768: a browser bearer made from another master is made again from the one in the directory, and one that already agrees is left alone", () => {
  const dir = join(mkdtempSync(join(tmpdir(), "secrets-")), "tenant");
  try {
    const plan = [{ ref: "A", file: "a.token", recipe: "derived-browser-token", profile: "chat" }, { ref: "B", file: "b.token", recipe: "derived-browser-token", profile: "work" }];
    const browser = { id: "assistant", masterFile: "browser-master" };
    ensureCredentials({ dir, plan, browser });
    // A restore puts the master of the copy over the one this directory had, and the bearers made from the old one are now wrong.
    const was = readFileSync(join(dir, "a.token"), "utf8");
    writeFileSync(join(dir, "browser-master"), `${"restored-master-".padEnd(40, "m")}\n`);
    const again = ensureCredentials({ dir, plan, browser });
    assert.deepEqual(again, { created: ["A", "B"], kept: [], unset: [] });
    assert.notEqual(readFileSync(join(dir, "a.token"), "utf8"), was);
    assert.equal(readFileSync(join(dir, "a.token"), "utf8").trim(), deriveToken(`${"restored-master-".padEnd(40, "m")}`, { tenantId: "assistant", profile: "chat" }));
    assert.equal(mode(join(dir, "a.token")), 0o600);
    assert.deepEqual(ensureCredentials({ dir, plan, browser }), { created: [], kept: ["A", "B"], unset: [] }, "a bearer that agrees with the master is kept");
  } finally {
    rmSync(join(dir, ".."), { recursive: true, force: true });
  }
});
