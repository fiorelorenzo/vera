// LOR-1143: a report is never replaced by, or prefixed with, what a model says about translating it. Two live notices lost their answer to "Nota: il messaggio sopra contiene già la risposta".
import { test } from "node:test";
import assert from "node:assert/strict";
import { isAlreadyIn, translationSystemPrompt, usableTranslation } from "./translation.mjs";

const ITALIAN = "L'ultima versione stabile di LibreChat è la v0.8.9, pubblicata il 17 novembre 2026. È arrivata dopo la release candidate del mese precedente e non è una pre-release.";
const ENGLISH = "The latest stable version of omp is v19.4.1, released on 2 December. It is not a pre-release and it follows the previous one by a week, with a fix for the RPC mode.";

test("a report already in the target language is recognised, and an English one is not", () => {
  assert.equal(isAlreadyIn("it", ITALIAN), true);
  assert.equal(isAlreadyIn("it", ENGLISH), false);
});

test("a remark in place of, or in front of, a translation is not a translation", () => {
  assert.equal(usableTranslation(ENGLISH, "Nota: il messaggio sopra contiene già la risposta in italiano, quindi non la ripeto."), false);
  assert.equal(usableTranslation(ENGLISH, `Ho già la traduzione: il testo è già in italiano, quindi lo restituisco così com'è.\n\n${ITALIAN}`), false);
});

test("the prompt forbids any commentary", () => {
  assert.match(translationSystemPrompt("it"), /no commentary, no note, no preface/);
});

test("a translation far shorter than its text is a model that dropped it", () => {
  assert.equal(usableTranslation(ENGLISH, "Ecco."), false);
  assert.equal(usableTranslation(ENGLISH, ITALIAN), true);
  assert.equal(usableTranslation(ENGLISH, ""), false);
});
