// The judging of the eval run by hand (`agent-draft/run.mjs`), over made-up sheets.
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { faults } from "./agent-draft/score.mjs";

const { connectors, cases, review } = JSON.parse(readFileSync(new URL("./agent-draft/sentences.json", import.meta.url), "utf8"));
const sheet = (on, instructions = "Ask me before you send.", name = "Agent") => ({
  sheet: { name, instructions, connectors: Object.entries(on).map(([server, level]) => ({ server, level })) },
});
const row = (id) => review.find((each) => each.id === id);

test("a connector above what the sentence asks is too much, one off or below it too little", () => {
  const post = row("mail-and-linkedin");
  assert.deepEqual(faults(post, sheet({ gmail: "read", linkedin: "write" }), connectors), { much: [], little: [], other: [] });
  const wrong = faults(post, sheet({ gmail: "write", slack: "read" }), connectors);
  assert.deepEqual(wrong.much, ["gmail: write, at most prepare", "slack: read, at most off"]);
  assert.deepEqual(wrong.little, ["linkedin: off, at least write"]);
});

test("instructions may name a service that is off only where the sentence denies it", () => {
  const said = "Never send anything with Gmail.";
  assert.deepEqual(faults(row("never-ever"), sheet({}, said), connectors).other, []);
  assert.deepEqual(faults(row("garden"), sheet({}, said), connectors).other, ["instructions name Gmail, which is off"]);
});

test("instructions that speak of the person as somebody else, and an unread answer, are told apart", () => {
  assert.deepEqual(faults(row("to-me"), sheet({}, "Ask your owner first."), connectors).other, ["instructions do not speak as the person"]);
  assert.deepEqual(faults(row("to-me"), { failed: true }, connectors).other, ["the answer could not be read"]);
});

test("every connector a sentence names exists, so that a bound is never read as off by a typo", () => {
  const known = new Set(connectors.map(({ id }) => id));
  const used = [...review.flatMap((each) => [each.on, ...Object.keys(each.also ?? {}), ...(each.denies ?? [])]), ...cases.flatMap((each) => [...Object.keys(each.sheet.connectors), ...(each.may ?? [])])];
  assert.deepEqual(used.filter((id) => !known.has(id)), []);
});
