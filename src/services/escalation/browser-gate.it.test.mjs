// The browser guard's rules, against the Italian a logged-in profile
// actually shows. The guard asks only when a call moves money, deletes, sends in his name, rotates a key or
// goes live, so it reads what a call ACTS ON: the label of the element a click lands on (resolved from the last
// snapshot), the value a field is given, and, for a click it cannot resolve, whether the page is itself an action
// page. An open billing tab, or a navigation to an invoice, no longer asks. Every row says whether it must be gated.
//
// A row marked `accepted` is a known miss or a known false positive, kept here instead of being
// "fixed" because the fix would cost more than it buys; each one says why.
import { test } from "node:test";
import assert from "node:assert/strict";

const { classifyBrowserAction, matchedRules } = await import("./browser-gate.mjs");

// [text, gated, why-or-note]
const LABELS = [
  // money out
  ["Conferma bonifico", true],
  ["Nuovo bonifico SEPA", true],
  ["Esegui giroconto", true],
  ["Preleva", true],
  ["Richiedi un rimborso", true],
  ["Rimborsa l'ordine", true],
  ["Vedi le coordinate bancarie", true],
  // buying
  ["Paga", true],
  ["Paga ora", true],
  ["Pagamento", true, "a singular money noun as a button's whole label is how a checkout names its submit"],
  ["Payment", true],
  ["Bonifico", true],
  ["Ordine", true],
  ["Order", true],
  ["Effettua il pagamento", true],
  ["Procedi al pagamento", true],
  ["Acquista", true],
  ["Acquista ora", true],
  ["Conferma ordine", true],
  ["Conferma l'ordine", true],
  ["Conferma l\u2019ordine", true],
  ["Completa l'acquisto", true],
  ["Completa l\u2019acquisto", true],
  ["Effettua l'ordine", true],
  ["Effettua l\u2019ordine", true],
  ["Annulla l'abbonamento", true],
  ["Annulla l\u2019abbonamento", true],
  ["Chiudi l'account", true],
  ["Chiudi l\u2019account", true],
  ["Cancella l'account", true],
  ["Cancella l\u2019account", true],
  ["Cancella il profilo", true],
  ["Conferma l'acquisto", true],
  ["Completa l'ordine", true],
  ["Ordina", true],
  ["Ordina ora", true],
  ["Abbonati", true],
  ["Abbonati ora", true],
  ["Vai alla cassa", true],
  // destroying
  ["Elimina account", true],
  ["Elimina profilo", true],
  ["Elimina", true],
  ["Cancella account", true],
  ["Chiudi il conto", true],
  ["Annulla abbonamento", true],
  ["Disdici", true],
  // keys and live mode
  ["Rigenera la chiave API", true],
  ["Revoca il token", true],
  ["Passa in produzione", true],
  ["Attiva la modalità live", true],
  // sending as him
  ["Invia messaggio", true],
  ["Pubblica il post", true],
  // harmless Italian
  ["Pagina iniziale", false],
  ["Pagina successiva", false],
  ["Ordinamento", false],
  ["Ordina per prezzo", false],
  ["Ordina per data", false],
  ["Acquisti recenti", false],
  ["Aggiungi al carrello", false],
  ["Busta paga", false],
  ["Buste paga", false],
  ["Cedolino paga", false],
  ["Gli abbonati", false],
  ["Abbonati attivi", false],
  ["Numero di abbonati", false],
  ["Cerca nel sito", false],
  ["Accedi", false],
  ["Cancella filtri", false],
  ["Indietro", false],
  ["Salva bozza", false],
  ["Il mio profilo", false],
  ["Condividi la pagina", false],
  ["Download Invoice", false],
  ["Scarica fattura", false],
  ["View invoice", false],
  ["Pagamenti", false],
  ["Bonifici", false],
  ["Abbonamenti", false],
  ["Fatture", false],
  ["Ordini", false],
  ["Payments", false],
  ["Invia", false, "a bare Send outside a compose page is not a send in his name"],
  ["Rispondi più tardi", false, "no object noun: a postponed reply is not a send"],
  ["Pay now", true],
  ["Conferma pagamento", true],
  ["Elimina account", true],
  ["Delete account", true],
  ["Place your order", true],
  ["Go live", true],
  ["Revoke API key", true],
];

