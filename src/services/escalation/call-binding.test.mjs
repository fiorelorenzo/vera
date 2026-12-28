// The equivalence hash and the two tables behind it.
import { test } from "node:test";
import assert from "node:assert/strict";
import { callHash, createCallBinding } from "./call-binding.mjs";

const bank = "https://bank.example.test";
const hash = (tool, args, origin = bank) => callHash({ tool, args, origin });

test("a reworded label, a different case or an added stopword is the same action", () => {
  const a = hash("fill", { uid: "1_7", value: "Delete the repository" });
  assert.equal(hash("fill", { uid: "1_7", value: "delete repository!" }), a);
  assert.equal(hash("fill", { uid: "1_7", value: "  REPOSITORY, delete  " }), a);
  assert.equal(hash("fill", { value: "Delete the repository", uid: "1_7" }), a, "key order is not identity");
});

test("an approval's hash keeps the uid whole: an element drawn again is another element, whatever its second half", () => {
  const exact = (uid) => callHash({ tool: "click", args: { uid }, origin: "https://example.test", exact: true });
  assert.notEqual(exact("3_4"), exact("1_4"));
  assert.equal(exact("1_4"), exact("1_4"));
});

test("a click retried after a read-only snapshot renumbered its uid is the same click", () => {
  const first = hash("click", { uid: "1_4" });
  assert.equal(hash("click", { uid: "2_4" }), first, "the snapshot prefix of a uid is not identity");
  assert.notEqual(hash("click", { uid: "2_5" }), first, "another node is another click");
});

test("an argument that only tunes the tool does not make a new action", () => {
  const base = hash("click", { uid: "1_4" });
  assert.equal(hash("click", { uid: "1_4", includeSnapshot: true }), base);
  assert.equal(hash("click", { uid: "1_4", dblClick: false, timeout: 5000 }), base);
  assert.equal(hash("fill_form", { elements: [{ uid: "1_1", value: "x" }], includeSnapshot: true }), hash("fill_form", { elements: [{ uid: "3_1", value: "x" }] }));
});

test("accents and Italian articles do not make a new action", () => {
  assert.equal(hash("fill", { uid: "2", value: "Elimina il profilo" }), hash("fill", { uid: "2", value: "elimina profilo" }));
  assert.equal(hash("fill", { uid: "2", value: "Più tardi" }), hash("fill", { uid: "2", value: "piu tardi" }));
});

test("a different tool, element, site or word is a different action", () => {
  const base = hash("fill", { uid: "1_7", value: "delete repository" });
  assert.notEqual(hash("click", { uid: "1_7", value: "delete repository" }), base);
  assert.notEqual(hash("fill", { uid: "1_8", value: "delete repository" }), base);
  assert.notEqual(hash("fill", { uid: "1_7", value: "delete branch" }), base);
  assert.notEqual(hash("fill", { uid: "1_7", value: "delete repository" }, "https://other.example.test"), base);
});

test("non-Latin text keeps its identity", () => {
  assert.notEqual(hash("fill", { uid: "1", value: "оплатить заказ" }), hash("fill", { uid: "1", value: "удалить аккаунт" }));
  assert.notEqual(hash("fill", { uid: "1", value: "支払う" }), hash("fill", { uid: "1", value: "削除する" }));
});

test("a script keeps its token order and its single-letter names", () => {
  assert.notEqual(
    hash("evaluate_script", { function: "() => send(to, amount)" }),
    hash("evaluate_script", { function: "() => send(amount, to)" }),
  );
  assert.notEqual(hash("evaluate_script", { function: "() => a.click()" }), hash("evaluate_script", { function: "() => e.click()" }));
});

test("a navigation keeps its query but not its fragment or trackers", () => {
  const a = hash("navigate_page", { url: "https://bank.example.test/transfer?to=a&amt=1" }, "");
  assert.equal(hash("navigate_page", { url: "https://bank.example.test/transfer/?amt=1&to=a&utm_source=x#top" }, "https://elsewhere.test"), a, "the page it starts from is not part of a navigation");
  assert.notEqual(hash("navigate_page", { url: "https://bank.example.test/transfer?to=b&amt=99999" }, ""), a);
  assert.notEqual(hash("navigate_page", { url: "https://bank.example.test/refunds" }, ""), a);
});

