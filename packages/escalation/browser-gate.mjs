#!/usr/bin/env node
// LOR-240: the classifier behind the confirmation gate for an irreversible or money-moving action
// taken through a logged-in browser profile.
//
// "That rule exists already and the assistant cannot ask it of itself" is the whole problem
// this file solves: the model can be told to confirm before clicking a payout button, and it
// can also be the thing that clicks the payout button, so a rule that only lives in a system
// prompt is not a control (skill://moving-work-out-of-the-model: "a prompt-only gate is not a
// gate"). `classifyAction` is plain regex over a description string and runs whether or not the
// model cooperates.
//
// The question itself is no longer asked from here: a gated browser call is asked in the chat,
// inside the live browser card, through the head's own tool-approval pause
// (`browser-guard/chat-approval-hook.mjs`, `browser-gate-route.mjs`'s `preflight` and
// `chatDecision`). This file keeps the classifier, the policy the shim pre-filters with and the
// health probe the handoff uses.
import { judgeCall } from "../browser-guard/gate-rules.mjs";

// Same env var `server.mjs` binds its own listener to: a spawned throwaway instance (a test,
// or a manual proof run) must check ITS OWN health here, never the live service's 8321.
// Read when asked, not at load: a server started on port 0 learns its port only once it listens.
const escalationHealthUrl = () => `http://127.0.0.1:${Number(process.env.ESCALATION_PORT) || 8321}/health`;

