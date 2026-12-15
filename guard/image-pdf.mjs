// A PDF made of JPEG pictures, one per page, with no library: what `workspace-tools.mjs` falls back on when the browser cannot print a page itself.
// `Page.printToPDF` is implemented only by a headless Chrome (chromium issue 40533923), and the product's browser container runs a headful one (a person takes its screen over),
// so printing answers "not implemented" there; the page's pictures, cut to the height of an A4 page, are the printable copy that remains. The text in it is not selectable.
//
// The JPEG is embedded as it is (DCTDecode): the only thing read from it is its size and number of components, from the start-of-frame marker.

/** `{ width, height, components }` of a baseline or progressive JPEG, or null when `buffer` is not one. */
export function jpegInfo(buffer) {
  if (buffer.length < 4 || buffer[0] !== 0xff || buffer[1] !== 0xd8) return null;
  let at = 2;
  while (at + 4 <= buffer.length) {
    if (buffer[at] !== 0xff) return null;
    const marker = buffer[at + 1];
    if (marker === 0xff) {
      at += 1;
      continue;
    }
    if (marker === 0xd8 || marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) {
      at += 2;
      continue;
    }
    const length = buffer.readUInt16BE(at + 2);
    const sof = (marker >= 0xc0 && marker <= 0xcf) && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc;
    if (sof) {
      if (at + 10 > buffer.length) return null;
      const height = buffer.readUInt16BE(at + 5);
      const width = buffer.readUInt16BE(at + 7);
      const components = buffer[at + 9];
      return width > 0 && height > 0 && (components === 1 || components === 3) ? { width, height, components } : null;
    }
    if (marker === 0xd9 || marker === 0xda) return null;
    at += 2 + length;
  }
  return null;
}

const num = (n) => String(Math.round(n * 100) / 100);

/**
 * One page per picture, each as large as its picture at 96 dpi (a CSS pixel is 0.75 point).
 * @param {Buffer[]} jpegs
 * @returns {Buffer} the PDF
 */
export function pdfFromJpegs(jpegs) {
  if (jpegs.length === 0) throw new Error("no pages");
  const infos = jpegs.map((jpeg) => {
    const info = jpegInfo(jpeg);
    if (!info) throw new Error("a page picture is not a JPEG the PDF can carry");
    return info;
  });
  const parts = [Buffer.from("%PDF-1.4\n%\u00e2\u00e3\u00cf\u00d3\n", "latin1")];
  const offsets = [];
  let size = parts[0].length;
  const object = (id, body) => {
    offsets[id] = size;
    const chunk = Buffer.concat([Buffer.from(`${id} 0 obj\n`, "latin1"), Buffer.isBuffer(body) ? body : Buffer.from(body, "latin1"), Buffer.from("\nendobj\n", "latin1")]);
    parts.push(chunk);
    size += chunk.length;
  };
  const kids = infos.map((_, i) => `${3 + i * 3} 0 R`);
  object(1, "<< /Type /Catalog /Pages 2 0 R >>");
  object(2, `<< /Type /Pages /Kids [${kids.join(" ")}] /Count ${infos.length} >>`);
  infos.forEach((info, i) => {
    const page = 3 + i * 3;
    const w = info.width * 0.75;
    const h = info.height * 0.75;
    const content = `q ${num(w)} 0 0 ${num(h)} 0 0 cm /Im0 Do Q`;
    object(page, `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 ${num(w)} ${num(h)}] /Resources << /XObject << /Im0 ${page + 2} 0 R >> >> /Contents ${page + 1} 0 R >>`);
    object(page + 1, `<< /Length ${content.length} >>\nstream\n${content}\nendstream`);
    object(
      page + 2,
      Buffer.concat([
        Buffer.from(`<< /Type /XObject /Subtype /Image /Width ${info.width} /Height ${info.height} /ColorSpace /${info.components === 1 ? "DeviceGray" : "DeviceRGB"} /BitsPerComponent 8 /Filter /DCTDecode /Length ${jpegs[i].length} >>\nstream\n`, "latin1"),
        jpegs[i],
        Buffer.from("\nendstream", "latin1"),
      ]),
    );
  });
  const count = 3 + infos.length * 3;
  let xref = `xref\n0 ${count}\n0000000000 65535 f \n`;
  for (let id = 1; id < count; id++) xref += `${String(offsets[id]).padStart(10, "0")} 00000 n \n`;
  parts.push(Buffer.from(`${xref}trailer\n<< /Size ${count} /Root 1 0 R >>\nstartxref\n${size}\n%%EOF\n`, "latin1"));
  return Buffer.concat(parts);
}
