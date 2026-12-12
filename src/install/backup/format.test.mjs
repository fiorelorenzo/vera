import { test } from "node:test";
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { Readable, Writable } from "node:stream";
import { ArchiveError, createArchiveWriter, keyFingerprint, openArchive, parseHeader, parseKeyText, readEntry, secretKindOf } from "./format.mjs";

/** A writable that keeps what is written to it. */
function memory() {
  const parts = [];
  const stream = new Writable({ write(chunk, _e, cb) { parts.push(chunk); cb(); } });
  return { stream, bytes: () => Buffer.concat(parts) };
}

async function write(secret, entries) {
  const out = memory();
  const writer = await createArchiveWriter(out.stream, secret);
  for (const [meta, data] of entries) await writer.addBuffer(meta, data);
  await writer.close();
  return out.bytes();
}

async function readAll(bytes, secret) {
  const seen = [];
  for await (const entry of openArchive(Readable.from([bytes]), secret).entries()) seen.push([entry.meta, await readEntry(entry)]);
  return seen;
}

const PASS = { passphrase: "correct horse battery" };

test("a passphrase round trip returns every entry's bytes, across the 1 MiB frame boundary and for an empty entry", async () => {
  const big = randomBytes(2_600_000);
  const entries = [[{ kind: "manifest", key: "manifest" }, Buffer.from("{}")], [{ kind: "tree", key: "state" }, big], [{ kind: "tree", key: "push" }, Buffer.alloc(0)]];
  const file = await write(PASS, entries);
  const back = await readAll(file, PASS);
  assert.equal(back.length, 3);
  assert.deepEqual(back.map(([m]) => m.key), ["manifest", "state", "push"]);
  assert.ok(back[1][1].equals(big));
  assert.equal(back[2][1].length, 0);
});

test("a key round trip works, and the plain header says which kind of secret opens the file without saying anything about the contents", async () => {
  const key = randomBytes(32);
  const file = await write({ key }, [[{ kind: "manifest", key: "manifest" }, Buffer.from("secret contents of a tenant")]]);
  assert.equal(secretKindOf(file), "key");
  assert.ok(!file.includes(Buffer.from("secret contents")), "the contents are not in the file in the clear");
  assert.equal((await readAll(file, { key }))[0][1].toString(), "secret contents of a tenant");
  assert.equal(secretKindOf(await write(PASS, [[{ kind: "manifest", key: "manifest" }, Buffer.from("x")]])), "passphrase");
});

test("a wrong passphrase, a wrong key and a passphrase for a key file are each refused as a wrong secret, before any entry is returned", async () => {
  const file = await write(PASS, [[{ kind: "manifest", key: "manifest" }, Buffer.from("data")]]);
  await assert.rejects(readAll(file, { passphrase: "not the passphrase" }), (err) => err instanceof ArchiveError && err.code === "wrong_secret");
  await assert.rejects(readAll(file, { key: randomBytes(32) }), (err) => err.code === "wrong_secret");
  const keyed = await write({ key: randomBytes(32) }, [[{ kind: "manifest", key: "manifest" }, Buffer.from("data")]]);
  await assert.rejects(readAll(keyed, PASS), (err) => err.code === "wrong_secret");
  await assert.rejects(readAll(keyed, { key: randomBytes(32) }), (err) => err.code === "wrong_secret");
});

test("a file that is not a backup, and a copy cut short, are told apart from a wrong secret", async () => {
  await assert.rejects(readAll(Buffer.from("just some text, long enough to have a header's worth"), PASS), (err) => err.code === "not_a_backup");
  const file = await write(PASS, [[{ kind: "manifest", key: "manifest" }, randomBytes(3_000_000)]]);
  await assert.rejects(readAll(file.subarray(0, file.length - 700_000), PASS), (err) => err.code === "incomplete" || err.code === "damaged");
  await assert.rejects(readAll(file.subarray(0, file.length - 1), PASS), (err) => err.code === "damaged" || err.code === "incomplete");
});

test("a flipped byte, a dropped frame and bytes appended are each refused: nothing is accepted that was altered", async () => {
  const file = await write(PASS, [[{ kind: "manifest", key: "manifest" }, randomBytes(2_500_000)]]);
  const header = parseHeader(file);
  const flipped = Buffer.from(file);
  flipped[header.end + 5000] ^= 1;
  await assert.rejects(readAll(flipped, PASS), ArchiveError);
  const appended = Buffer.concat([file, Buffer.from([1, 2, 3])]);
  await assert.rejects(readAll(appended, PASS), ArchiveError);
  // The first frame removed: the second now sits where the first was and its counter no longer matches.
  const firstLength = file.readUInt32BE(header.end);
  const dropped = Buffer.concat([file.subarray(0, header.end), file.subarray(header.end + 4 + firstLength)]);
  await assert.rejects(readAll(dropped, PASS), ArchiveError);
  // The header's own plain fields are bound to every frame.
  const retitled = Buffer.from(file);
  const at = retitled.indexOf("createdAt");
  retitled[at + 12] ^= 1;
  await assert.rejects(readAll(retitled, PASS), ArchiveError);
});

test("an entry that is read only in part does not hold the next one back", async () => {
  const file = await write(PASS, [[{ kind: "tree", key: "state" }, randomBytes(700_000)], [{ kind: "tree", key: "push" }, Buffer.from("next")]]);
  const seen = [];
  for await (const entry of openArchive(Readable.from([file]), PASS).entries()) {
    seen.push(entry.meta.key);
    if (entry.meta.key === "push") assert.equal((await readEntry(entry)).toString(), "next");
  }
  assert.deepEqual(seen, ["state", "push"]);
});

test("key files: 64 hex characters or base64 of 32 bytes; anything else is refused, and a fingerprint names a key without being it", () => {
  const key = randomBytes(32);
  assert.ok(parseKeyText(`${key.toString("hex")}\n`).equals(key));
  assert.ok(parseKeyText(key.toString("base64")).equals(key));
  assert.throws(() => parseKeyText("not a key"), ArchiveError);
  assert.throws(() => parseKeyText(key.toString("hex").slice(0, 60)), ArchiveError);
  assert.equal(keyFingerprint(key).length, 8);
  assert.ok(!key.toString("hex").includes(keyFingerprint(key)));
});

test("a passphrase shorter than 8 characters is refused when a backup is written", async () => {
  await assert.rejects(createArchiveWriter(memory().stream, { passphrase: "short" }), ArchiveError);
});
