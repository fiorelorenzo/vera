// Flat, like every test of this package: the source it exercises is `characters.mjs` against the head's copy of its ids.
import { test } from "node:test";
import assert from "node:assert/strict";
import { CHARACTERS, CHARACTER_ACCESSORIES, CHARACTER_COLORS, FACE_STYLES } from "./characters.mjs";

// The head cannot import `characters.mjs` (the fork builds from its own directory), so it lists the same ids for itself. An id the
// loader accepts and the head does not draw would leave a voice without its face.
test("the head draws exactly the faces, styles, colours and accessories a tenant file may name", async () => {
  const head = await import("../../apps/librechat/client/src/components/Face/ids.js");
  const { CHARACTERS: drawn } = await import("../../apps/librechat/client/src/components/Face/rig/characters.js");
  const byKind = (kind) => CHARACTERS.filter((character) => character.kind === kind).map(({ id }) => id);

  assert.deepEqual([head.WOMEN, head.MEN, head.CREATURES], [byKind("woman"), byKind("man"), byKind("creature")]);
  assert.deepEqual(
    Object.entries(drawn).map(([id, { kind }]) => `${id} ${kind}`).sort(),
    CHARACTERS.map(({ id, kind }) => `${id} ${kind}`).sort(),
  );
  assert.deepEqual(head.FACE_STYLES, [...FACE_STYLES]);
  assert.deepEqual(head.FACE_COLORS, [...CHARACTER_COLORS]);
  assert.deepEqual(head.FACE_ACCESSORIES, [...CHARACTER_ACCESSORIES]);
});