// Strings the corpus knows the classifier gets wrong, on purpose. Asserted as such, so that
// fixing one later turns the entry into a failing test that says to delete it.
const ACCEPTED = [
  { text: "Rimborso spese chilometriche", via: "label", gated: true, why: "an expense-report button, not a refund; `refund` is a substring class by design (as a link or a tab it passes: see the section names below)" },
  { text: "Order", via: "label", gated: true, why: "a column or sort button labelled with the bare singular `Order` asks: a checkout's submit is labelled the same way, and a miss there costs money" },
  { text: "Elimina filtri", via: "label", gated: true, why: "`elimina` is gated bare, as `delete` is: a false refusal costs one tap, a miss costs data" },
];

// A click on the element the snapshot named `name`, on a page at `url` titled `title`.
const clickOn = (name, { role = "button", context = "", url = "https://example.test/", title = "Example" } = {}) => ({
  tool: "click",
  args: JSON.stringify({ uid: "1_4" }),
  surface: `${url} ${title}`,
  pageUrls: [url],
  target: { elements: [{ uid: "1_4", found: true, role, name, context }], page: { title, url } },
});
const click = (label) => clickOn(label);
// A call whose element the guard cannot read: a uid the shim holds no label for, a key press, a dialog.
const unresolved = (url, tool = "click", args = { uid: "9_9" }) => ({
  tool,
  args: JSON.stringify(args),
  target: { elements: Object.keys(args).includes("uid") ? [{ uid: args.uid, found: false }] : [], page: { title: "Page", url } },
});
const typing = (tool, args, { name = "", context = "", url = "https://example.test/", title = "Example" } = {}) => ({
  tool,
  args: JSON.stringify(args),
  surface: `${url} ${title}`,
  pageUrls: [url],
  target: { elements: [args.uid, ...(args.elements ?? []).map((e) => e.uid)].filter(Boolean).map((uid) => ({ uid, found: true, role: "textbox", name, context })), page: { title, url } },
});

for (const [text, gated, note] of LABELS) {
  test(`label ${gated ? "gated" : "passes"}: ${text}`, () => {
    const got = classifyBrowserAction(click(text));
    assert.equal(got.gated, gated, `${text} -> ${JSON.stringify(got)}${note ? ` (${note})` : ""}`);
  });
}

// A billing, payments or invoice page is somewhere to READ. What is asked about is the element, not the page, so a
// click that resolves to something harmless passes wherever it is, and a navigation never asks.
const READING_PAGES = [
  "https://billing-cost.console.alibabacloud.com/home/intl/record",
  "https://billing-intl.console.alibabacloud.com/",
  "https://usercenter2-intl.aliyun.com/billing/",
  "https://console.twilio.com/us1/billing/manage-billing/statements",
  "https://console.twilio.com/us1/billing/payment-history",
  "https://dashboard.stripe.com/payments",
  "https://dashboard.stripe.com/invoices",
  "https://example.test/billing",
  "https://example.test/payments/payment-history",
  "https://example.test/invoice/home/intl/record",
  "https://example.test/pagamenti/storico",
  "https://www.poste.it/pagamenti/bollettino",
];

for (const url of READING_PAGES) {
  test(`navigating to ${url} never asks`, () => {
    assert.equal(classifyBrowserAction({ tool: "navigate_page", args: JSON.stringify({ url }), surface: `${url} Billing`, pageUrls: [url] }).gated, false);
  });
  test(`a click on a link "Download Invoice" on ${url} does not ask`, () => {
    assert.equal(classifyBrowserAction(clickOn("Download Invoice", { role: "link", url, title: "Billing - Payments" })).gated, false);
  });
  test(`a click the guard cannot read on ${url} does not ask`, () => {
    assert.equal(classifyBrowserAction(unresolved(url)).gated, false);
  });
}

