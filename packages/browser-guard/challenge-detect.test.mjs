// LOR-518: the challenge detector, as a table. Positives are what the walls actually say, in
// English and Italian; the negatives are the pages a careless detector would ring his phone for.
import { test } from "node:test";
import assert from "node:assert/strict";
import { detectChallenge } from "./challenge-detect.mjs";

const filler = (n) => " Lorem ipsum dolor sit amet consectetur adipiscing elit.".repeat(n);

const POSITIVE = [
  ["Cloudflare interstitial, English", 'uid=1_0 RootWebArea "Just a moment..."\n  uid=1_1 heading "example.test"\n  uid=1_2 StaticText "Verifying you are human. This may take a few seconds."\n  uid=1_3 StaticText "example.test needs to review the security of your connection before proceeding."'],
  ["Cloudflare interstitial, title and cue only", 'uid=1_0 RootWebArea "Just a moment..."\n  uid=1_1 StaticText "Enable JavaScript and cookies to continue"'],
  ["Cloudflare interstitial, Italian", 'uid=1_0 RootWebArea "Un momento…"\n  uid=1_1 StaticText "Verifica che sei un essere umano. Questa operazione potrebbe richiedere alcuni secondi."'],
  ["Italian: Verifica di essere umano", 'uid=1_0 RootWebArea "sito.example"\n  uid=1_1 StaticText "Verifica di essere umano"'],
  ["Italian: Confermi di essere una persona", 'uid=2_1 StaticText "Confermi di essere una persona?"'],
  ["Italian: Attendi mentre verifichiamo il browser", "Attendi mentre verifichiamo il browser. Controllo di sicurezza in corso."],
  ["Italian: Controllo di sicurezza with a verification cue", 'uid=3_0 RootWebArea "Controllo di sicurezza"\n  uid=3_1 StaticText "Verifica in corso, non chiudere la pagina"'],
  ["Italian: Non sono un robot", 'uid=4_2 checkbox "Non sono un robot"'],
  ["Italian: abilita JavaScript", "Abilita JavaScript e i cookie per continuare"],
  ["header text from a response dump", "HTTP/2 403\ncf-mitigated: challenge\nserver: cloudflare"],
  ["Cloudflare challenge-platform script in HTML", '<script src="/cdn-cgi/challenge-platform/h/b/orchestrate/chl_page/v1"></script>'],
  ["Turnstile widget in HTML", '<div class="cf-turnstile" data-sitekey="0x4AAA"></div>'],
  ["Turnstile iframe source", '<iframe src="https://challenges.cloudflare.com/cdn-cgi/challenge-platform/h/g/turnstile/if/ov2/av0/rcv/x"></iframe>'],
  ["reCAPTCHA iframe in HTML", '<iframe src="https://www.google.com/recaptcha/api2/anchor?ar=1&k=x"></iframe>'],
  ["reCAPTCHA widget element", '<div class="g-recaptcha" data-sitekey="x"></div>'],
  ["hCaptcha iframe in HTML", '<iframe src="https://newassets.hcaptcha.com/captcha/v1/abc/static/hcaptcha.html"></iframe>'],
  ["reCAPTCHA iframe in a snapshot", 'uid=5_7 Iframe "reCAPTCHA"'],
  ["Turnstile iframe in a snapshot", 'uid=5_8 iframe "Widget containing a Cloudflare security challenge"'],
  ["hCaptcha iframe in a snapshot", 'uid=5_9 iframe "Widget containing checkbox for hCaptcha security challenge"'],
  ["I'm not a robot, curly apostrophe", "uid=6_1 checkbox \"I\u2019m not a robot\""],
  ["a response header dump, however long the page text", `${filler(120)}\ncf-mitigated: challenge`],
  ["Press and hold", 'uid=7_1 button "Press & hold to confirm you are a human"'],
  ["a challenge wall followed by a long footer still counts through the title", `uid=1_0 RootWebArea "Verifying you are human"\n${filler(80)}`],
];

const NEGATIVE = [
  ["empty", ""],
  ["a normal short page", 'uid=1_0 RootWebArea "Inbox"\n  uid=1_1 link "Compose"\n  uid=1_2 heading "Posta in arrivo"'],
  ["a long article ABOUT captchas quoting the wall", `uid=1_0 RootWebArea "How CAPTCHAs work"\n  uid=1_1 heading "Why sites ask you to continue"\n${filler(80)} Sites show "Verify you are human" or "I'm not a robot", and reCAPTCHA, hCaptcha and Turnstile are the common vendors.`],
  ["a long Italian article about airport security", `uid=1_0 RootWebArea "Aeroporti"\n  uid=1_1 heading "Il controllo di sicurezza cambia"\n${filler(80)}`],
  ["a short Italian page about airport security, no wall cue", 'uid=1_0 RootWebArea "Aeroporti: nuove regole"\n  uid=1_1 heading "Controllo di sicurezza all\'aeroporto"\n  uid=1_2 StaticText "I passeggeri portano i liquidi nel bagaglio."'],
  ["Just a moment, with no wall cue", 'uid=1_0 RootWebArea "Chat"\n  uid=1_1 StaticText "Give me just a moment to think."'],
  ["a bank login page", 'uid=1_0 RootWebArea "Accedi - Banca"\n  uid=1_1 textbox "Codice utente"\n  uid=1_2 button "Accedi"'],
  ["a page that talks about robots and humans in prose", 'uid=1_5 StaticText "Our support team is staffed by humans, not robots, and replies within a day."'],
  ["navigate_page's plain success line", "Successfully navigated to https://example.test/."],
  ["a long ordinary page with the invisible reCAPTCHA v3 badge iframe", `uid=1_0 RootWebArea "Blog"\n${filler(80)}\n  uid=1_900 iframe "reCAPTCHA"`],
  ["a long page that loads a Turnstile script from its source", `uid=1_0 RootWebArea "Contatti"\n${filler(80)}\n<script src="https://challenges.cloudflare.com/turnstile/v0/api.js"></script>`],
  ["a long page whose HTML carries a challenge-platform URL", `<html><head><title>Shop</title></head>${filler(80)}<script src="/cdn-cgi/challenge-platform/scripts/jsd/main.js"></script></html>`],
  ["a tutorial that mentions the class name in prose", `The widget is configured with a data-sitekey attribute.${filler(60)} Add the g-recaptcha class to the element.`],
];

for (const [name, text] of POSITIVE) {
  test(`challenge: ${name}`, () => {
    const got = detectChallenge(text);
    assert.equal(got.challenged, true, `not detected: ${name}`);
    assert.match(got.signal, /^(marker|phrase):/);
  });
}

for (const [name, text] of NEGATIVE) {
  test(`no challenge: ${name}`, () => {
    const got = detectChallenge(text);
    assert.equal(got.challenged, false, `false positive on ${name}: ${got.signal}`);
    assert.equal(got.signal, null);
  });
}

test("a non-string never throws", () => {
  assert.equal(detectChallenge(undefined).challenged, false);
  assert.equal(detectChallenge({ not: "text" }).challenged, false);
});
