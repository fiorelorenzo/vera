import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { linkSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, truncateSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { MAX_DOCUMENT_BYTES, documentName, listDocuments, readDocument, storeDocument } from "./document.mjs";

const root = mkdtempSync(join(tmpdir(), "desktop-document-"));
const documents = join(root, "documents");
mkdirSync(join(documents, "folder"), { recursive: true });
writeFileSync(join(root, "outside.ods"), "outside");
after(() => rmSync(root, { recursive: true, force: true }));

test("a document name is one plain file, never a path or a hidden name", () => {
  for (const name of ["a.ods", "Relazione finale (2).odt"]) assert.equal(documentName(name), true, name);
  for (const name of ["", "../a", "a/b", "a\\b", ".hidden", "a\nb", "x".repeat(201), undefined]) assert.equal(documentName(name), false, String(name));
});

test("a document is stored once and read back, never over a file or through a link that is there", () => {
  storeDocument(documents, "a.ods", Buffer.from("one"));
  assert.deepEqual(readDocument(documents, "a.ods"), Buffer.from("one"));
  assert.throws(() => storeDocument(documents, "a.ods", Buffer.from("two")));
  symlinkSync(join(root, "outside.ods"), join(documents, "link.ods"));
  assert.throws(() => storeDocument(documents, "link.ods", Buffer.from("two")));
  assert.equal(readFileSync(join(root, "outside.ods"), "utf8"), "outside");
});

test("a link, a second name, a pipe, a folder, a path or a file over the limit is not read", () => {
  linkSync(join(root, "outside.ods"), join(documents, "hard.ods"));
  execFileSync("mkfifo", [join(documents, "pipe.ods")]);
  writeFileSync(join(documents, "big.ods"), "");
  truncateSync(join(documents, "big.ods"), MAX_DOCUMENT_BYTES + 1);
  for (const name of ["link.ods", "hard.ods", "pipe.ods", "folder", "big.ods", "../outside.ods", "missing.ods"]) assert.equal(readDocument(documents, name), null, name);
});

test("what is listed is the plain files of one name, whatever they are called, so that a save under another name is found", () => {
  const dir = join(root, "listed");
  mkdirSync(join(dir, "folder"), { recursive: true });
  for (const name of ["a.ods", "b.docx", ".~lock.a.ods#"]) writeFileSync(join(dir, name), name);
  symlinkSync(join(root, "outside.ods"), join(dir, "link.ods"));
  linkSync(join(root, "outside.ods"), join(dir, "hard.ods"));
  assert.deepEqual(listDocuments(dir).map(({ name, size }) => [name, size]).sort(), [["a.ods", 5], ["b.docx", 6]]);
});
