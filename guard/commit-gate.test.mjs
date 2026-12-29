// The ask belongs on the click that commits, not on the typing before it. The facts are the ones of a bank transfer
// done in a logged-in profile: the form is filled without a question, the CONFERMA click asks, and the steps that only lead
// to a summary go through. Every call goes through the same path the shim takes: a snapshot in chrome-devtools-mcp's format,
// `parseSnapshot`, a label cache, `targetFor`, and `judgeCall` on the real classes of the escalation service.
import { test } from "node:test";
import assert from "node:assert/strict";

const { browserPolicy } = await import("../src/services/escalation/browser-gate.mjs");
const { parseSnapshot, createLabelCache, targetFor, judgeCall } = await import("./gate-rules.mjs");

const policy = browserPolicy();
const RULES = { classes: Object.entries(policy.classes).map(([name, s]) => [name, new RegExp(s, "i")]), risky: policy.risky.map((s, i) => ({ name: String(i), re: new RegExp(s, "i") })) };

const BASE = "https://bank.example.test/WEBHT/pagamenti/bonifico";
const IBAN = "IT60 X054 2811 1010 0000 0123 456";
const CARD = "4242 4242 4242 4242";

// A page as the browser server prints it: the root with its url, then the controls.
function page(id, path, lines) {
  return [`uid=${id}_0 RootWebArea "Bonifico" url="${BASE}/${path}"`, ...lines.map((l) => `  uid=${id}_${l}`)].join("\n");
}
function judge(snapshot, tool, args, { urls } = {}) {
  const cache = createLabelCache();
  cache.add(parseSnapshot(snapshot));
  // The address the debugging port would list for this tab.
  const { page } = parseSnapshot(snapshot);
  const facts = { tool, args: JSON.stringify(args), surface: "", pageUrls: urls ?? [page.url], target: targetFor(args, cache, tool, page) };
  return judgeCall(facts, RULES).map((h) => [h.rule, h.class]);
}

const FORM = page(14, "nuovo.do", ['1 textbox "IBAN beneficiario"', '2 textbox "Importo"', '3 textbox "Causale"', '4 textbox "Intestatario"', '61 button "PROSEGUI"']);

test("filling the transfer form asks nothing: an IBAN typed, filled or sent in a form is not a commit", () => {
  assert.deepEqual(judge(FORM, "type_text", { text: IBAN }), []);
  assert.deepEqual(judge(FORM, "fill", { uid: "14_1", value: IBAN }), []);
  const elements = [{ uid: "14_2", value: "120,00" }, { uid: "14_4", value: "Mario Rossi" }, { uid: "14_1", value: IBAN }, { uid: "14_3", value: "Fattura 12" }];
  assert.deepEqual(judge(FORM, "fill_form", { elements }), []);
  assert.deepEqual(judge(FORM, "fill_form", { elements: elements.slice(0, 2) }), []);
});

test("a field the guard cannot read does not ask on a fill", () => {
  assert.deepEqual(judge(FORM, "fill", { uid: "14_99", value: "x" }), []);
});

test("a card number typed still asks, and so does a field labelled as a card field", () => {
  assert.deepEqual(judge(FORM, "type_text", { text: CARD }), [["value:card", "purchase"]]);
  assert.deepEqual(judge(FORM, "fill", { uid: "14_1", value: CARD }), [["value:card", "purchase"]]);
  const cardForm = page(15, "carta.do", ['1 textbox "Numero di carta"']);
  assert.deepEqual(judge(cardForm, "fill", { uid: "15_1", value: "x" }), [["field:payment", "purchase"]]);
});

test("the CONFERMA click on the confirmation page and again on the outcome page asks", () => {
  const confirm = page(21, "conferma.do", ['5 heading "Riepilogo"', '61 button "CONFERMA"', '62 button "INDIETRO"']);
  assert.deepEqual(judge(confirm, "click", { uid: "21_61" }), [["label:commit-on-action-page", "moneyActionPage"]]);
  const outcome = page(22, "esito.do", ['61 button "CONFERMA"']);
  assert.deepEqual(judge(outcome, "click", { uid: "22_61" }), [["label:commit-on-action-page", "moneyActionPage"]]);
  assert.deepEqual(judge(confirm, "click", { uid: "21_62" }), [], "the back-out button never asks");
});

test("a step that leads to a summary goes through, on an action page too", () => {
  assert.deepEqual(judge(FORM, "click", { uid: "14_61" }), []);
  const kind = page(23, "tipo.do", ['3 button "Prosegui"', '4 button "Continua"', '5 button "Avanti"']);
  for (const uid of ["23_3", "23_4", "23_5"]) assert.deepEqual(judge(kind, "click", { uid }), [], uid);
});

test("every commit verb asks on an action page, whatever its case or its trailing words", () => {
  for (const name of ["Conferma bonifico", "confirm", "Autorizza", "Authorize", "PAGA", "Pay now", "Esegui", "Execute", "Invia", "Send", "Submit", "Acquista", "Buy", "Purchase", "Place order", "Ordina", "Completa", "Complete"]) {
    const hits = judge(page(30, "conferma.do", [`1 button "${name}"`]), "click", { uid: "30_1" });
    assert.equal(hits.some(([rule]) => rule === "label:commit-on-action-page"), true, name);
  }
  for (const name of ["Annulla", "Cancel", "Indietro", "Chiudi", "Ordina per data", "Confirmation", "Stampa"]) {
    assert.deepEqual(judge(page(31, "conferma.do", [`1 button "${name}"`]), "click", { uid: "31_1" }).filter(([rule]) => rule === "label:commit-on-action-page"), [], name);
  }
});

test("the same label on a page that is not an action page does not ask, and reading never asks", () => {
  const inbox = { ...parseSnapshot(`uid=40_0 RootWebArea "Home" url="https://bank.example.test/home"\n  uid=40_1 button "CONFERMA"`) };
  const cache = createLabelCache();
  cache.add(inbox);
  const args = { uid: "40_1" };
  assert.deepEqual(judgeCall({ tool: "click", args: JSON.stringify(args), pageUrls: ["https://bank.example.test/home"], target: targetFor(args, cache, "click", inbox.page) }, RULES), []);
  const confirm = page(21, "conferma.do", ['61 button "CONFERMA"']);
  assert.deepEqual(judge(confirm, "navigate_page", { type: "url", url: `${BASE}/esito.do` }), []);
  assert.deepEqual(judge(confirm, "take_snapshot", {}), []);
});

test("Enter and a submit key ask through the CONFERMA button of the page they land on", () => {
  const confirm = page(21, "conferma.do", ['1 textbox "Codice" focusable focused', '61 button "CONFERMA"']);
  assert.deepEqual(judge(confirm, "press_key", { key: "Enter" }), [["label:commit-on-action-page", "moneyActionPage"]]);
  assert.deepEqual(judge(confirm, "type_text", { text: "123456", submitKey: "Enter" }), [["label:commit-on-action-page", "moneyActionPage"]]);
  assert.deepEqual(judge(FORM, "press_key", { key: "Enter" }), [], "the form's only button is PROSEGUI");
  assert.deepEqual(judge(confirm, "press_key", { key: "Tab" }), [], "a key that presses no button commits nothing");
  const bare = page(24, "conferma.do", ['1 link "Condizioni" focusable focused']);
  assert.deepEqual(judge(bare, "press_key", { key: "Enter" }), [["page:action-path", "moneyActionPage"]], "an Enter with no button to read asks on an action page");
});
