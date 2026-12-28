// A desktop's one document: the names it may have, how the one that arrives is stored, how it is read back and what LibreOffice is started
// with for it or for an empty one. The workspace service holds a name to the same rule (`documentName`).
import { closeSync, constants, fstatSync, lstatSync, openSync, readdirSync, readSync, writeFileSync } from "node:fs";
import { join } from "node:path";

export const KINDS = Object.freeze(["writer", "calc", "impress"]);
/** The longest document taken or given back, the cap of a file saved into the workspace. */
export const MAX_DOCUMENT_BYTES = 25 * 1024 ** 2;

/** Whether `name` is one plain file of the document directory: no path, no hidden name, no control character. */
export const documentName = (name) => typeof name === "string" && Buffer.byteLength(name) <= 200 && /^[^./\\\p{Cc}][^/\\\p{Cc}]*$/u.test(name);

/** Writes the document that arrived, never over a file or a link that is there. */
export const storeDocument = (directory, name, bytes) => writeFileSync(join(directory, name), bytes, { flag: "wx" });

/** The most files of the document directory the front says it has: what a person saves in one desktop is a handful. */
export const MAX_LISTED = 100;

/** The plain files of one name in the document directory, `{ name, size, modified }`, at most `MAX_LISTED`: what was saved in the desktop, by any name. */
export function listDocuments(directory) {
  const files = [];
  for (const name of readdirSync(directory)) {
    if (files.length >= MAX_LISTED) break;
    if (!documentName(name)) continue;
    let st;
    try {
      st = lstatSync(join(directory, name));
    } catch {
      continue; // gone since it was listed
    }
    if (st.isFile() && st.nlink === 1) files.push({ name, size: st.size, modified: st.mtimeMs });
  }
  return files;
}

/** The bytes of a plain file of one name in the document directory, at most `MAX_DOCUMENT_BYTES`, following no link; else null. */
export function readDocument(directory, name) {
  if (!documentName(name)) return null;
  let fd;
  try {
    fd = openSync(join(directory, name), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  } catch {
    return null;
  }
  try {
    const st = fstatSync(fd);
    if (!st.isFile() || st.nlink !== 1 || st.size > MAX_DOCUMENT_BYTES) return null;
    const buffer = Buffer.alloc(st.size);
    let read = 0;
    while (read < buffer.length) {
      const bytes = readSync(fd, buffer, read, buffer.length - read, read);
      if (bytes === 0) break;
      read += bytes;
    }
    return buffer.subarray(0, read);
  } finally {
    closeSync(fd);
  }
}
