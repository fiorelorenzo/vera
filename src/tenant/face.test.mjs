// Flat, like every test of this package: the source it exercises is `brand/face.mjs`.
import { test } from "node:test";
import assert from "node:assert/strict";
import { FACE_EXPRESSIONS, FACE_GEOMETRY, renderFaceSvg } from "../render/brand/face.mjs";
import { CHARACTERS, CHARACTER_ACCESSORIES, CHARACTER_COLORS, FACE_STYLES } from "./characters.mjs";

const PALETTE = {
  graphite: {
    fg: "#1f2328",
    bg: "#eaeef2",
    ring: "#1f2328",
    dark: { fg: "#e6edf3", bg: "#2d333b", ring: "#e6edf3" },
  },
  accent: {
    fg: "#0969da",
    bg: "#ddf4ff",
    ring: "#0969da",
    dark: { fg: "#58a6ff", bg: "#0c2d6b", ring: "#58a6ff" },
  },
};

const HEXES = (svg) => [...svg.matchAll(/#[0-9a-fA-F]{6}\b/g)].map((m) => m[0].toLowerCase());

test("every expression is drawn as a still on the 64 grid, from its own parts", () => {
  assert.equal(FACE_EXPRESSIONS.length, 9);
  for (const expression of FACE_EXPRESSIONS) {
    const svg = renderFaceSvg(PALETTE, "graphite", { expression });
    assert.match(svg, /viewBox="0 0 64 64"/, expression);
    // The mouth is the open check, always: one open stroke of the mouth set.
    assert.ok(Object.values(FACE_GEOMETRY.mouths).some(({ d }) => svg.includes(`d="${d}"`)), `${expression}: the check mouth`);
    const parts = FACE_GEOMETRY.expressions[expression];
    assert.equal((svg.match(/<circle [^>]*fill="#1f2328"\/>/g) ?? []).length, parts.eyes === "open" ? 2 : 0, `${expression}: open eyes are two discs, a closed eye is a stroke`);
  }
});

test("the expressions differ from one another where the design says they do", () => {
  const svgs = Object.fromEntries(FACE_EXPRESSIONS.map((expression) => [expression, renderFaceSvg(PALETTE, "graphite", { expression })]));
  // Brows appear only for waiting (lifted) and sorry (slanted).
  const brows = (expression) => Object.values(FACE_GEOMETRY.brows).filter(({ left }) => svgs[expression].includes(`d="${left}"`)).length;
  assert.deepEqual(FACE_EXPRESSIONS.filter((expression) => brows(expression) > 0), ["waiting", "sorry"]);
  // What stands beside the face: a gear while working, a panel while browsing, a z while asleep.
  assert.match(svgs.working, /stroke-dasharray="1\.7 2\.15"/);
  assert.match(svgs.browsing, /<rect x="55" y="20" width="5" height="24"/);
  assert.match(svgs.asleep, /M47\.5 17 h5 l-5 6 h5/);
  for (const plain of ["idle", "listening", "thinking", "waiting", "done", "sorry"]) {
    assert.doesNotMatch(svgs[plain], /stroke-dasharray|<rect x="55"|M47\.5 17/, `${plain} shows nothing beside it`);
  }
  // Done and asleep close the eyes; the rest keep them open.
  assert.match(svgs.done, /M19\.91 25\.34 Q24 17\.93 28\.09 25\.34/);
  assert.match(svgs.asleep, /M19\.98 22\.41 Q24 26\.32 28\.02 22\.41/);
  // The still of a looking-around expression holds the pose the live movement is centred on, which an idle face does not.
  assert.match(svgs.browsing, /transform="translate\(3\.5 0\)"/);
  assert.doesNotMatch(svgs.idle, /transform=/);
});

test("the face wears the palette's colours, light or dark, and no hex of its own", () => {
  for (const [hue, entry] of Object.entries(PALETTE)) {
    for (const expression of FACE_EXPRESSIONS) {
      const light = renderFaceSvg(PALETTE, hue, { expression });
      const dark = renderFaceSvg(PALETTE, hue, { expression, theme: "dark" });
      assert.ok(HEXES(light).every((hex) => [entry.fg, entry.bg, entry.ring].includes(hex)), `${hue}/${expression} light`);
      assert.ok(HEXES(dark).every((hex) => [entry.dark.fg, entry.dark.bg, entry.dark.ring].includes(hex)), `${hue}/${expression} dark`);
      assert.ok(light.includes(`fill="${entry.bg}"`) && dark.includes(`fill="${entry.dark.bg}"`), "the tile is the hue's own surface");
    }
  }
});

test("an unknown hue or expression is refused, naming what exists", () => {
  assert.throws(() => renderFaceSvg(PALETTE, "nope"), /unknown hue "nope"/);
  assert.throws(() => renderFaceSvg(PALETTE, "graphite", { expression: "dancing" }), /unknown expression "dancing" \(have: idle, listening/);
});

test("on a disc the face and what stands beside it stay inside the circle LibreChat crops an avatar to", () => {
  const { disc } = FACE_GEOMETRY;
  const inside = (x, y, margin = 0) => Math.hypot(x - disc.cx, y - disc.cy) + margin <= disc.r - disc.ring / 2;
  // The furthest points of every expression's own parts (every number pair of a path, control points included, so the check is
  // conservative), moved by the pose the still rests in.
  const pairs = (d) => [...d.matchAll(/(-?[\d.]+) (-?[\d.]+)/g)].map(([, x, y]) => [Number(x), Number(y)]);
  for (const expression of FACE_EXPRESSIONS) {
    const svg = renderFaceSvg(PALETTE, "graphite", { expression, shape: "disc" });
    assert.match(svg, /<circle cx="32" cy="32" r="29\.25"/, expression);
    const parts = FACE_GEOMETRY.expressions[expression];
    const { eyes, brows, mouths } = FACE_GEOMETRY;
    const [fx, fy] = parts.pose.face;
    const [ex, ey] = parts.pose.eyes;
    const open = parts.eyes === "open";
    const shift = ([x, y], [dx, dy]) => [x + dx, y + dy];
    const stroked = (d, [dx, dy]) => pairs(d).map((point) => shift(point, [dx, dy]));
    const faceMove = [fx, fy];
    const eyeMove = [ex + fx, ey + fy];
    const marks = [
      // [point, how far past it the drawing reaches]
      ...(open ? [eyes.open.left, eyes.open.right].map((c) => [shift(c, eyeMove), eyes.open.r]) : [...stroked(eyes[parts.eyes].left, eyeMove), ...stroked(eyes[parts.eyes].right, eyeMove)].map((c) => [c, 0])),
      ...(parts.brows ? [...stroked(brows[parts.brows].left, faceMove), ...stroked(brows[parts.brows].right, faceMove)].map((c) => [c, 0]) : []),
      ...stroked(mouths[parts.mouth].d, faceMove).map((c) => [c, 0]),
    ];
    for (const [[x, y], reach] of marks) assert.ok(inside(x, y, reach), `${expression}: a point of the face at ${x},${y} is outside the disc`);
  }
  // The extras are checked on their drawn extremes after the disc move (a gear's outer ring, a panel's far corner, the z's ends).
  const move = (transform, x, y) => {
    const t = /translate\(([-\d.]+) ([-\d.]+)\)(?: scale\(([\d.]+)\))?/.exec(transform);
    const scale = Number(t[3] ?? 1);
    return [x * scale + Number(t[1]), y * scale + Number(t[2])];
  };
  const { extras } = FACE_GEOMETRY;
  const [gx, gy] = extras.gear.origin;
  for (const [dx, dy] of [[4.9, 0], [-4.9, 0], [0, 4.9], [0, -4.9]]) {
    const [x, y] = move(extras.gear.disc, gx + dx, gy + dy);
    assert.ok(inside(x, y, 0.9), `the gear's ring reaches ${x},${y}`);
  }
  const { rect } = extras.panel;
  for (const [x0, y0] of [[rect.x, rect.y], [rect.x + rect.w, rect.y], [rect.x, rect.y + rect.h], [rect.x + rect.w, rect.y + rect.h]]) {
    const [x, y] = move(extras.panel.disc, x0, y0);
    assert.ok(inside(x, y, 0.7), `the panel's corner reaches ${x},${y}`);
  }
  for (const [name, points] of [["zz", [[47.5, 17], [52.5, 17], [47.5, 23], [52.5, 23]]], ["zz2", [[55, 8.5], [58.4, 8.5], [55, 12.5], [58.4, 12.5]]]]) {
    for (const [x0, y0] of points) {
      const [x, y] = move(extras[name].disc, x0, y0);
      assert.ok(inside(x, y, 0.85), `${name} reaches ${x},${y}`);
    }
  }
});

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