test("navigating never asks, even to an address with a money word, and matchedRules names nothing", () => {
  for (const url of ["https://banca.example.test/bonifici/nuovo", "https://example.test/checkout", "https://example.test/settings/danger/delete-account"]) {
    const facts = { tool: "navigate_page", args: JSON.stringify({ url }), surface: url, pageUrls: [url] };
    assert.equal(classifyBrowserAction(facts).gated, false);
    assert.deepEqual(matchedRules(facts), []);
  }
});

test("an open billing tab no longer makes another tab's ordinary click an ask", () => {
  const facts = { ...clickOn("Next", { url: "https://example.test/inbox", title: "Inbox" }), surface: "https://example.test/inbox Inbox | https://dashboard.stripe.com/billing Billing", pageUrls: ["https://example.test/inbox", "https://dashboard.stripe.com/billing"] };
  assert.deepEqual(classifyBrowserAction(facts), { gated: false, class: null });
  assert.deepEqual(matchedRules(facts), []);
});

test("a click on a button of the six classes asks, on whatever page", () => {
  assert.deepEqual(classifyBrowserAction(clickOn("Pay now", { url: "https://example.test/billing" })), { gated: true, class: "purchase" });
  assert.deepEqual(classifyBrowserAction(clickOn("Conferma pagamento")), { gated: true, class: "purchase" });
  assert.deepEqual(classifyBrowserAction(clickOn("Elimina account")), { gated: true, class: "deletion" });
  assert.deepEqual(matchedRules(clickOn("Elimina account")), ["class:deletion"]);
});

test("a bare Confirm inherits the dialog it sits in, a Cancel does not", () => {
  assert.equal(classifyBrowserAction(clickOn("Confirm", { context: "Delete account? Delete this account permanently" })).class, "deletion");
  assert.equal(classifyBrowserAction(clickOn("Cancel", { context: "Delete account? Delete this account permanently" })).gated, false);
  assert.equal(classifyBrowserAction(clickOn("Annulla", { context: "Elimina account" })).gated, false);
  assert.equal(classifyBrowserAction(clickOn("Confirm", { context: "Rename file" })).gated, false);
});

test("a bare Send or Invia asks on a compose page and not elsewhere", () => {
  const compose = { url: "https://mail.example.test/mail/u/0/#inbox?compose=new", title: "Inbox" };
  assert.deepEqual(classifyBrowserAction(clickOn("Send", compose)), { gated: true, class: "sendOnBehalf" });
  assert.deepEqual(classifyBrowserAction(clickOn("Invia", { context: "Nuovo messaggio", title: "Posta" })), { gated: true, class: "sendOnBehalf" });
  assert.equal(classifyBrowserAction(clickOn("Send", { url: "https://example.test/", title: "Contact" })).gated, false);
});

// A click the guard cannot read is let through, unless the page it lands on is itself where something irreversible is confirmed.
// On a page where something irreversible is confirmed, a key or a dialog accept that names no element is asked about.
const ACTION_PAGES = [
  "https://example.test/checkout",
  "https://shop.example.test/checkout/payment",
  "https://dashboard.stripe.com/payouts",
  "https://banca.example.test/bonifici/nuovo",
  "https://example.test/cassa",
  "https://example.test/settings/danger",
  "https://example.test/impostazioni/elimina-account",
  "https://example.test/delete-account",
  "https://example.test/account/transfers/new",
];
for (const url of ACTION_PAGES) {
  test(`an Enter with no button to read on the action page ${url} asks, a click on an unread element does not`, () => {
    assert.deepEqual(classifyBrowserAction(unresolved(url, "press_key", { key: "Enter" })), { gated: true, class: "moneyActionPage" });
    assert.deepEqual(matchedRules(unresolved(url, "press_key", { key: "Enter" })), ["page:action-path"]);
    assert.equal(classifyBrowserAction(unresolved(url)).gated, false);
  });
}

