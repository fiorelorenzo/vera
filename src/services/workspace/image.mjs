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

/**
 * `buffer` is a png, jpeg, webp or gif already identified by its first bytes. Answers `{ ok, buffer, mimeType, width, height }` with the ORIGINAL
 * dimensions, or `{ ok: false }` when the bytes do not decode or cannot be brought within MAX_OUT_BYTES. A picture over either limit is scaled to fit
 * (never enlarged) as jpeg, or as png and then webp when it has transparency, which jpeg would flatten.
 */
export async function fitForModel(buffer, mimeType) {
  try {
    const { width, height, hasAlpha } = await sharp(buffer, { failOn: "error" }).metadata();
    if (!width || !height) return { ok: false };
    if (Math.max(width, height) <= MAX_SIDE && buffer.length <= MAX_OUT_BYTES) {
      // Still decode once: bytes that only look like an image by their first bytes are refused here, not by the model's provider.
      await sharp(buffer, { failOn: "error" }).stats();
      return { ok: true, buffer, mimeType, width, height };
    }
    // Decode once at the largest side, then try smaller encodings of those pixels.
    const base = await sharp(buffer, { failOn: "error" })
      .rotate()
      .resize({ width: MAX_SIDE, height: MAX_SIDE, fit: "inside", withoutEnlargement: true })
      .raw()
      .toBuffer({ resolveWithObject: true });
    const raw = { raw: { width: base.info.width, height: base.info.height, channels: base.info.channels } };
    for (const side of SIDES) {
      if (side < MAX_SIDE && side >= Math.max(base.info.width, base.info.height)) continue;
      const at = () => sharp(base.data, raw).resize({ width: side, height: side, fit: "inside", withoutEnlargement: true });
      if (hasAlpha) {
        const png = await at().png({ compressionLevel: 9 }).toBuffer();
        if (png.length <= MAX_OUT_BYTES) return { ok: true, buffer: png, mimeType: "image/png", width, height };
      }
      for (const quality of QUALITIES) {
        const out = hasAlpha ? await at().webp({ quality }).toBuffer() : await at().jpeg({ quality, mozjpeg: true }).toBuffer();
        if (out.length <= MAX_OUT_BYTES) return { ok: true, buffer: out, mimeType: hasAlpha ? "image/webp" : "image/jpeg", width, height };
      }
    }
    return { ok: false };
  } catch {
    return { ok: false };
  }
}
