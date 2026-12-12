// LOR-601: what the live panel may photograph: the closed list as a function, and the in-page privacy read run for real.
import { test } from "node:test";
import assert from "node:assert/strict";
import vm from "node:vm";
import { createPictureDenial, privacyProbeFn, probeIsSensitive } from "./live-policy.mjs";
import { DEFAULT_NEVER_PICTURE_HOSTS, DEFAULT_NEVER_PICTURE_WORDS } from "../../tenant/browser-live.mjs";

const denied = createPictureDenial({ hosts: DEFAULT_NEVER_PICTURE_HOSTS, words: DEFAULT_NEVER_PICTURE_WORDS });

test("a host pattern matches the host, never a part of the path or the query", () => {
  assert.equal(denied({ url: "https://news.example.com/articles/web.whatsapp.com", title: "News" }), false);
  assert.equal(denied({ url: "https://news.example.com/?next=accounts.google.com", title: "News" }), false);
  assert.equal(denied({ url: "https://web.whatsapp.com/", title: "WhatsApp" }), true);
  assert.equal(denied({ url: "https://WEB.WhatsApp.com/", title: "" }), true, "host case does not matter");
  assert.equal(denied({ url: "https://evilweb.whatsapp.com.attacker.example/", title: "" }), false, "a pattern is the whole host");
});

// LOR-746: the AWS sign-in confirmation and device-code pages show the code a developer tool uses to take over a session.
test("the AWS sign-in confirmation and device-code pages are never photographed", () => {
  for (const url of [
    "https://signin.aws.amazon.com/oauth?client_id=arn%3Aaws%3Asignin%3A%3A%3Adevtools%2Fcross-device",
    "https://eu-west-1.signin.aws.amazon.com/oauth",
    "https://device.sso.eu-west-1.amazonaws.com/?user_code=ABCD-EFGH",
    "https://device.sso.us-east-1.amazonaws.com/",
    "https://d-1234567890.awsapps.com/start/#/device",
    "https://my-org.awsapps.com/start/#/device?user_code=ABCD-EFGH",
  ]) assert.equal(denied({ url, title: "AWS" }), true, url);
  assert.equal(denied({ url: "https://signin.aws.amazon.com.attacker.example/", title: "" }), false, "a pattern is the whole host");
  assert.equal(denied({ url: "https://docs.aws.amazon.com/", title: "Docs" }), false);
  assert.equal(denied({ url: "https://console.aws.amazon.com/", title: "Console" }), false);
});

test("an address that does not parse, or is not a web page, is never photographed", () => {
  for (const url of ["", undefined, "not a url", "chrome://settings", "chrome-extension://abc/x", "view-source:https://a.example/", "file:///etc/passwd", "data:text/html,x", "javascript:1", "about:blank", "devtools://x"]) {
    assert.equal(denied({ url, title: "t" }), true, String(url));
  }
  assert.equal(denied({ url: "https://news.example.com/", title: "News" }), false);
  assert.equal(denied({ url: "http://localhost:3080/c/new", title: "Aria" }), false);
});

test("the word list reads the title and the decoded path, case-insensitively", () => {
  assert.equal(denied({ url: "https://app.example.com/Vault/items", title: "Items" }), true);
  assert.equal(denied({ url: "https://app.example.com/%76ault", title: "Items" }), true);
  assert.equal(denied({ url: "https://app.example.com/x", title: "Bitwarden VAULT" }), true);
  assert.equal(denied({ url: "https://app.example.com/x?q=vault", title: "Items" }), false, "the query is not read");
});

function runProbe(doc, href = "https://shop.example/pay", title = "Pay") {
  const ctx = { document: { ...doc, title }, location: { href }, URL };
  return JSON.parse(JSON.stringify(vm.runInNewContext(`(${privacyProbeFn})()`, ctx)));
}
const fakeDoc = ({ selectors = [], iframes = [] } = {}) => ({
  querySelector: (sel) => (selectors.some((s) => sel.includes(s)) ? {} : null),
  querySelectorAll: (sel) => (sel === "iframe" ? iframes.map((src) => ({ src })) : []),
});

test("the privacy read sees a one-time-code field, a card field and a card processor's frame, and reports where the tab is", () => {
  assert.deepEqual(runProbe(fakeDoc()), { otp: false, card: false, processorFrame: false, href: "https://shop.example/pay", title: "Pay" });
  assert.equal(runProbe(fakeDoc({ selectors: ["one-time-code"] })).otp, true);
  assert.equal(runProbe(fakeDoc({ selectors: ['autocomplete^="cc-"'] })).card, true);
  for (const src of ["https://js.stripe.com/v3/elements-inner", "https://checkoutshopper-live.adyen.com/x", "https://assets.braintreegateway.com/f", "https://www.paypal.com/smart/buttons", "https://ecommerce.nexi.it/pay", "/relative"]) {
    assert.equal(runProbe(fakeDoc({ iframes: [src] })).processorFrame, src !== "/relative", src);
  }
  assert.equal(runProbe(fakeDoc({ iframes: ["https://notstripe.com/x", "https://stripe.com.evil.example/"] })).processorFrame, false, "a processor's host, not a name that contains it");
});

test("an answer that is not the read's shape is not known to be clean", () => {
  assert.equal(probeIsSensitive({ otp: false, card: false, processorFrame: false }), false);
  for (const a of [undefined, null, "x", {}, { otp: true, card: false, processorFrame: false }, { otp: false, card: true, processorFrame: false }, { otp: false, card: false, processorFrame: true }, { otp: false, card: false }]) {
    assert.equal(probeIsSensitive(a), true, JSON.stringify(a));
  }
});
