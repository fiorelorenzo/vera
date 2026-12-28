// OpenDocument spreadsheets and presentations for the tests that run a real desktop: built and read as the zip files they are.
import { crc32, inflateRawSync } from "node:zlib";

export function zip(entries) {
  const locals = [];
  const central = [];
  let at = 0;
  for (const [name, text] of entries) {
    const n = Buffer.from(name);
    const data = Buffer.from(text);
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt32LE(crc32(data), 14);
    local.writeUInt32LE(data.length, 18);
    local.writeUInt32LE(data.length, 22);
    local.writeUInt16LE(n.length, 26);
    const entry = Buffer.alloc(46);
    entry.writeUInt32LE(0x02014b50, 0);
    entry.writeUInt16LE(20, 4);
    entry.writeUInt16LE(20, 6);
    entry.writeUInt32LE(crc32(data), 16);
    entry.writeUInt32LE(data.length, 20);
    entry.writeUInt32LE(data.length, 24);
    entry.writeUInt16LE(n.length, 28);
    entry.writeUInt32LE(at, 42);
    locals.push(local, n, data);
    central.push(entry, n);
    at += 30 + n.length + data.length;
  }
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(entries.length, 8);
  end.writeUInt16LE(entries.length, 10);
  end.writeUInt32LE(central.reduce((sum, b) => sum + b.length, 0), 12);
  end.writeUInt32LE(at, 16);
  return Buffer.concat([...locals, ...central, end]);
}

/** One file of a zip LibreOffice wrote (deflated or stored, sizes in the central directory). */
export function unzip(buffer, wanted) {
  const end = buffer.lastIndexOf(Buffer.from([0x50, 0x4b, 5, 6]));
  let at = buffer.readUInt32LE(end + 16);
  for (let i = 0; i < buffer.readUInt16LE(end + 10); i++) {
    const [method, size, nameLength] = [buffer.readUInt16LE(at + 10), buffer.readUInt32LE(at + 20), buffer.readUInt16LE(at + 28)];
    const local = buffer.readUInt32LE(at + 42);
    if (buffer.subarray(at + 46, at + 46 + nameLength).toString() === wanted) {
      const start = local + 30 + buffer.readUInt16LE(local + 26) + buffer.readUInt16LE(local + 28);
      const data = buffer.subarray(start, start + size);
      return (method === 8 ? inflateRawSync(data) : data).toString();
    }
    at += 46 + nameLength + buffer.readUInt16LE(at + 30) + buffer.readUInt16LE(at + 32);
  }
  throw new Error(`no ${wanted} in the document`);
}

export const XML = '<?xml version="1.0" encoding="UTF-8"?>\n';

const NAMESPACES = [
  ["office", "urn:oasis:names:tc:opendocument:xmlns:office:1.0"],
  ["table", "urn:oasis:names:tc:opendocument:xmlns:table:1.0"],
  ["text", "urn:oasis:names:tc:opendocument:xmlns:text:1.0"],
  ["of", "urn:oasis:names:tc:opendocument:xmlns:of:1.2"],
  ["script", "urn:oasis:names:tc:opendocument:xmlns:script:1.0"],
  ["draw", "urn:oasis:names:tc:opendocument:xmlns:drawing:1.0"],
  ["svg", "urn:oasis:names:tc:opendocument:xmlns:svg-compatible:1.0"],
  ["xlink", "http://www.w3.org/1999/xlink"],
  ["ooo", "http://openoffice.org/2004/office"],
  ["dom", "http://www.w3.org/2001/xml-events"],
]
  .map(([prefix, uri]) => `xmlns:${prefix}="${uri}"`)
  .join(" ");

/** An OpenDocument of one `kind` (spreadsheet, presentation) holding `body`, with whatever else goes beside it (`files`, and `before` the body). */
function odf(kind, body, { before = "", files = [] } = {}) {
  const type = `application/vnd.oasis.opendocument.${kind}`;
  const content = `${XML}<office:document-content ${NAMESPACES} office:version="1.3">${before}<office:body><office:${kind}>${body}</office:${kind}></office:body></office:document-content>`;
  const entries = [["/", type], ["content.xml", "text/xml"], ...files.map(([path]) => [path, path.endsWith("/") ? "" : "text/xml"])];
  const manifest =
    `${XML}<manifest:manifest xmlns:manifest="urn:oasis:names:tc:opendocument:xmlns:manifest:1.0" manifest:version="1.3">` +
    `${entries.map(([path, media]) => `<manifest:file-entry manifest:full-path="${path}" manifest:media-type="${media}"/>`).join("")}</manifest:manifest>`;
  return zip([["mimetype", type], ["content.xml", content], ["META-INF/manifest.xml", manifest], ...files.filter(([path]) => !path.endsWith("/"))]);
}

/** An `.ods` of the given tables. */
export const ods = (tables, options) => odf("spreadsheet", tables, options);

/** An `.odp` of the given pages (`<draw:page>`). */
export const odp = (pages) => odf("presentation", pages);

/** A page of a presentation, named, holding `text` in a box. */
export const slide = (name, text) => `<draw:page draw:name="${name}"><draw:frame svg:x="2cm" svg:y="2cm" svg:width="20cm" svg:height="3cm"><draw:text-box><text:p>${text}</text:p></draw:text-box></draw:frame></draw:page>`;

export const row = (cell) => `<table:table-row>${cell}</table:table-row>`;
export const textCell = (text) => `<table:table-cell office:value-type="string"><text:p>${text}</text:p></table:table-cell>`;
