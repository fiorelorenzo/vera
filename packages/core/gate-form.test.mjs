import { test } from "node:test";
import assert from "node:assert/strict";
import { askResolution, formForGate, formText, formWantsSecret, parseAskResolution, parsePlanResolution, planResolution, validAskData } from "./gate-form.mjs";

test("a plan is approved or refined with the person's words, and nothing else is a plan answer", () => {
  assert.deepEqual(parsePlanResolution(planResolution({ action: "approve" })), { action: "approve" });
  assert.deepEqual(parsePlanResolution(planResolution({ action: "refine", feedback: "  split step 2  " })), { action: "refine", feedback: "split step 2" });
  assert.equal(planResolution({ action: "refine", feedback: "   " }), null, "a refinement says what to change");
  assert.equal(planResolution({ action: "refine", feedback: "x".repeat(4001) }), null);
  assert.equal(planResolution({ action: "yes" }), null);
  assert.equal(parsePlanResolution("expired: nobody answered").action, "closed", "a gate the store closed is not an approval");
  assert.equal(parsePlanResolution('{"plan":"approve","x":1}').action, "approve");
  assert.equal(parsePlanResolution("approve").action, "closed", "plain words are not an approval: the shape is the contract");
});

test("an ask is submitted as text, numbers and lists of text, or dismissed", () => {
  const data = { store: "sqlite", days: 30, features: ["auth", "search"], note: "", n_plus_one: true, stale: false };
  assert.deepEqual(parseAskResolution(askResolution({ data })), { data });
  assert.deepEqual(parseAskResolution(askResolution({ cancel: true })).cancelled, true);
  assert.equal(askResolution({ data: { a: { nested: 1 } } }), null);
  assert.equal(askResolution({ data: ["a"] }), null);
  assert.equal(askResolution({ data: { a: Number.NaN } }), null);
  assert.equal(askResolution({ data: { a: "x".repeat(2001) } }), null);
  assert.equal(validAskData(Object.fromEntries(Array.from({ length: 41 }, (_, i) => [`f${i}`, "x"]))), false, "a form has a bounded number of fields");
  assert.equal(parseAskResolution("expired: the agent stopped waiting").cancelled, true);
});

test("a form's words are what a notification says: no markup, no script", () => {
  const html = '<form><p>Sessions live in memory &amp; are lost.</p><script>alert(1)</script><fieldset><legend>Store</legend><label><input type="radio" name="s" value="a"> SQLite</label></fieldset></form>';
  assert.equal(formText(html), "Sessions live in memory & are lost.\nStore\nSQLite");
});

test("a form that asks for a secret is refused, one that only mentions a word is not", () => {
  assert.match(formWantsSecret('<form><input type="password" name="x"></form>'), /password/);
  assert.match(formWantsSecret("<form><input type='text' name='api_key'></form>"), /api_key/);
  assert.match(formWantsSecret('<form><input name="otp" autocomplete="one-time-code"></form>'), /secret/);
  assert.equal(formWantsSecret('<form><label>Token budget? <input type="number" name="budget"></label></form>'), null);
  assert.equal(formWantsSecret('<form><input type="radio" name="store" value="redis"></form>'), null);
});

test("a form goes into a gate without the bytes of its pictures and drawings: the panel draws neither", () => {
  const html = `<form><p>Pick</p><img src="data:image/png;base64,${"A".repeat(5000)}" alt="shot"><svg width="9"><path d="M0 0"/></svg><img src="shots/a.png" alt="a"></form>`;
  const out = formForGate(html);
  assert.ok(out.length < 300);
  assert.match(out, /alt="shot"/);
  assert.match(out, /src="shots\/a.png"/, "an address that is not inline stays");
  assert.doesNotMatch(out, /base64|<path/);
});
