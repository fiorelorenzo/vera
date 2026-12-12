// LOR-688: the pixel size of a PNG, JPEG or WebP read from its own header, so a picture is judged by what it is, not by what its
// file name or its sender says. Pure and bounded: it reads a few dozen bytes (a JPEG's markers up to its frame header) and never
// decodes a pixel, so a decompression bomb costs nothing here. `null` means "not an image this can measure", which the caller
// refuses.

/** The smallest and the largest side, in pixels, of a picture the head accepts for an avatar or a mark. */
export const MIN_IMAGE_SIDE = 64;
export const MAX_IMAGE_SIDE = 4096;

/** `{ width, height }` of a PNG, or null. */
function pngSize(b) {
  if (b.length < 24 || b.toString("latin1", 12, 16) !== "IHDR") return null;
  return { width: b.readUInt32BE(16), height: b.readUInt32BE(20) };
}

/** `{ width, height }` of a JPEG (the first frame header, whatever its kind), or null. */
function jpegSize(b) {
  let at = 2;
  while (at + 9 < b.length) {
    if (b[at] !== 0xff) return null;
    const marker = b[at + 1];
    if (marker === 0xff) {
      at += 1;
      continue;
    }
    // Frame headers: SOF0..SOF15 except DHT (C4), JPG (C8) and DAC (CC).
    if (marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc) return { height: b.readUInt16BE(at + 5), width: b.readUInt16BE(at + 7) };
    // Standalone markers carry no length.
    if (marker === 0xd8 || marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) {
      at += 2;
      continue;
    }
    at += 2 + b.readUInt16BE(at + 2);
  }
  return null;
}

/** `{ width, height }` of a WebP (lossy, lossless or extended), or null. */
function webpSize(b) {
  if (b.length < 30) return null;
  const kind = b.toString("latin1", 12, 16);
  if (kind === "VP8 ") return { width: b.readUInt16LE(26) & 0x3fff, height: b.readUInt16LE(28) & 0x3fff };
  if (kind === "VP8L") {
    const bits = b.readUInt32LE(21);
    return { width: (bits & 0x3fff) + 1, height: ((bits >>> 14) & 0x3fff) + 1 };
  }
  if (kind === "VP8X") return { width: b.readUIntLE(24, 3) + 1, height: b.readUIntLE(27, 3) + 1 };
  return null;
}

/** The size of a raster image of type `ext` (`png`, `jpg`, `jpeg`, `webp`), or null when it cannot be read. */
export function imageSize(bytes, ext) {
  try {
    if (ext === "png") return pngSize(bytes);
    if (ext === "jpg" || ext === "jpeg") return jpegSize(bytes);
    if (ext === "webp") return webpSize(bytes);
  } catch {
    return null;
  }
  return null;
}
