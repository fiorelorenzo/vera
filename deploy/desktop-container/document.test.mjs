import assert from "node:assert/strict";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { documentArgument } from "./document.mjs";

const root = mkdtempSync(join(tmpdir(), "desktop-document-"));
const documents = join(root, "documents");
mkdirSync(join(documents, "folder"), { recursive: true });
writeFileSync(join(documents, "folder", "a.ods"), "x");
writeFileSync(join(root, "outside.ods"), "x");
symlinkSync(join(root, "outside.ods"), join(documents, "link.ods"));
after(() => rmSync(root, { recursive: true, force: true }));

test("a document is a file inside the document directory, by a relative or an absolute path", () => {
  for (const DESKTOP_DOCUMENT of ["folder/a.ods", join(documents, "folder", "a.ods")]) {
    assert.match(documentArgument({ DESKTOP_DOCUMENT }, documents), /\/documents\/folder\/a\.ods$/);
  }
});

test("nothing outside the document directory is opened, through .., an absolute path or a link", () => {
  for (const DESKTOP_DOCUMENT of ["../outside.ods", join(root, "outside.ods"), "link.ods", "folder", "."]) {
    assert.throws(() => documentArgument({ DESKTOP_DOCUMENT }, documents), /not a file inside/, DESKTOP_DOCUMENT);
  }
  assert.throws(() => documentArgument({ DESKTOP_DOCUMENT: "missing.ods" }, documents), /does not exist/);
});

test("a document this user cannot read is refused with that reason", { skip: process.getuid() === 0 && "root reads every file" }, () => {
  const path = join(documents, "locked.ods");
  writeFileSync(path, "x", { mode: 0o600 });
  chmodSync(path, 0o000);
  assert.throws(() => documentArgument({ DESKTOP_DOCUMENT: "locked.ods" }, documents), /cannot be read \(EACCES\)/);
});

test("without a document an empty one of a known kind is opened, writer by default", () => {
  assert.equal(documentArgument({}, documents), "--writer");
  assert.equal(documentArgument({ DESKTOP_APP: "calc" }, documents), "--calc");
  assert.throws(() => documentArgument({ DESKTOP_APP: "base" }, documents), /writer, calc, impress/);
  assert.throws(() => documentArgument({ DESKTOP_APP: "calc", DESKTOP_DOCUMENT: "folder/a.ods" }, documents), /not both/);
});
