import { test } from "node:test";
import assert from "node:assert/strict";
import { chatStrings } from "./chat-strings.mjs";
import { checkClientLocales, checkPhrasebooks, checkVoiceWords, flattenKeys } from "./i18n-parity.mjs";

test("a client key in en and not in it is named; plural forms one side lacks are not a loss", () => {
  const en = { a: "A", b: "B", n_one: "1", n_other: "many" };
  assert.deepEqual(checkClientLocales(en, { a: "A", n_one: "1", n_many: "m", n_other: "o" }), [
    'client locale: "b" is in en and not in it',
  ]);
  assert.deepEqual(checkClientLocales({ n_one: "1", n_other: "many" }, { n_one: "1", n_many: "m", n_other: "o" }), []);
  assert.equal(checkClientLocales({ n_one: "1", n_other: "many" }, {}).length, 2);
});

test("a lone key that merely ends in _other is not a plural family and stays exact", () => {
  const en = { tag_other: "Other" };
  assert.deepEqual(checkClientLocales(en, { tag_one: "x", tag_many: "y" }), ['client locale: "tag_other" is in en and not in it']);
});

test("a phrase that is a list in one table and a string in the other fails", () => {
  assert.deepEqual(checkPhrasebooks({ opts: ["Cancel"] }, { opts: "Annulla" }), ['phrasebook: "opts" is array in en and string in it']);
});

test("a phrasebook table lacking a nested key the other has fails in both directions", () => {
  const en = { a: "A", form: { title: "T", cancel: "C" } };
  assert.deepEqual(flattenKeys(en), ["a", "form.title", "form.cancel"]);
  assert.deepEqual(checkPhrasebooks(en, { a: "A", form: { title: "T" } }), ['phrasebook: "form.cancel" is in the en table and not in it']);
  assert.deepEqual(checkPhrasebooks({ a: "A" }, { a: "A", extra: () => "" }), ['phrasebook: "extra" is in the it table and not in en']);
  assert.equal(checkPhrasebooks(en, en).length, 1, "a table compared with itself means the it table was never found");
});

test("the real phrasebook tables carry the same keys", () => {
  assert.deepEqual(checkPhrasebooks(chatStrings("en"), chatStrings("it")), []);
});

test("a value that says voice where people read agent is named; speech and entries are allowed by key", () => {
  const found = checkVoiceWords({ com_a: "Choose a voice", com_b: "Voice {{voice}}", com_c: "Choose {{voices}}", com_nav_voice_select: "Voice" }, "en");
  assert.equal(found.length, 2);
  assert.match(found[0], /"com_a"/);
  assert.match(found[1], /"com_b"/);
  assert.equal(checkVoiceWords({ com_a: "Scegli le voci" }, "it").length, 1);
});
