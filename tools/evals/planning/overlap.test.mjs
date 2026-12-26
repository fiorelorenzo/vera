// The part of the overlap comparison done in code (`src/services/planning/overlap.mjs`), over invented pairs: the old card
// of a pair must be among the candidates the model is then asked about, all of them on one board, among unrelated cards.
// The verdict itself is a model's, which a double cannot give: `judge` in the file is what a real one is held to.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { candidatesOf, indexBoard } from "../../../src/services/planning/overlap.mjs";

const { pairs } = JSON.parse(readFileSync(new URL("./overlap-pairs.json", import.meta.url), "utf8"));
const board = indexBoard(pairs.map(({ id, old }) => ({ key: id, state: "open", url: `https://tracker.example/${id}`, ...old })));
const found = pairs.map((pair) => {
  const candidates = candidatesOf(pair.new, board);
  return { ...pair, at: candidates.findIndex((each) => each.card.key === pair.id), candidates: candidates.length };
});

test("the invented pairs cover each kind, twenty of them", () => {
  assert.equal(pairs.length, 20);
  assert.equal(new Set(pairs.map((pair) => pair.id)).size, 20);
  assert.deepEqual([...new Set(pairs.map((pair) => pair.kind))].sort(), ["different", "italian", "same", "touches", "words"]);
});

test("code puts the card that is the same or touches among the candidates", (t) => {
  const due = found.filter((pair) => pair.judge === "same" || pair.judge === "touches");
  const missed = due.filter((pair) => pair.at === -1).map((pair) => pair.id);
  const asked = found.reduce((sum, pair) => sum + pair.candidates, 0);
  t.diagnostic(`recall ${due.length - missed.length}/${due.length}, first place ${due.filter((pair) => pair.at === 0).length}/${due.length}, ${(asked / pairs.length).toFixed(1)} candidates a card, missed: ${missed.join(" ") || "none"}`);
  assert.ok(missed.length <= 1, `missed ${missed.join(", ")}`);
});

test("unrelated work brings no card of its pair", () => {
  assert.deepEqual(found.filter((pair) => pair.kind === "different" && pair.at !== -1).map((pair) => pair.id), []);
});
