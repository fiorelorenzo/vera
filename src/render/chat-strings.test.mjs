import { test } from "node:test";
import assert from "node:assert/strict";
import { chatStrings, clipReadable, clipToBytes, plainPreview } from "./chat-strings.mjs";

test("resolves the tenant's language for the handoff closed/expired announcements", () => {
  const it = chatStrings("it-IT");
  assert.match(it.handoffClosed("personal", "granted"), /Handoff su `personal` chiuso: granted/);
  assert.match(it.handoffClosed("personal", null), /risposto/);
  assert.match(it.handoffExpired("personal"), /Handoff su `personal` scaduto/);
});

test("a handoff the person started from the panel expires without saying anyone stays blocked", () => {
  for (const locale of ["it-IT", "en"]) {
    const s = chatStrings(locale);
    const byPerson = s.handoffExpired("Personale", { byPerson: true });
    assert.match(byPerson, /Personale/);
    assert.doesNotMatch(byPerson, /bloccat|blocked|`/);
    // The wording for Vera and a worker is the one that names who is blocked, and is unchanged.
    assert.match(s.handoffExpired("personal"), /bloccato|blocked/);
    assert.equal(s.handoffExpired("personal"), s.handoffExpired("personal", { byPerson: false }));
  }
});

test("a handoff Vera asked for tells him to write, never that it resumes by itself", () => {
  for (const locale of ["it-IT", "en"]) {
    const s = chatStrings(locale);
    // A worker blocked on the handoff really does resume; Vera has no turn until he writes.
    assert.notEqual(s.handoffClosed("personal", "ok", true), s.handoffClosed("personal", "ok", false));
    assert.doesNotMatch(s.handoffClosed("personal", "ok", true), /Riprendo|Resuming/);
  }
});

test("falls back to English for a locale it does not carry, never throws", () => {
  assert.equal(chatStrings("fr-FR"), chatStrings("en"));
  assert.equal(chatStrings(undefined), chatStrings("en"));
  assert.equal(chatStrings("").handoffClosed("p", "ok"), chatStrings("en-GB").handoffClosed("p", "ok"));
});

test("reduces any BCP 47 tag to its primary subtag, case-insensitively", () => {
  assert.equal(chatStrings("IT-it").pushTitle, chatStrings("it").pushTitle);
  assert.equal(chatStrings("it").handoffClosed("p", "ok"), chatStrings("it-IT").handoffClosed("p", "ok"));
  assert.match(chatStrings("IT-it").handoffClosed("p", "ok"), /chiuso/);
});

test("clipReadable cuts at the last word boundary, never mid-word", () => {
  const long = "Usa le skill del repo per pubblicare di nuovo il post su Buffer";
  const clipped = clipReadable(long, 20);
  assert.ok(long.startsWith(clipped));
  assert.equal(clipped, "Usa le skill del");
  assert.ok(!clipped.endsWith(" "));
});

test("clipReadable keeps a word the limit lands exactly on the end of", () => {
  assert.equal(clipReadable("a rather long sentence here", 8), "a rather");
});

test("clipReadable breaks on any whitespace, not only a space", () => {
  assert.equal(clipReadable("first line\nsecond line is long", 20), "first line\nsecond");
});

test("clipReadable falls back to a hard cut when there is no whitespace before the limit", () => {
  assert.equal(clipReadable("supercalifragilisticexpialidocious", 10), "supercalif");
});

test("clipReadable returns the text unchanged when it fits, trimmed", () => {
  assert.equal(clipReadable("  fits fine  ", 50), "fits fine");
  assert.equal(clipReadable(null, 50), "");
});

test("clipToBytes leaves text that fits the budget untouched, whatever its length", () => {
  const report = "word ".repeat(2000).trim();
  assert.equal(clipToBytes(report, 100_000, "[...]"), report);
});

test("clipToBytes counts the JSON-encoded UTF-8 size, not the character count", () => {
  const accented = "è".repeat(100);
  assert.equal(clipToBytes(accented, 200), accented);
  assert.notEqual(clipToBytes(accented, 199), accented);
  const lines = "a\n".repeat(50).trim();
  assert.notEqual(clipToBytes(lines, 60), lines);
});

test("clipToBytes cut result plus marker fits the budget and ends on a whole word", () => {
  const text = "una frase abbastanza lunga da non entrare nel budget ".repeat(40);
  const budget = 300;
  const out = clipToBytes(text, budget, "[...]");
  assert.ok(Buffer.byteLength(JSON.stringify(out)) - 2 <= budget);
  assert.ok(out.endsWith(" [...]"));
  const body = out.slice(0, -" [...]".length);
  assert.ok(text.startsWith(body));
  assert.ok(/\s/.test(text[body.length]), "cut lands on a word boundary");
});

test("clipToBytes never splits a surrogate pair", () => {
  const out = clipToBytes("😀".repeat(50), 40);
  assert.ok(!/[\ud800-\udbff]$/.test(out));
  assert.ok(Buffer.byteLength(JSON.stringify(out)) - 2 <= 40);
});

test("plainPreview reduces a dispatch announcement to what the rendered message showed", () => {
  const md = "**ENG-458** completato dopo 12 min: `vera`: fix [the PR](https://github.com/x/y/pull/9)\n\n## Risultato\n- fixed `run_output` and **bold _nested_**\n- 2nd\n\n---\n| a | b |\n|---|---|\n| 1 | 2 |\n> quote";
  assert.equal(
    plainPreview(md),
    "ENG-458 completato dopo 12 min: vera: fix the PR\nRisultato\n• fixed run_output and bold nested\n• 2nd\na · b\n1 · 2\nquote",
  );
});

test("plainPreview leaves identifiers, arithmetic and escaped or fenced markup alone", () => {
  assert.equal(plainPreview("snake_case_name and run_id; 2 * 3 * 4"), "snake_case_name and run_id; 2 * 3 * 4");
  assert.equal(plainPreview("\\*literal\\* and <b>tag</b>"), "*literal* and tag");
  assert.equal(plainPreview("```js\nconst a = **x**;\n```\nafter"), "const a = **x**;\nafter");
});

test("plainPreview clips at a word with an ellipsis and never returns markdown syntax for a long body", () => {
  const out = plainPreview("**bold** ".repeat(80), 40);
  assert.ok(out.endsWith("…") && out.length <= 40);
  assert.ok(!out.includes("*"));
});

test("the sentence that announces a password request exists in both languages, with the same shape, and carries no link", () => {
  const en = chatStrings("en");
  const it = chatStrings("it");
  assert.equal(typeof en.secretAsk, "function");
  assert.equal(typeof it.secretAsk, "function");
  assert.equal(it.secretAsk.length, en.secretAsk.length);
  assert.equal(en.secretOptions, undefined, "the card has no option to tap: the password is typed in the app");
  assert.equal(en.secretForm, undefined, "there is no password form any more");
  for (const strings of [en, it]) {
    const line = strings.secretAsk("acme", "portal.client.example", "Login");
    assert.match(line, /portal\.client\.example/);
    assert.doesNotMatch(line, /https?:\/\//);
  }
  assert.notEqual(it.secretAsk("a", "b", "c"), en.secretAsk("a", "b", "c"));
  assert.equal(chatStrings("fr-FR").secretAsk("a", "b", "c"), en.secretAsk("a", "b", "c"), "a locale the table lacks falls back to English");
});

/** Every path in a phrasebook table, `a.b.c`, functions as leaves. */
function keyPaths(value, prefix = "") {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return [prefix];
  return Object.entries(value).flatMap(([k, v]) => keyPaths(v, prefix ? `${prefix}.${k}` : k));
}

test("the en and it phrasebooks carry exactly the same keys, at every depth", () => {
  const en = keyPaths(chatStrings("en")).sort();
  const it = keyPaths(chatStrings("it")).sort();
  assert.deepEqual(it, en);
  assert.ok(en.includes("routine.success") && en.includes("watch.failure.http"));
});

test("the routine and watch phrases differ by language and take the same arguments", () => {
  const en = chatStrings("en");
  const it = chatStrings("it");
  assert.equal(en.routine.success("Brief"), 'Scheduled run "Brief" is done.');
  assert.equal(it.routine.success("Brief"), 'L\'esecuzione pianificata "Brief" è completata.');
  assert.match(en.routine.failed("Brief", "boom."), /failed: boom\. I will not repeat/);
  assert.match(it.routine.failed("Brief", "boom."), /fallita: boom\. Non lo ripeto/);
  assert.match(it.routine.disabled("Brief", it.routine.reasons.too_many_failures), /disattivata perché è fallita troppe volte/);
  assert.match(it.watch.priceBelow(9, "10", "https://x.test/"), /prezzo di 9 \(sotto 10\)/);
  assert.match(en.watch.failure.http(503), /HTTP 503/);
  assert.match(it.watch.failure.http(503), /HTTP 503/);
  assert.notEqual(en.routine.from, it.routine.from);
});
