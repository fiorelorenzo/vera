import test from "node:test";
import assert from "node:assert/strict";
import { describeChange, nameOf, subjectFor } from "./text.mjs";

test("a field's label is part of the subject's sentence: lower case after the verb, never capitalised mid-sentence", () => {
  assert.equal(subjectFor(["roles[0].grants"], "it"), "Modifica capacità del prodotto");
  assert.equal(subjectFor(["access.member.grants"], "it"), "Modifica capacità del prodotto");
  assert.equal(subjectFor(["roles[0].grants"], "en"), "Change product capabilities");
  assert.equal(subjectFor(["features.browserPanel"], "it"), "Modifica pannello del browser");
  assert.equal(subjectFor(["welcome", "footer"], "it"), "Modifica 2 impostazioni");
});

test("an acronym stays as it is written, and a path that is no field (a file) is not changed", () => {
  assert.equal(nameOf("servers[0].transport.url", "it"), "URL");
  assert.equal(subjectFor(["servers[0].transport.url"], "it"), "Modifica URL");
  assert.equal(nameOf("prompts/voice/Chat.md", "it"), "prompts/voice/Chat.md");
});

test("a recorded change is described in either language from its fields, whatever its subject says", () => {
  const change = { kind: "change", subject: "Update the voices", fields: ["features.browserPanel"] };
  assert.equal(describeChange(change, "it"), "Modifica pannello del browser");
  assert.equal(describeChange(change, "en"), "Change browser panel");
  assert.equal(describeChange({ kind: "undo", subject: "x", fields: ["features.browserPanel"] }, "it"), "Annulla: Modifica pannello del browser");
  assert.equal(describeChange({ kind: "import", subject: "x", fields: [] }, "it"), "Importato da un file");
  assert.equal(describeChange({ kind: "change", subject: "Update the voices", fields: [] }, "it"), null, "no fields kept: the subject stands");
  assert.equal(describeChange({ kind: "outside", subject: "x", fields: ["a"] }, "it"), null);
});
