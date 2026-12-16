// What `workspace_view_image` hands the model: the picture, shrunk to a size a model reads well. A phone photo is several megapixels, and decoding it
// at full size inside the head costs more memory than the picture is worth to the model (LOR-1383), so the longest side is capped here, before the
// bytes leave the service. A picture already within the cap goes through byte for byte.
import sharp from "sharp";

export const MAX_SIDE = 1568;
// A picture within MAX_SIDE but heavier than this is re-encoded as well: with the input cap at 25 MiB, a byte-for-byte pass could otherwise reach the
// head's own limit on an MCP image (10 MiB of base64).
export const MAX_PASS_BYTES = 5 * 1024 * 1024;
const JPEG_QUALITY = 85;

sharp.cache(false);

/**
 * `buffer` is a png, jpeg, webp or gif already identified by its first bytes. Answers `{ ok, buffer, mimeType, width, height }` with the ORIGINAL
 * dimensions, or `{ ok: false }` when the bytes do not decode. A picture over the cap is scaled to fit inside it (never enlarged): jpeg at quality 85,
 * or png when it has transparency, which jpeg would flatten.
 */
export async function fitForModel(buffer, mimeType) {
  try {
    const { width, height, hasAlpha } = await sharp(buffer, { failOn: "error" }).metadata();
    if (!width || !height) return { ok: false };
    if (Math.max(width, height) <= MAX_SIDE && buffer.length <= MAX_PASS_BYTES) {
      // Still decode once: bytes that only look like an image by their first bytes are refused here, not by the model's provider.
      await sharp(buffer, { failOn: "error" }).stats();
      return { ok: true, buffer, mimeType, width, height };
    }
    const resized = sharp(buffer, { failOn: "error" }).rotate().resize({ width: MAX_SIDE, height: MAX_SIDE, fit: "inside", withoutEnlargement: true });
    const png = hasAlpha;
    const out = await (png ? resized.png({ compressionLevel: 9 }) : resized.jpeg({ quality: JPEG_QUALITY })).toBuffer();
    return { ok: true, buffer: out, mimeType: png ? "image/png" : "image/jpeg", width, height };
  } catch {
    return { ok: false };
  }
}