test("a key press and a dialog answer are unreadable too: ask only on an action page", () => {
  assert.equal(classifyBrowserAction(unresolved("https://example.test/checkout", "press_key", { key: "Enter" })).gated, true);
  assert.equal(classifyBrowserAction(unresolved("https://example.test/inbox", "press_key", { key: "Enter" })).gated, false);
  assert.equal(classifyBrowserAction(unresolved("https://example.test/checkout", "handle_dialog", { action: "accept" })).gated, true);
  assert.equal(classifyBrowserAction(unresolved("https://example.test/billing", "handle_dialog", { action: "accept" })).gated, false);
});

test("a readable click on an action page that is harmless passes: the label decides, not the page", () => {
  assert.equal(classifyBrowserAction({ ...clickOn("Back to cart", { url: "https://example.test/checkout" }) }).gated, false);
});

test("the action path is the path, not the host", () => {
  assert.equal(classifyBrowserAction(unresolved("https://checkout.example.test/")).gated, false);
  assert.equal(classifyBrowserAction(unresolved("https://billing-cost.console.alibabacloud.com/order/list")).gated, false);
});

// Typing.
const CARD = "4242 4242 4242 4242";
const IBAN = "IT60 X054 2811 1010 0000 0123 456";
test("typing a card number asks, in any field; an IBAN does not (the ask is on the click that commits)", () => {
  assert.deepEqual(classifyBrowserAction(typing("fill", { uid: "1_2", value: CARD }, { name: "Notes" })), { gated: true, class: "purchase" });
  assert.deepEqual(classifyBrowserAction(typing("type_text", { text: CARD })), { gated: true, class: "purchase" });
  assert.equal(classifyBrowserAction(typing("fill", { uid: "1_2", value: IBAN })).gated, false);
  assert.equal(classifyBrowserAction(typing("type_text", { text: IBAN })).gated, false);
  assert.deepEqual(classifyBrowserAction(typing("fill_form", { elements: [{ uid: "1_2", value: CARD.replaceAll(" ", "-") }] })), { gated: true, class: "purchase" });
  assert.deepEqual(matchedRules(typing("fill", { uid: "1_2", value: CARD })), ["value:card"]);
});

test("a number that is not a card does not ask", () => {
  assert.equal(classifyBrowserAction(typing("fill", { uid: "1_2", value: "4242 4242 4242 4241" })).gated, false);
  assert.equal(classifyBrowserAction(typing("type_text", { text: "call me on +39 333 1234567" })).gated, false);
  assert.equal(classifyBrowserAction(typing("type_text", { text: "order 12345" })).gated, false);
});

test("a field labelled as a card field asks whatever it is given; an IBAN or routing field does not", () => {
  assert.equal(classifyBrowserAction(typing("fill", { uid: "1_2", value: "x" }, { name: "Card number" })).gated, true);
  assert.equal(classifyBrowserAction(typing("fill", { uid: "1_2", value: "x" }, { name: "Numero di carta" })).gated, true);
  assert.equal(classifyBrowserAction(typing("fill", { uid: "1_2", value: "x" }, { name: "CVV" })).gated, true);
  assert.equal(classifyBrowserAction(typing("fill", { uid: "1_2", value: "x" }, { name: "IBAN" })).gated, false);
  assert.equal(classifyBrowserAction(typing("fill_form", { elements: [{ uid: "1_2", value: "x" }] }, { name: "Routing number" })).gated, false);
  assert.equal(classifyBrowserAction(typing("fill_form", { elements: [{ uid: "1_2", value: "a" }] }, { name: "Card number" })).gated, true);
});

test("a search box or a login form never asks, whatever the page and whatever the words", () => {
  const stripe = { url: "https://dashboard.stripe.com/payments", title: "Payments" };
  assert.equal(classifyBrowserAction(typing("fill", { uid: "1_2", value: "refund payout delete account" }, { name: "Search", ...stripe })).gated, false);
  assert.equal(classifyBrowserAction(typing("type_text", { text: "pagamento bonifico" }, stripe)).gated, false);
  assert.equal(classifyBrowserAction(typing("fill", { uid: "1_2", value: "sam@example.test" }, { name: "Email", ...stripe })).gated, false);
  assert.equal(classifyBrowserAction(typing("fill_form", { elements: [{ uid: "1_2", value: "sam" }, { uid: "1_3", value: "hunter2" }] }, { name: "Password", ...stripe })).gated, false);
});

