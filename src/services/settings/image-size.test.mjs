// LOR-688: the size of a picture is read from its own header, for the three raster types the head accepts.
import test from "node:test";
import assert from "node:assert/strict";
import { MAX_IMAGE_SIDE, MIN_IMAGE_SIDE, imageSize } from "./image-size.mjs";
import { jpeg, png, webp } from "./image-fixtures.mjs";

test("PNG, JPEG and WebP of every kind report the size they declare", () => {
  assert.deepEqual(imageSize(png(512, 300), "png"), { width: 512, height: 300 });
  assert.deepEqual(imageSize(jpeg(640, 480), "jpg"), { width: 640, height: 480 });
  assert.deepEqual(imageSize(jpeg(64, 4096), "jpeg"), { width: 64, height: 4096 });
  for (const kind of ["VP8 ", "VP8L", "VP8X"]) assert.deepEqual(imageSize(webp(kind, 200, 128), "webp"), { width: 200, height: 128 }, kind);
});

test("what cannot be measured is null, never a guess or an exception", () => {
  assert.equal(imageSize(Buffer.from("not an image at all, just text"), "png"), null);
  assert.equal(imageSize(Buffer.alloc(3), "jpg"), null);
  assert.equal(imageSize(Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0xff, 0xff, 0x00]), "jpeg"), null);
  assert.equal(imageSize(Buffer.alloc(12), "webp"), null);
  assert.equal(imageSize(png(10, 10), "gif"), null);
});

test("the limits are what the head tells the person", () => {
  assert.equal(MIN_IMAGE_SIDE, 64);
  assert.equal(MAX_IMAGE_SIDE, 4096);
});