// The six classes LOR-240 names, verbatim. Reading and test-mode work matches none of these
// and passes through untouched, which is the point: nothing here is an allowlist that has to
// enumerate every safe action, only a denylist of the ones that are not.
//
// Each class carries the Italian wording next to the English one (LOR-528): the profiles are
// logged into Italian banks and shops, where the button says "Conferma bonifico", not "Confirm
// transfer". Patterns that would also match harmless text are anchored on purpose: a bare
// `ordina` is the sort menu ("Ordina per prezzo") as often as the place-order button, so it
// only matches as a whole label or with `ora`/`adesso`; `paga` is not `busta paga` (a payslip)
// and never `pagina`. The accepted misses are written down in `browser-gate.it.test.mjs`.
const CLASSES = {
  liveMode: /\b(live[\s-]?mode|go[\s-]?live|activate\s+live)\b|\bmodalit[àa]\s+live\b|\b(vai|passa)\s+(in|alla)\s+produzione\b/i,
  payoutOrBank: /\b(payout|pay\s*out|bank\s*(account|details)|routing\s*number|iban|wire\s*transfer)\b|\b(bonifico|bonifici|giroconto|prelievo|preleva|coordinate\s+bancarie)\b/i,
  refund: /\brefund|\brimbors|\bstorno\b/i,
  deletion: /\b(delete|destroy|permanently\s*remove)\b|\belimin(a|are|azione)\b|\bcancella\s+(il\s+|l')?(account|profilo|definitivamente|tutto)\b|\b(chiudi|disattiva)\s+(il\s+|l')?(account|profilo|conto)\b|\bannulla\s+(l')?\s*abbonamento\b|\bdisdici\b/i,
  keyRotation: /\bkey\s*rotation\b|\b(rotat|regenerat)(e|ing|ed)\b[^.]{0,20}\bkey\b|\brevoke\b[^.]{0,20}\b(key|token|credential)\b|\b(ruota|rigenera|revoca)\s+(la\s+|il\s+)?(chiave|token|credenziali?)\b/i,
  sendOnBehalf: /\b(send|post|publish|submit|reply)\b[^.]{0,30}\b(email|message|dm|tweet|linkedin|post)\b|\b(invia|manda|pubblica|rispondi)\b[^.]{0,30}\b(email|mail|messaggio|post|tweet|dm)\b/i,
  purchase: /\b(pay\s+now|place\s+(your\s+)?order|buy\s+now|confirm\s+(the\s+)?(order|purchase|payment))\b|(?<!\b(?:busta|buste|cedolino|cedolini)\s)\bpaga(re)?\b|\bpagament[oi]\b|\bacquista\b|\bcompra\s+(ora|adesso|subito)\b|\bconferma\s+(l')?\s*(ordine|acquisto|pagamento)\b|\b(completa|effettua)\s+(l')?\s*(ordine|acquisto)\b|\bprocedi\s+(al|con\s+il)\s+(pagamento|checkout|acquisto)\b|\bvai\s+(alla\s+cassa|al\s+pagamento)\b|(?:^|["'])abbonati(?=\s*["'.!]|\s*$|\s+(ora|adesso|subito|alla|al)\b)|\bordina(?=\s*["'.!]|\s*$|\s+(ora|adesso|subito|e\s+paga)\b)/i,
};

// The typographic apostrophe is what keyboards and CMSs produce in "Conferma l’ordine"; the
// patterns are written with the straight one, so both are folded before any matching.
function typoApostrophe(text) {
  return String(text ?? "").replace(/[\u2018\u2019\u02bc]/g, "'");
}

// Deterministic, no model call: the same description always classifies the same way, which is
// what makes this a gate and not a suggestion.
export function classifyAction(description) {
  description = typoApostrophe(description);
  for (const [cls, pattern] of Object.entries(CLASSES)) {
    if (pattern.test(description)) return { gated: true, class: cls };
  }
  return { gated: false, class: null };
}

// A money or destructive surface, matched against the pages the profile has open. LOR-594: this no longer decides
// a click, a keystroke or a navigation; it reads only for the three tools that carry no label and can do anything
// (`evaluate_script`, `upload_file`, `fill_secret`, see `browser-guard/gate-rules.mjs`). It was the cause of a
// question for every click while a billing tab was open, and a navigation to an invoice page was asked about
// because `/billing` matched the `//` of the scheme.
//
// It is a denylist, deliberately: enumerating every safe page is impossible.
// Each entry has a stable `name`: an approval remembers the names of the rules that matched the
// call he said yes to (`matchedRules`), so a name must never be reused for another pattern and
// order does not matter.
const RISKY_SURFACE = [
  { name: "stripe-dashboard", re: /dashboard\.stripe\.com/i },
  { name: "paypal", re: /\bpaypal\.com/i },
  { name: "bank-names", re: /\b(bank|banking|intesa|unicredit|revolut|wise\.com|n26)\b/i },
  { name: "money-paths", re: /\/(payouts?|refunds?|transfers?|withdrawals?)\b/i },
  { name: "billing-paths", re: /\/(billing|payment|payments|checkout|subscriptions?)\b/i },
  { name: "settings-danger", re: /\/settings\/(danger|billing|payment)/i },
  { name: "ai-console-billing", re: /(app|api|platform)\.(anthropic|openai)\.com\/settings\/(billing|keys)/i },
  { name: "cloud-console", re: /console\.(aws|cloud)\./i },
  { name: "api-keys", re: /\/api-?keys?\b|\/credentials\b/i },
  // Italian (LOR-528): banks and payment apps by name, the same paths and page titles in the
  // language the profiles' pages actually use. `\b` here is ASCII-only, so every word is bare
  // ASCII; `pagina`, `ordinamento` and `acquisti recenti` stay out on purpose.
  { name: "it-bank-names", re: /\b(intesa\s*sanpaolo|poste\s*italiane|postepay|bancoposta|fineco|bper|mediolanum|monte\s+dei\s+paschi|satispay|nexi|home\s*banking|internet\s*banking)\b/i },
  { name: "it-money-paths", re: /\/(pagament[oi]|bonific[oi]|rimbors[oi]|prelievi?|cassa|abbonament[oi]|fatturazione|chiavi-api|elimina-(account|profilo))\b/i },
  { name: "it-money-words", re: /\b(bonific[oi]|pagament[oi]|giroconto|rimbors[oi]|prelievo)\b|\b(conferma|elimina)\s+(il\s+|l')?(ordine|acquisto|account|profilo)\b/i },
];

const judgement = () => ({ classes: Object.entries(CLASSES), risky: RISKY_SURFACE });

// What the shim in front of `chrome-devtools-mcp` asks for: one verdict from the tool's name, its arguments, the
// element it acts on (the label the shim read from the last `take_snapshot`) and the open pages. Deterministic, no
// model call, one copy: the shim runs the same `judgeCall` on the patterns `browserPolicy` serves.
// `facts` is `{tool, args, surface, pageUrls, target}`; the last two are optional.
export function classifyBrowserAction(facts = {}) {
  const [first] = judgeCall(facts, judgement());
  return first ? { gated: true, class: first.class } : { gated: false, class: null };
}

// The same patterns, as strings, for the one caller that cannot import this file: the shim
// inside the LibreChat container. It runs `judgeCall` on them, so a benign click keeps working when
// this service is down while a call that matches still fails closed. The authoritative verdict is
// always `classifyBrowserAction` here, on the same facts.
export function browserPolicy() {
  return {
    classes: Object.fromEntries(Object.entries(CLASSES).map(([k, re]) => [k, re.source])),
    risky: RISKY_SURFACE.map(({ re }) => re.source),
  };
}

// Every rule that matches this call, as stable names (`class:<name>`, `risky:<name>`, `page:action-path`,
// `value:card`, `field:payment`, `label:send`, `label:commit-on-action-page`, see `gate-rules.mjs`). `classifyBrowserAction` answers with the
// first hit only; this is the whole set, which is what a remembered approval is checked against
// (`call-binding.mjs`, LOR-513): a yes covers a call only if every rule matching it also matched the call he said
// yes to, so an approved `sendOnBehalf` never covers a call that also says `buy now`.
export function matchedRules(facts = {}) {
  return [...new Set(judgeCall(facts, judgement()).map((h) => h.rule))];
}

export async function escalationHealthy() {
  try {
    const res = await fetch(escalationHealthUrl(), { signal: AbortSignal.timeout(3000) });
    if (!res.ok) return false;
    const body = await res.json();
    return body.ok === true;
  } catch {
    return false;
  }
}

// --- CLI, for proving each piece independently ----------------------------------------------

async function main() {
  const [cmd, ...args] = process.argv.slice(2);
  switch (cmd) {
    case "classify": {
      console.log(JSON.stringify(classifyAction(args.join(" "))));
      break;
    }
    default:
      console.error("usage: browser-gate.mjs classify <text...>");
      process.exitCode = 2;
  }
}

if (import.meta.url === `file://${process.argv[1]}`) {
  main().catch((e) => {
    console.error(e.stack || e.message);
    process.exitCode = 1;
  });
}
