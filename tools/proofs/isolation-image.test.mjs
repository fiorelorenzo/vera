import { test } from "node:test";
import assert from "node:assert/strict";
import { DIND_DIGEST, DIND_IMAGE, digestsOf, needsPull } from "./isolation-image.mjs";

test("the image is pinned by tag and digest", () => {
  assert.match(DIND_IMAGE, /^docker:[\w.-]+@sha256:[0-9a-f]{64}$/);
});

test("the registry is asked only when the pinned digest is not here", () => {
  assert.equal(needsPull(JSON.stringify([`docker@${DIND_DIGEST}`])), false);
  assert.equal(needsPull(JSON.stringify(["docker@sha256:" + "0".repeat(64)])), true, "another build of the tag is not the pinned one");
  assert.equal(needsPull("[]"), true);
  assert.equal(needsPull(""), true, "no such image");
  assert.deepEqual(digestsOf("null"), []);
});
