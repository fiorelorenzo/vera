import { test } from "node:test";
import assert from "node:assert/strict";
import { MODEL_IMAGE_MAX_CHARS, screenshotArgs, fitScreenshotForModel } from "./model-screenshot.mjs";

test("screenshotArgs: JPEG at a bounded quality, a lower asked quality and WebP kept, a file save untouched", () => {
  assert.deepEqual(screenshotArgs(undefined), { format: "jpeg", quality: 75 });
  assert.deepEqual(screenshotArgs({ pageId: 3, format: "png", quality: 100 }), { pageId: 3, format: "jpeg", quality: 75 });
  assert.deepEqual(screenshotArgs({ fullPage: true }), { fullPage: true, format: "jpeg", quality: 50 });
  assert.deepEqual(screenshotArgs({ quality: 30 }), { format: "jpeg", quality: 30 });
  assert.deepEqual(screenshotArgs({ quality: 0 }), { format: "jpeg", quality: 75 });
  assert.deepEqual(screenshotArgs({ format: "webp" }), { format: "webp", quality: 75 });
  assert.deepEqual(screenshotArgs({ filePath: "/tmp/x.png", format: "png" }), { filePath: "/tmp/x.png", format: "png" });
});

test("fitScreenshotForModel: only an image over the budget is replaced, by a sentence that says what to do", () => {
  const fits = { content: [{ type: "text", text: "Took a screenshot" }, { type: "image", data: "A".repeat(MODEL_IMAGE_MAX_CHARS), mimeType: "image/jpeg" }] };
  assert.equal(fitScreenshotForModel(fits), false);
  assert.equal(fits.content[1].type, "image");

  const over = { content: [{ type: "text", text: "Took a screenshot" }, { type: "image", data: "A".repeat(MODEL_IMAGE_MAX_CHARS + 1), mimeType: "image/jpeg" }] };
  assert.equal(fitScreenshotForModel(over, { fullPage: true }), true);
  assert.equal(over.content[0].text, "Took a screenshot");
  assert.equal(over.content[1].type, "text");
  assert.match(over.content[1].text, /without fullPage/);
  assert.equal(fitScreenshotForModel({}), false);
});