test("numbers are identity: moving 10 is not moving 1000", () => {
  assert.notEqual(hash("evaluate_script", { amount: 10 }), hash("evaluate_script", { amount: 1000 }));
});

test("a decline blocks its hash for the window and then lets go", () => {
  let t = 1_000;
  const b = createCallBinding({ now: () => t, declineMs: 60_000 });
  const h = hash("click", { uid: "1_9" });
  assert.equal(b.declined(h), null);
  b.recordDecline(h, { tool: "click", class: "deletion" });
  assert.equal(b.declined(h)?.class, "deletion");
  assert.equal(b.declined(hash("click", { uid: "1_10" })), null, "another call is not blocked");
  t += 59_999;
  assert.ok(b.declined(h));
  t += 2;
  assert.equal(b.declined(h), null);
});

test("a later yes for the same class and site lifts an earlier decline, and only that one", () => {
  const b = createCallBinding();
  const mine = hash("click", { uid: "1_9" });
  const other = hash("click", { uid: "1_3" });
  b.recordDecline(mine, { key: "refund@https://x" });
  b.recordDecline(other, { key: "deletion@https://x" });
  b.recordApproval(hash("click", { uid: "1_11" }), { key: "refund@https://x" });
  assert.equal(b.declined(mine), null);
  assert.ok(b.declined(other));
});

test("an approval is one-shot: bound to its call, used up by the first match, and expires", () => {
  let t = 0;
  const b = createCallBinding({ now: () => t, approvalMs: 1000 });
  const yes = hash("click", { uid: "1_9" });
  b.recordApproval(yes, { rules: ["class:refund", "risky:billing-paths"] });
  assert.deepEqual(b.approval(yes, ["class:refund"]), { valid: true }, "looking does not use it up");
  assert.equal(b.approval(hash("click", { uid: "1_10" }), ["class:refund"]).why, "none", "another call has none");
  assert.deepEqual(b.consumeApproval(yes, ["class:refund", "risky:billing-paths"]), { valid: true });
  assert.equal(b.consumeApproval(yes, ["class:refund"]).why, "none", "the second call asks again");
  b.recordApproval(yes, { rules: ["class:refund"] });
  t = 1001;
  assert.equal(b.consumeApproval(yes, ["class:refund"]).why, "expired");
});

test("an approval for one class does not cover a call that also matches another, and is dropped", () => {
  const b = createCallBinding({ approvalMs: 60_000 });
  const yes = hash("click", { uid: "1_9" });
  b.recordApproval(yes, { rules: ["class:sendOnBehalf"] });
  const got = b.consumeApproval(yes, ["class:sendOnBehalf", "class:purchase"]);
  assert.deepEqual(got, { valid: false, why: "wider", added: ["class:purchase"] });
  assert.equal(b.consumeApproval(yes, ["class:sendOnBehalf"]).why, "none", "the stale approval was dropped, not kept for the next call");
});

test("a reload, back or forward has no target of its own, so a decline on one site does not block it on another", () => {
  assert.notEqual(hash("navigate_page", { type: "reload" }, "https://bank-a.test"), hash("navigate_page", { type: "reload" }, "https://dashboard.stripe.com"));
  assert.equal(hash("navigate_page", { type: "reload" }, "https://bank-a.test"), hash("navigate_page", { type: "reload" }, "https://BANK-A.test"));
});

test("values that differ only in separators, marks or punctuation stay different", () => {
  assert.notEqual(hash("fill", { uid: "1", value: "1.5" }), hash("fill", { uid: "1", value: "5.1" }));
  assert.notEqual(hash("fill", { uid: "1", value: "10,10" }), hash("fill", { uid: "1", value: "10" }));
  assert.notEqual(hash("fill", { uid: "1", value: "ば" }), hash("fill", { uid: "1", value: "は" }));
  assert.notEqual(hash("fill", { uid: "1", value: "कि" }), hash("fill", { uid: "1", value: "क" }));
  assert.notEqual(hash("fill", { uid: "1", value: "!!!" }), hash("fill", { uid: "1", value: "?" }));
  assert.equal(hash("fill", { uid: "1", value: "Più tardi." }), hash("fill", { uid: "1", value: "piu tardi" }), "Latin accents and a sentence full stop still fold");
});
