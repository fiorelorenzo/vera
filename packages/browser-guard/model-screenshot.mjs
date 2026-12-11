// A screenshot the model asks for has to arrive as a picture it can read.
//
// Measured 2026-10-14 on the live head: every `take_screenshot` the assistant took (seven, 9 October) was a PNG of
// 503 KB to 1.19 MB, so 670,000 to 1,590,000 base64 characters. The head's agent runtime folds a tool's image
// into the model's tool result inside the same character budget as its text (400,000 at most,
// `calculateMaxToolResultChars` in `@librechat/agents`), and an image block over the budget is replaced by
// `[omitted 1 oversized atomic tool-content block: image_url]`. The person saw each picture as an attachment;
// the model read only "Took a screenshot of the current page's viewport." and said it could not see the photo.
// chrome-devtools-mcp also keeps a screenshot of 2,000,000 bytes or more in a file and returns only its path,
// which the model cannot open either.
//
// So the shim asks for a JPEG (a viewport at quality 75 is a tenth of the PNG), and an image that is still over
// the budget is replaced by a sentence the model can act on, never passed on to be dropped in silence.

/** Base64 characters one screenshot may take: under the runtime's 400,000 per tool result, with room for the
 * text the browser server writes beside it. */
export const MODEL_IMAGE_MAX_CHARS = 350_000;

const VIEWPORT_QUALITY = 75;
const FULL_PAGE_QUALITY = 50;

/**
 * The arguments a model's `take_screenshot` is forwarded with. A call that saves to a file (`filePath`) is left
 * alone: it returns no picture. Otherwise the format is JPEG (WebP is kept, it is as small) and the quality is
 * at most 75 for the viewport and 50 for a full page; a lower quality the model asked for is kept.
 * @param {Record<string, unknown>|undefined} args
 */
export function screenshotArgs(args) {
  const a = args && typeof args === "object" ? { ...args } : {};
  if (typeof a.filePath === "string" && a.filePath) return a;
  if (a.format !== "webp") a.format = "jpeg";
  const ceiling = a.fullPage === true ? FULL_PAGE_QUALITY : VIEWPORT_QUALITY;
  const asked = Number(a.quality);
  a.quality = Number.isInteger(asked) && asked >= 1 && asked < ceiling ? asked : ceiling;
  return a;
}

/**
 * Replaces, in place, every image of a successful screenshot result that is over the budget with a text the
 * model can act on. Returns true when the result changed.
 * @param {{ content?: Array<{ type?: string, data?: unknown }> }|undefined} result
 * @param {{ fullPage?: boolean }} [args] - the arguments the call was forwarded with
 */
export function fitScreenshotForModel(result, args = {}) {
  const content = result?.content;
  if (!Array.isArray(content)) return false;
  let changed = false;
  for (let i = 0; i < content.length; i++) {
    const part = content[i];
    if (part?.type !== "image" || typeof part.data !== "string" || part.data.length <= MODEL_IMAGE_MAX_CHARS) continue;
    const kb = Math.round((part.data.length * 3) / 4 / 1024);
    const max = Math.round((MODEL_IMAGE_MAX_CHARS * 3) / 4 / 1024);
    content[i] = {
      type: "text",
      text: `The screenshot was ${kb} KB, more than the ${max} KB a picture can be to reach you, so it was left out `
        + (args.fullPage === true
          ? "and you did not see it. Take it again without fullPage (the viewport), or of one element with its uid from take_snapshot."
          : "and you did not see it. Take it again of one element with its uid from take_snapshot, or with a lower quality."),
    };
    changed = true;
  }
  return changed;
}
