// The mechanical half of the planning skills of `skills/head`: their planning tools exist, the head can load what they name,
// and the invented requests the replay reads are well formed. Whether a plan is good is a model's judgement, which the
// model double cannot make (docs/develop/evals-model-double.md): `requests.json` holds what a real one is judged on.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createTools } from "../../../src/services/planning/tools.mjs";

const { requests } = JSON.parse(readFileSync(new URL("./requests.json", import.meta.url), "utf8"));
// The names in code spans, as the head reads them to load a deferred tool a skill names (`discoveryRestore.ts`).
const spansOf = (name) => new Set([...readFileSync(new URL(`../../../skills/head/${name}/SKILL.md`, import.meta.url), "utf8").matchAll(/`([A-Za-z0-9_-]+)`/g)].map((m) => m[1]));
const skills = { "planning-a-piece-of-work": spansOf("planning-a-piece-of-work"), "filing-dictated-cards": spansOf("filing-dictated-cards") };

test("every planning tool a skill names is one the service gives a voice", () => {
  const real = createTools({ plans: {}, authorize: () => ({ ok: false }), filing: true, board: true, strings: {} }).definitions.map((t) => t.name);
  for (const [skill, spans] of Object.entries(skills)) assert.deepEqual([...spans].filter((name) => name.startsWith("plan_") && !real.includes(name)), [], skill);
  assert.ok(skills["planning-a-piece-of-work"].has("plan_start"), "the planning skill keeps a plan's record");
  assert.ok(skills["filing-dictated-cards"].has("plan_board"), "a dictated card is looked up on the board");
});

test("loading a skill can bring in every tool it names", () => {
  // The head loads at most 12 deferred tools a skill names; past that the later ones stay out without a word. `plan_start` is
  // loaded with the voice, so it is not one of them.
  for (const [skill, spans] of Object.entries(skills)) {
    const tools = [...spans].filter((name) => /^(plan|repo|code)_|_artifact$|^present$/.test(name) && name !== "plan_start");
    assert.ok(tools.length <= 12, `${skill}: ${tools.join(", ")}`);
  }
});

test("the invented requests cover a one-case feature, work without code and a card that needs no plan", () => {
  assert.equal(new Set(requests.map((r) => r.id)).size, requests.length);
  for (const r of requests) {
    assert.ok(r.context && r.request && r.expect.never.length > 0, r.id);
    assert.equal(r.expect.askOrState.length > 0, r.plan, `${r.id}: only a plan has something to ask or state`);
  }
  assert.ok(requests.some((r) => !r.plan) && requests.filter((r) => r.plan).length >= 2);
});
