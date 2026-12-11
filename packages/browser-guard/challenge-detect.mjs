// LOR-518: does this tool result show a bot challenge?
//
// Whether to ask for a handoff on a Cloudflare or captcha wall used to be the model's call, and
// a model that does not recognise the wall tries to click through it or reports "the page is
// empty". The shim runs this over what the browser tools return and raises the handoff itself;
// this file only answers yes or no, as a pure function over text, with no I/O, so it is the one
// piece a table test can pin. It never solves or touches a challenge.
//
// It runs inside the LibreChat container beside `mcp-shim.mjs`, so it imports nothing.
//
// Two kinds of signal, because a page ABOUT captchas must not raise a phone notification:
//
//   - **Markers** are things a real challenge has and prose does not: the Cloudflare mitigation
//     header (always a hit: a response header is not page text), its `challenge-platform` path, a Turnstile / reCAPTCHA / hCaptcha widget element or
//     iframe, the accessible name of such an iframe in a snapshot.
//   - **Phrases** ("Verify you are human", "Verifica di essere umano", "Attendi mentre
//     verifichiamo il browser") are what the wall says to the person. A challenge page is tiny, an
//     article that quotes the phrase is not, so a phrase counts only on a short text or in the
//     first lines (the page title). A phrase that is also ordinary language ("Just a moment",
//     "Controllo di sicurezza") must come with a second cue from the same wall.

// Italian and English walls both: the profiles browse Italian sites, and Cloudflare localises its
// interstitial to the visitor's language.
const MARKERS = [
  ["cloudflare", /\/cdn-cgi\/challenge-platform|\bcf-chl-[a-z]+|id=["']?cf-challenge/i],
  ["turnstile", /challenges\.cloudflare\.com|<[a-z]+[^>]+class=["'][^"']*cf-turnstile/i],
  ["recaptcha", /google\.com\/recaptcha\/(api2|enterprise)\/(anchor|bframe)|<[a-z]+[^>]+class=["'][^"']*g-recaptcha/i],
  ["hcaptcha", /hcaptcha\.com\/captcha|<[a-z]+[^>]+class=["'][^"']*h-captcha/i],
  // A snapshot lists an iframe by its accessible name.
  ["captcha-iframe", /\biframe\b[^\n]{0,60}"[^"\n]*(recaptcha|hcaptcha|turnstile|cloudflare security challenge|security challenge)[^"\n]*"/i],
];

// Header text is the one marker that is always a hit.
const HEADER_MARKER = /cf-mitigated\s*:\s*challenge/i;

// [id, pattern, cue]: `cue`, when present, must also match somewhere in the text.
const PHRASES = [
  ["verify-human", /verify(ing)?\s+(that\s+)?you\s+(are|'re)\s+(a\s+)?human/i],
  ["checking-browser", /checking\s+(your|if\s+the\s+site\s+connection\s+is)\s+(browser|secure)|performing\s+security\s+verification/i],
  ["not-a-robot", /\b(i\s*'?m|i\s+am)\s+not\s+a\s+robot\b|\bare\s+you\s+a\s+(robot|human)\b/i],
  ["press-and-hold", /press\s*(&|and)\s*hold\s+(to|the)\s+(confirm|button)/i],
  ["review-security", /needs\s+to\s+review\s+the\s+security\s+of\s+your\s+connection/i],
  ["just-a-moment", /just\s+a\s+moment/i, /cloudflare|ray\s+id|checking|verif|enable\s+javascript|security/i],
  ["security-check", /(complete|pass)\s+the\s+security\s+check|security\s+check\s+to\s+(access|continue)/i],
  // Italian
  ["verifica-umano", /verifica\s+(di\s+essere|che\s+(sei|tu\s+sia))\s+(un\s+)?(essere\s+)?(umano|una\s+persona)/i],
  ["conferma-persona", /conferm(i|a)\s+(di\s+essere|che\s+sei)\s+(un\s+)?(essere\s+umano|una\s+persona|umano)/i],
  ["verifichiamo-browser", /attend(i|ere)\s+mentre\s+verifichiamo|stiamo\s+verificando\s+(il\s+)?(tuo\s+)?browser|verifica\s+del\s+browser\s+in\s+corso/i],
  ["non-robot", /\bnon\s+sono\s+un\s+robot\b|\bsei\s+un\s+robot\b/i],
  ["abilita-js", /abilita\s+javascript\s+e\s+i\s+cookie\s+per\s+continuare/i],
  ["controllo-sicurezza", /controllo\s+di\s+sicurezza/i, /browser|verific|umano|persona|robot|connessione|captcha|cloudflare/i],
  ["un-momento", /^[^\n]{0,80}\bun\s+momento\b/im, /cloudflare|verific|browser|umano|persona|javascript|sicurezza/i],
];

// A challenge interstitial is a few hundred characters; this leaves room for a snapshot's tree
// syntax and a localised footer, and is far below any article.
const SHORT_TEXT_CHARS = 2500;
// The page title is the first line of a snapshot.
const HEAD_CHARS = 300;

function plain(text) {
  return String(text ?? "")
    .normalize("NFKD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/[\u2018\u2019]/g, "'")
    .replace(/[ \t\r\f\v]+/g, " ");
}

/**
 * @param {string} text
 * @returns {{ challenged: boolean, signal: string | null }}
 */
export function detectChallenge(text) {
  const body = plain(text);
  if (!body.trim()) return { challenged: false, signal: null };
  if (HEADER_MARKER.test(body)) return { challenged: true, signal: "marker:cloudflare" };
  const short = body.length <= SHORT_TEXT_CHARS;
  const head = body.slice(0, HEAD_CHARS);
  // Markers and phrases alike: a long page matches only in its head. The invisible reCAPTCHA v3
  // badge and an embedded Turnstile script are on ordinary long pages.
  for (const [vendor, re] of MARKERS) {
    if (re.test(short ? body : head)) return { challenged: true, signal: `marker:${vendor}` };
  }
  for (const [id, re, cue] of PHRASES) {
    if (cue && !cue.test(body)) continue;
    if (re.test(short ? body : head)) return { challenged: true, signal: `phrase:${id}` };
  }
  return { challenged: false, signal: null };
}

/** Every signal `detectChallenge` can return: the escalation side checks reports against it. */
export const CHALLENGE_SIGNALS = [...new Set([
  "marker:cloudflare",
  ...MARKERS.map(([v]) => `marker:${v}`),
  ...PHRASES.map(([id]) => `phrase:${id}`),
])];