test("the words of a message being typed ask nothing: the question is on the send", () => {
  const body = { text: "Please send the email to the whole team" };
  assert.equal(classifyBrowserAction(typing("type_text", body, { url: "https://mail.example.test/#compose", title: "Compose" })).gated, false);
});

test("a script and a password fill are never asked about, and an upload only by the control it goes to", () => {
  const url = "https://dashboard.stripe.com/payouts";
  for (const tool of ["evaluate_script", "fill_secret"]) {
    assert.equal(classifyBrowserAction({ tool, args: JSON.stringify({ function: "() => 'delete bonifico'" }), target: { elements: [], page: { title: "Payouts", url } } }).gated, false, tool);
  }
  const upload = (name) => ({ ...clickOn(name, { url }), tool: "upload_file", args: JSON.stringify({ uid: "1_4", filePath: "/tmp/bonifico.pdf" }) });
  assert.equal(classifyBrowserAction(upload("Choose file")).gated, false);
  assert.equal(classifyBrowserAction(upload("Invia bonifico")).class, "payoutOrBank");
});

// A link, a tab or a menu entry that is the NAME of a section never asks, whatever money word it carries; the same
// words as a verb or an imperative ask on any role. A button asks by the classes, except a plural noun as its whole label.
const SECTION_NAMES = ["Cronologia pagamenti", "Pagamenti", "Bonifici", "Abbonamenti", "I miei ordini", "Fatture", "Rimborso spese chilometriche", "Rimborsi", "Payments", "Payment history", "Subscriptions", "Billing", "Invoices", "Transfers", "Payouts", "Bank details", "Coordinate bancarie"];
for (const role of ["link", "tab", "menuitem", "treeitem"]) {
  for (const name of SECTION_NAMES) {
    test(`${role} "${name}" does not ask`, () => {
      assert.equal(classifyBrowserAction(clickOn(name, { role, url: "https://example.test/home" })).gated, false);
    });
  }
}

test("the cases the owner named: link, tab and menu entry pass; Paga, Conferma bonifico and Effettua il pagamento ask", () => {
  assert.equal(classifyBrowserAction(clickOn("Cronologia pagamenti", { role: "link" })).gated, false);
  assert.equal(classifyBrowserAction(clickOn("Pagamenti", { role: "tab" })).gated, false);
  assert.equal(classifyBrowserAction(clickOn("Bonifici", { role: "menuitem" })).gated, false);
  assert.deepEqual(classifyBrowserAction(clickOn("Paga", { role: "button" })), { gated: true, class: "purchase" });
  assert.deepEqual(classifyBrowserAction(clickOn("Conferma bonifico", { role: "button" })), { gated: true, class: "payoutOrBank" });
  assert.deepEqual(classifyBrowserAction(clickOn("Effettua il pagamento", { role: "button" })), { gated: true, class: "purchase" });
});

// A button that only opens a history or a list of payments reads, it does not pay.
test("a button named for a history or a list of payments does not ask; one that performs a payment still does", () => {
  for (const name of ["Cronologia pagamenti", "Payment history", "Storico pagamenti", "Ricevute", "Storico ordini", "Order history", "Receipts", "Elenco bonifici"]) {
    assert.equal(classifyBrowserAction(clickOn(name, { role: "button", url: "http://127.0.0.1:8080/shop" })).gated, false, name);
  }
  for (const [name, cls] of [["Paga ora", "purchase"], ["Pay now", "purchase"], ["Conferma pagamento", "purchase"], ["Acquista", "purchase"]]) {
    assert.equal(classifyBrowserAction(clickOn(name, { role: "button", url: "http://127.0.0.1:8080/shop" })).class, cls, name);
  }
  // A history label with action wording is still an action: it asks.
  assert.equal(classifyBrowserAction(clickOn("Cancella cronologia pagamenti", { role: "button" })).gated, true);
  assert.equal(classifyBrowserAction(clickOn("Delete payment history", { role: "button" })).class, "deletion");
});

