import { test } from "node:test";
import assert from "node:assert/strict";
import { checkContent, resolutionOf, schemaOfGate } from "./question.mjs";

test("a gate's options are the only answers, and a gate with none takes a line of text", () => {
  const chosen = schemaOfGate({ options: ["merge", "wait"] });
  assert.equal(checkContent(chosen, { answer: "merge" }), null);
  assert.match(checkContent(chosen, { answer: "delete it" }), /one of its options/);
  assert.match(checkContent(chosen, {}), /lacks/);
  assert.match(checkContent(chosen, { answer: "merge", note: "x" }), /asks no "note"/);
  const open = schemaOfGate({ options: [] });
  assert.equal(checkContent(open, { answer: "the second" }), null);
  assert.match(checkContent(open, { answer: "" }), /some text/);
  assert.match(checkContent(open, { answer: "x".repeat(2001) }), /at most 2000/);
});

test("the elicitation types are each checked", () => {
  const schema = {
    type: "object",
    properties: {
      count: { type: "integer", minimum: 1, maximum: 3 },
      sure: { type: "boolean" },
      days: { type: "array", items: { anyOf: [{ const: "mon", title: "Monday" }, { const: "tue", title: "Tuesday" }] } },
    },
  };
  assert.equal(checkContent(schema, { count: 2, sure: false, days: ["mon"] }), null);
  assert.match(checkContent(schema, { count: 1.5 }), /whole number/);
  assert.match(checkContent(schema, { count: 4 }), /out of range/);
  assert.match(checkContent(schema, { sure: "yes" }), /yes or no/);
  assert.match(checkContent(schema, { days: ["sun"] }), /some of its choices/);
});

test("a reader of the resolution gets the chosen words", () => {
  assert.equal(resolutionOf({ action: "accept", content: { answer: "merge" } }), "merge");
  assert.equal(resolutionOf({ action: "decline" }), "declined");
  assert.equal(resolutionOf({ action: "accept", content: { a: 1, b: true } }), '{"a":1,"b":true}');
});
