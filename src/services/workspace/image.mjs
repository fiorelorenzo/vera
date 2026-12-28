// What `workspace_view_image` hands the model: the picture, shrunk to a size the run keeps. Two limits decide it. Decoding a full-size photo inside
// the head costs more memory than the picture is worth to the model (LOR-1383), so the longest side is capped here, before the bytes leave the
// service. And the agents SDK keeps a tool result's image blocks within half of its `maxToolResultChars` (400,000 characters at most, 240,000 for
// a model with a 200,000-token window), dropping a larger block as "[omitted 1 oversized atomic tool-content block]", so the model never sees it:
// a 1568 px phone photo at quality 85 is 300 to 800 KB and was dropped (LOR-1385). So the returned bytes are held to MAX_OUT_BYTES, about 110,000
// characters of base64, by lowering the quality and then the side until they fit. A picture already within both goes through byte for byte.
import sharp from "sharp";

export const MAX_SIDE = 1568;
export const MAX_OUT_BYTES = 80 * 1024;
const SIDES = [MAX_SIDE, 1280, 1024, 768, 512, 384, 256];
const QUALITIES = [80, 60, 45];

sharp.cache(false);

/** What libvips calls each type it may be asked to read; an AVIF is a `heif` compressed with AV1. */
const FORMATS = { "image/png": "png", "image/jpeg": "jpeg", "image/gif": "gif", "image/webp": "webp", "image/avif": "heif" };
export const DECODE_TIMEOUT_S = 10;

let rasterOnly = false;
/**
 * libvips picks a loader by its own reading of the bytes, not by the type they were taken for, so every other loader (SVG through
 * librsvg and libxml2, PDF, TIFF and the rest) is switched off. Process-wide, so on the first picture and not on import.
 */
function allowRasterLoadersOnly() {
  if (rasterOnly) return;
  sharp.block({ operation: ["VipsForeignLoad"] });
  sharp.unblock({ operation: ["VipsForeignLoadJpeg", "VipsForeignLoadPng", "VipsForeignLoadWebp", "VipsForeignLoadNsgif", "VipsForeignLoadHeif"] });
  rasterOnly = true;
}

const startsWith = (buffer, bytes, at = 0) => buffer.length >= at + bytes.length && bytes.every((b, i) => buffer[at + i] === b);
/** The media type of an image by its magic bytes, or null. */
export function imageTypeOf(buffer) {
  if (startsWith(buffer, [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])) return "image/png";
  if (startsWith(buffer, [0xff, 0xd8, 0xff])) return "image/jpeg";
  if (startsWith(buffer, [0x47, 0x49, 0x46, 0x38]) && (buffer[4] === 0x37 || buffer[4] === 0x39) && buffer[5] === 0x61) return "image/gif";
  if (startsWith(buffer, [0x52, 0x49, 0x46, 0x46]) && startsWith(buffer, [0x57, 0x45, 0x42, 0x50], 8)) return "image/webp";
  return null;
}

/**
 * `buffer` is a png, jpeg, webp, gif or avif already identified by its first bytes. Answers `{ ok, buffer, mimeType, width, height }` with the ORIGINAL
 * dimensions, and `shownWidth` where the picture was scaled down, or `{ ok: false }` when the bytes do not decode as `mimeType`, take over DECODE_TIMEOUT_S to, or cannot be brought within MAX_OUT_BYTES. A picture over either limit is scaled to fit
 * (never enlarged) as jpeg, or as png and then webp when it has transparency, which jpeg would flatten.
 *
 * `strip` re-encodes even a picture within both limits, so that none of its metadata is handed on; `maxPixels` refuses a larger one before it is decoded.
 */
export async function fitForModel(buffer, mimeType, { strip = false, maxPixels } = {}) {
  allowRasterLoadersOnly();
  const bounded = (input, options) => sharp(input, options).timeout({ seconds: DECODE_TIMEOUT_S });
  const open = () => bounded(buffer, { failOn: "error", ...(maxPixels ? { limitInputPixels: maxPixels } : {}) });
  try {
    const { width, height, hasAlpha, format, compression } = await open().metadata();
    if (!width || !height || format !== FORMATS[mimeType] || (mimeType === "image/avif" && compression !== "av1")) return { ok: false };
    if (!strip && Math.max(width, height) <= MAX_SIDE && buffer.length <= MAX_OUT_BYTES) {
      // Still decode once: bytes that only look like an image by their first bytes are refused here, not by the model's provider.
      await open().stats();
      return { ok: true, buffer, mimeType, width, height };
    }
    // Decode once at the largest side, then try smaller encodings of those pixels.
    const base = await open()
      .rotate()
      .resize({ width: MAX_SIDE, height: MAX_SIDE, fit: "inside", withoutEnlargement: true })
      .raw()
      .toBuffer({ resolveWithObject: true });
    const raw = { raw: { width: base.info.width, height: base.info.height, channels: base.info.channels } };
    for (const side of SIDES) {
      if (side < MAX_SIDE && side >= Math.max(base.info.width, base.info.height)) continue;
      const at = () => bounded(base.data, raw).resize({ width: side, height: side, fit: "inside", withoutEnlargement: true });
      // The width of what is shown, for a caller that points at the picture and has to know how far it was scaled.
      const shownWidth = Math.round(base.info.width * Math.min(1, side / Math.max(base.info.width, base.info.height)));
      const shown = shownWidth < width ? { shownWidth } : {};
      if (hasAlpha) {
        const png = await at().png({ compressionLevel: 9 }).toBuffer();
        if (png.length <= MAX_OUT_BYTES) return { ok: true, buffer: png, mimeType: "image/png", width, height, ...shown };
      }
      for (const quality of QUALITIES) {
        const out = hasAlpha ? await at().webp({ quality }).toBuffer() : await at().jpeg({ quality, mozjpeg: true }).toBuffer();
        if (out.length <= MAX_OUT_BYTES) return { ok: true, buffer: out, mimeType: hasAlpha ? "image/webp" : "image/jpeg", width, height, ...shown };
      }
    }
    return { ok: false };
  } catch {
    return { ok: false };
  }
}