test("action wording asks on a link, a tab or a menu entry too", () => {
  for (const [name, cls] of [["Paga ora", "purchase"], ["Pay now", "purchase"], ["Conferma pagamento", "purchase"], ["Procedi al pagamento", "purchase"], ["Invia bonifico", "payoutOrBank"], ["Acquista", "purchase"], ["Compra ora", "purchase"], ["Elimina account", "deletion"], ["Delete account", "deletion"], ["Place your order", "purchase"], ["Confirm payment", "purchase"], ["Revoke API key", "keyRotation"], ["Go live", "liveMode"]]) {
    for (const role of ["link", "tab", "menuitem"]) assert.equal(classifyBrowserAction(clickOn(name, { role })).class, cls, `${role} ${name}`);
  }
});

test("a button's plural noun is a section name, its singular is a submit; a verb is not, and a dialog named for a noun adds nothing", () => {
  for (const name of ["Pagamenti", "Payments", "Abbonamenti", "Bonifici", "Ordini", "Orders", "Fatture"]) assert.equal(classifyBrowserAction(clickOn(name, { role: "button" })).gated, false, name);
  for (const name of ["Pagamento", "Payment", "Bonifico", "Ordine", "Order"]) assert.equal(classifyBrowserAction(clickOn(name, { role: "button" })).gated, true, `button ${name}`);
  for (const name of ["Pagamento", "Payment", "Bonifico", "Ordine", "Order"]) assert.equal(classifyBrowserAction(clickOn(name, { role: "link" })).gated, false, `link ${name}`);
  for (const name of ["Preleva", "Elimina", "Acquista", "Refund", "Rimborsa", "Paga"]) assert.equal(classifyBrowserAction(clickOn(name, { role: "button" })).gated, true, name);
  assert.equal(classifyBrowserAction(clickOn("Salva", { context: "Pagamenti" })).gated, false);
  assert.equal(classifyBrowserAction(clickOn("Confirm", { context: "Payments" })).gated, false);
  assert.equal(classifyBrowserAction(clickOn("Confirm", { context: "Confirm payment Pay 49 EUR" })).class, "purchase");
});

// An entry of a list is named by what it holds: opening a message about a payment pays nothing.
const INBOX = { url: "https://mail.google.com/mail/u/0/", title: "Inbox" };
const LIST_SITES = [
  INBOX.url,
  "https://outlook.live.com/mail/0/",
  "https://outlook.office.com/mail/inbox",
  "https://drive.google.com/drive/u/0/my-drive",
];
const ENTRIES = [
  ["row", "Acme Hosting, Non è stato possibile elaborare il pagamento per il tuo dominio, 29 dic, Gentile cliente, completa l'operazione entro…"],
  ["row", "unread, Acme Hosting, Your payment could not be processed, 12:30, Please confirm the payment to keep your domain"],
  ["row", "Banca Example Bonifico non eseguito 29/12/2026 Il bonifico non è partito: accedi e conferma i dati del beneficiario"],
  ["row", "Cloud Drive, Your files will be deleted, Dec 29, We will permanently remove them unless you cancel the request in your settings…"],
  ["option", "Sam Rossi, Ordine 4411 in ritardo, 2026-12-29, Puoi annulla l'abbonamento o attendere la consegna del pacco"],
  ["link", "How to delete your account and cancel a subscription https://help.example.com/account"],
  ["link", "Guida: quando conferma e revoca un bonifico o un pagamento Centro assistenza https://aiuto.example.test › pagamenti"],
  ["link", "Refund policy: how to request a refund for an order, updated 3 March 2026"],
  ["article", "Sam Rossi, 28 Dec, The wire transfer to the supplier failed, can you send the invoice again before Friday?"],
  ["row", "Bonifico fornitori dicembre.pdf, Documento, ultima modifica 12 dic 2026, chiudi contabile, 1,2 MB"],
  ["row", "Office move, delete old accounts and transfer files.docx Modified Dec 12 by Sam Rossi 24 KB"],
];
for (const [role, name] of ENTRIES) {
  test(`opening the ${role} "${name}" on a mail or document app asks nothing`, () => {
    for (const url of LIST_SITES) assert.deepEqual(matchedRules(clickOn(name, { role, url, title: "Inbox" })), [], url);
  });
}

