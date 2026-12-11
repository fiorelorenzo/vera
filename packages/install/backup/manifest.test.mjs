import { test } from "node:test";
import assert from "node:assert/strict";
import { ARCHIVE_NAME, ManifestError, archiveName, buildManifest, firstMismatch, safeRelative, validateManifest } from "./manifest.mjs";

const entry = { kind: "tree", key: "config", paths: ["vault.key"], whole: false };
const base = { tenantId: "vera", source: { kind: "install" }, entries: [entry, { kind: "mongo", key: "head", db: "LibreChat" }] };

test("a manifest names the tenant, where it came from and the entries in order", () => {
  const m = buildManifest({ ...base, createdAt: "2026-11-01T10:00:00.000Z" });
  assert.equal(m.format, 1);
  assert.equal(m.product, "assistant");
  assert.deepEqual(m.entries.map((e) => `${e.kind}:${e.key}`), ["tree:config", "mongo:head"]);
});

test("a manifest that is not this product's, from a newer format, or with no tenant is refused with the reason", () => {
  const ok = buildManifest(base);
  assert.throws(() => validateManifest({ ...ok, product: "other" }), /not a backup of this product/);
  assert.throws(() => validateManifest({ ...ok, format: 2 }), /update the product first/);
  assert.throws(() => validateManifest({ ...ok, format: 0 }), /no longer reads/);
  assert.throws(() => validateManifest({ ...ok, tenantId: "../x" }), ManifestError);
  assert.throws(() => validateManifest({ ...ok, source: { kind: "elsewhere" } }), /where the backup came from/);
  assert.throws(() => validateManifest({ ...ok, entries: [] }), /no entries/);
});

test("an entry that could write outside its directory, or that is listed twice, is refused", () => {
  for (const path of ["../etc/passwd", "/etc/passwd", "a//b", "a/../b", "-rf", ""]) {
    assert.equal(safeRelative(path), false, path);
    assert.throws(() => buildManifest({ ...base, entries: [{ ...entry, paths: [path] }] }), /leaves its directory/);
  }
  assert.equal(safeRelative("identity/vera.key"), true);
  assert.throws(() => buildManifest({ ...base, entries: [entry, entry] }), /listed twice/);
  assert.throws(() => buildManifest({ ...base, entries: [{ kind: "tree", key: "etc", paths: ["a"] }] }), /place this version does not know/);
  assert.throws(() => buildManifest({ ...base, entries: [{ kind: "tree", key: "state", paths: [], whole: false }] }), /lists nothing/);
  assert.throws(() => buildManifest({ ...base, entries: [{ kind: "volume", key: "compose:x", volume: "--privileged" }] }), /no valid volume/);
});

test("the archive's entries are checked against the manifest in order: an extra, a missing and a swapped one are each named", () => {
  const m = buildManifest(base);
  assert.equal(firstMismatch(m, [{ kind: "tree", key: "config" }, { kind: "mongo", key: "head" }]), null);
  assert.match(firstMismatch(m, [{ kind: "tree", key: "config" }]), /lists mongo:head, which the archive does not carry/);
  assert.match(firstMismatch(m, [{ kind: "tree", key: "config" }, { kind: "mongo", key: "head" }, { kind: "tree", key: "push" }]), /that its manifest does not list/);
  assert.match(firstMismatch(m, [{ kind: "mongo", key: "head" }, { kind: "tree", key: "config" }]), /where its manifest lists tree:config/);
});

test("a copy's name is sortable by time and is the only shape the product lists or prunes", () => {
  const a = archiveName("vera", new Date("2026-11-01T09:08:07.123Z"));
  assert.equal(a, "assistant-vera-20261101T090807Z.asbk");
  assert.ok(ARCHIVE_NAME.test(a));
  assert.ok(archiveName("vera", new Date("2026-11-02T00:00:00Z")) > a);
  for (const bad of ["assistant-vera-20261101T090807Z.asbk.part", "../assistant-vera-20261101T090807Z.asbk", "notes.asbk", "assistant-Vera-20261101T090807Z.asbk"]) assert.equal(ARCHIVE_NAME.test(bad), false, bad);
});