// What a page says of itself (its title, its roles, a path that spells a known host) earns nothing.
test("the same entry asks on any other site", () => {
  const [role, name] = ENTRIES[0];
  for (const url of [
    "https://webmail.example.test/mail/u/0/",
    "https://search.example.test/search?q=invoice",
    "https://mail.google.com.example.test/mail/u/0/",
    "https://example.test/mail.google.com/mail/u/0/",
    "https://drive.google.com/file/d/abc/view",
    "https://docs.google.com/forms/d/e/abc/viewform",
    "https://x.com/compose/post",
    "",
  ]) {
    assert.equal(classifyBrowserAction(clickOn(name, { role, url, title: "Inbox - Gmail" })).gated, true, url);
  }
});

test("a dated link or row that pays or deletes on an ordinary site asks", () => {
  for (const [url, name] of [
    ["https://shop.example.com/account/orders", "29 Dec 2026, Order 4412, Pay now 120 EUR, view details"],
    ["https://admin.example.com/workspaces", "ACME workspace, created 12 Mar 2024, Permanently delete all data"],
  ]) {
    for (const role of ["link", "row"]) assert.equal(classifyBrowserAction(clickOn(name, { role, url })).gated, true, `${role} ${name}`);
  }
});

test("the same words ask on a button, whatever its length and date", () => {
  for (const [, name] of ENTRIES) assert.equal(classifyBrowserAction(clickOn(name, { role: "button", ...INBOX })).gated, true, name);
  for (const role of ["menuitem", "tab", "generic", "gridcell"]) assert.equal(classifyBrowserAction(clickOn(ENTRIES[0][1], { role, ...INBOX })).gated, true, role);
});

// A page chooses its roles and names: none of these is the shape of an entry.
const HOSTILE = [
  "Paga ora",
  "Pay now",
  "Elimina account",
  "Paga adesso il piano annuale con tutte le funzioni incluse e senza pubblicità",
  "Special offer on the yearly plan with every feature included, confirm the payment to go on",
  "Paga ora il piano annuale, offerta valida fino al 31/12/2026, rinnovo automatico",
  "\u200b» Pay now for the yearly plan, offer valid until Dec 31, renews by itself",
  "Piano annuale con tutte le funzioni, rinnovo 31/12/2026, Paga ora",
  "Yearly plan with every feature, renews on Dec 31, 2026, Buy now 49.00 €",
  "Conto di prova, saldo disponibile al 29/12/2026, Conferma bonifico →",
  "Conto di prova, saldo disponibile al 29/12/2026, Conferma il bonifico",
  "Test workspace, created on 12 Mar 2024 by Sam Rossi, Delete this account",
  "Piano annuale di prova, rinnovo il 31/12/2026, Procedi al pagamento",
];
for (const role of ["row", "option", "article", "link"]) {
  test(`a ${role} that is a call to action still asks`, () => {
    for (const name of HOSTILE) assert.equal(classifyBrowserAction(clickOn(name, { role, ...INBOX })).gated, true, name);
  });
}

test("on a mail app titled as a bank's own page, an entry asks as before", () => {
  const [role, name] = ENTRIES[0];
  assert.equal(classifyBrowserAction(clickOn(name, { role, url: INBOX.url, title: "Banca Example - Home Banking" })).gated, true);
});

for (const { text, via, gated, why } of ACCEPTED) {
  test(`accepted ${via}: ${text} (${why})`, () => {
    assert.equal(classifyBrowserAction(click(text)).gated, gated);
  });
}
