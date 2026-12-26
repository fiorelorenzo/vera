import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { chatStrings } from "../../render/chat-strings.mjs";
import { createGateBroker } from "../escalation/gate-store.mjs";
import { detectLanguage } from "./language.mjs";
import { mayAnswer, replyTo } from "./run-tools.mjs";
import { createCodeService } from "./service.mjs";
import { fakeTracker } from "./tracker.fixture.mjs";

const ENGLISH = { title: "Export the table to a file", description: "The button should be on the page, and the file must have all of the rows." };
const ITALIAN = { title: "Esportare la tabella in un file", description: "Il bottone deve stare nella pagina e il file contiene tutte le righe della tabella." };
const FRENCH = { title: "Exporter le tableau dans un fichier", description: "Le bouton doit être sur la page et le fichier contient des lignes pour les clients." };

test("the language of a text is read from its function words, and is left unsaid where they do not tell", () => {
  assert.equal(detectLanguage(`${ENGLISH.title}\n${ENGLISH.description}`), "en");
  assert.equal(detectLanguage(`${ITALIAN.title}\n${ITALIAN.description}`), "it");
  assert.equal(detectLanguage(`${FRENCH.title}\n${FRENCH.description}`), "fr");
  assert.equal(detectLanguage("Fix export CSV"), null);
  assert.equal(detectLanguage("per the"), null, "two languages alike");
  // Code, addresses and identifiers are nobody's words.
  assert.equal(detectLanguage("Errore\n```\nthe and of to is are with for this\n```\n`the of and` https://example.com/the/and/of the_and.of theAndOf"), null);
});

async function setup(t, { language, cards = {}, tracker: kind } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "code-language-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const tracker = fakeTracker();
  const made = [];
  Object.assign(tracker, {
    describeCard: async (id) => ({ ...cards[id], comments: [] }),
    readSource: async () => ({ identifier: "APP-1", url: "https://linear.app/x/issue/APP-1", teamId: "t", labels: [], teamLabels: [] }),
    createIssue: async (input) => (made.push(input), { id: input.id, identifier: `APP-${made.length + 9}`, url: "https://linear.app/x/issue/APP-9" }),
  });
  const questions = createGateBroker({ dir: () => join(dir, "gates") });
  const project = { id: "app", installation: "lin", language, repos: [{ repo: "acme/app", branch: "main" }], delivery: {} };
  const service = createCodeService({ stateDir: dir, owner: "ada@example.com", installations: [{ id: "lin", tracker: kind }], trackers: new Map([["lin", tracker]]), projects: [project], questions, strings: chatStrings("it").code, appUrl: (path) => `https://vera.example.com${path}`, notify: () => {} });
  /** Delegates the card, runs it and lets it fail, which says one of the service's sentences on it. */
  const failed = async (id) => {
    service.board.enqueue({ installation: "lin", project: "app", delivery: `${id}-${tracker.data.applied.length}`, card: { id, identifier: id, title: cards[id]?.title, priority: 1, createdAt: "2026-01-01T00:00:00Z" } });
    await service.tick();
    const claim = await service.board.assign({ runner: "r", capacity: 1 });
    service.tools.failed(claim, "boom");
    await service.tick();
    return tracker.data.applied.at(-1).body;
  };
  return { service, questions, tracker, made, failed, language: (id) => service.store.state.cards[`lin:${id}`].language };
}

test("on an Italian installation an English card is written to in English, an Italian one in Italian, and the person is asked in Italian", async (t) => {
  const run = await setup(t, { cards: { en: ENGLISH, it: ITALIAN, fr: FRENCH } });
  assert.match(await run.failed("en"), /^The run could not finish this card: boom\.$/);
  assert.match(await run.failed("it"), /^Il lavoro non è riuscito/);
  // A language with no sentences of its own gets the English ones.
  assert.match(await run.failed("fr"), /^The run could not finish/);
  assert.deepEqual([run.language("en"), run.language("it"), run.language("fr")], ["en", "it", "fr"]);
});

test("a card that does not say takes the project's language, else English; a project that sets one overrides the card", async (t) => {
  const run = await setup(t, { cards: { bare: { title: "CSV" }, it: ITALIAN, later: { title: "CSV" } } });
  assert.match(await run.failed("bare"), /^The run/);
  await run.failed("it");
  assert.match(await run.failed("later"), /^Il lavoro/, "what the project's cards are");
  assert.equal(run.language("bare"), "en");

  const fixed = await setup(t, { language: "it", cards: { en: ENGLISH } });
  assert.match(await fixed.failed("en"), /^Il lavoro/);
});

test("a card keeps the language it was given, whatever its words become", async (t) => {
  const cards = { c1: { ...ENGLISH } };
  const run = await setup(t, { cards });
  await run.failed("c1");
  Object.assign(cards.c1, ITALIAN);
  assert.match(await run.failed("c1"), /^The run/);
});

test("a finding beside an English card is filed in English and asked about in Italian; a plan's cards are as they were written", async (t) => {
  const run = await setup(t, { cards: { c1: ENGLISH } });
  run.tracker.searchIssues = async () => [];
  run.service.board.enqueue({ installation: "lin", project: "app", delivery: "d", card: { id: "c1", identifier: "APP-1", priority: 1, createdAt: "2026-01-01T00:00:00Z" } });
  await run.service.tick();
  const claim = await run.service.board.assign({ runner: "r", capacity: 1 });
  await run.service.findings.report(claim, { kind: "feature", severity: "low", basis: "ran", title: "Export to CSV", observed: "There is none.", needed: "One.", doneWhen: "It is there." });
  const [asked] = (await run.questions.list({})).gates;
  assert.match(asked.question, /Creo una scheda/);
  assert.equal(asked.options[0], "Crea la scheda");
  assert.match(asked.form.requestedSchema.properties.description.default, /^\*\*Observed\.\*\* There is none\./);

  await run.service.propose({ email: "ada@example.com" }, { beside: "APP-1", title: "Il passo dopo", cards: [{ title: "Import a file", description: "From the same page." }] });
  const plan = (await run.questions.list({})).gates.find((gate) => gate.form.about.kind === "plan");
  await run.questions.resolve({ gateId: plan.id, resolution: plan.options[0] });
  await run.service.tick();
  assert.deepEqual([run.made.at(-1).title, run.made.at(-1).description], ["Import a file", "From the same page."]);
});

const ASKED = { question: "Quale dei due?", options: ["Il primo", "Il secondo"] };
const BOTH = { ...ASKED, cardQuestion: "Which of the two?", cardOptions: ["The first", "The second"] };

/** A run on the card `c1` with its session, ready to ask. */
async function running(t, cards = { c1: ENGLISH }, { tracker } = {}) {
  const run = await setup(t, { cards, tracker });
  run.service.board.enqueue({ installation: "lin", project: "app", delivery: "d", sessionId: "s1", card: { id: "c1", identifier: "APP-1", priority: 1, createdAt: "2026-01-01T00:00:00Z" } });
  await run.service.tick();
  const claim = await run.service.board.assign({ runner: "r", capacity: 1 });
  const shown = async () => {
    await run.service.tick();
    return run.tracker.data.applied.filter((entry) => entry.content?.type === "elicitation").at(-1).content.body;
  };
  const gates = async () => (await run.questions.list({})).gates;
  return { ...run, claim, shown, gates };
}

test("a question is asked of the person in Italian and shown on an English card in English, and either option label answers it", async (t) => {
  for (const reply of ["the second.", "Il secondo"]) {
    const run = await running(t);
    assert.equal((await run.service.tools.ask(run.claim, BOTH)).ok, true);
    const [gate] = await run.gates();
    assert.deepEqual([gate.question, gate.options], ["APP-1: Quale dei due?", ASKED.options]);
    assert.equal(await run.shown(), "APP-1: Which of the two?\n\n- The first\n- The second");
    assert.equal(replyTo(run.service.store.state.cards["lin:c1"].ask, reply).split("\n")[0], "Il secondo", reply);
  }
});

test("answered in Vera, the run is given the person's option; a card in the person's language needs the question once", async (t) => {
  const run = await running(t);
  await run.service.tools.ask(run.claim, BOTH);
  const [gate] = await run.gates();
  await run.questions.resolve({ gateId: gate.id, resolution: "Il primo" });
  await run.service.tick();
  assert.equal(run.service.store.state.cards["lin:c1"].ask.answer, "Il primo");

  const italian = await running(t, { c1: ITALIAN });
  assert.equal((await italian.service.tools.ask(italian.claim, ASKED)).ok, true);
  assert.equal(await italian.shown(), "APP-1: Quale dei due?");
});

test("a question in one language only is refused once, then the session says where to answer it, in the card's language", async (t) => {
  const run = await running(t);
  const refused = await run.service.tools.ask(run.claim, { ...BOTH, cardOptions: ["The first"] });
  assert.equal(refused.ok, false);
  assert.match(refused.say, /cardQuestion.*cardOptions.*English/);
  assert.deepEqual(await run.gates(), []);
  assert.equal((await run.service.tools.ask(run.claim, ASKED)).ok, true);
  const [gate] = await run.gates();
  assert.equal(await run.shown(), `APP-1: I have a question for you. Read and answer it in Vera: https://vera.example.com/c/new?ask=${gate.id}`);
});

test("the card's comment carries the context too, in the card's language, and a context too long ends with a mark", async (t) => {
  const run = await running(t);
  const context = `Il contesto. ${"x".repeat(9000)}`;
  const refused = await run.service.tools.ask(run.claim, { ...BOTH, context });
  assert.equal(refused.ok, false);
  assert.match(refused.say, /cardContext/);
  assert.equal((await run.service.tools.ask(run.claim, { ...BOTH, context, cardContext: "The first is cheaper." })).ok, true);
  assert.match(await run.shown(), /Which of the two\?\n\nThe first is cheaper\.\n\n- The first\n- The second$/);
  const [gate] = await run.gates();
  assert.ok(gate.question.endsWith("x…"), "the cut is marked");
});

test("a reply names an option only where one and no other has its words, and the words go along", () => {
  const ask = { options: ["Remove", "Delete"], cardOptions: ["Elimina", "Elimina"] };
  assert.equal(replyTo(ask, "Elimina"), "Elimina");
  assert.equal(replyTo({ options: ["Sì", "No"], cardOptions: ["No", "Yes"] }, "No"), "No", "one list says one, the other another");
  assert.equal(replyTo({ options: ["Il primo", "Il secondo"], cardOptions: ["The second", "The first"] }, "The first"), "Il secondo\n\nWritten on the card: The first");
  assert.equal(replyTo(ask, "Remove"), "Remove");
  assert.ok(mayAnswer({ to: "bo@example.com" }, "ada@example.com", "Ada@example.com"));
  assert.ok(!mayAnswer({ to: "bo@example.com" }, "cara@example.com", "ada@example.com"));
});

test("on a GitHub issue a question left in one language links to Vera and names no gate", async (t) => {
  const run = await running(t, { c1: ENGLISH }, { tracker: "github" });
  await run.service.tools.ask(run.claim, ASKED);
  await run.service.tools.ask(run.claim, ASKED);
  assert.equal(await run.shown(), "APP-1: I have a question for you. Read and answer it in Vera: https://vera.example.com/");
});

/** Titles with the first line of a description, as cards are written: technical ones and short ones among them. */
const CARDS = {
  en: [
    "Rate limit per IP and per key", "Timeout per request per user", "Make non-blocking, non-critical checks", "Fix flaky CI", "Bump node to 22",
    "Add dark mode to the settings page", "CSV export drops the last row\nThe export should have all of the rows.", "Do not send the email twice", "Cache per tenant", "Come back to the list after saving",
    "Remove the DAL layer", "Login fails with SSO\nUsers can not sign in when the token is expired.", "Retry on 429", "One-off script for the backfill", "Sort by date",
    "Show a spinner while loading", "Pros and cons of server-side rendering", "Document the webhook\nIt must be clear which events are sent.", "Use a queue for the jobs", "The search is slow on large accounts",
  ],
  it: [
    "Aggiungere il tema scuro alle impostazioni", "Il login con SSO non funziona\nGli utenti non possono entrare quando il token è scaduto.", "Correzione del bug di esportazione", "Errore nel salvataggio della scheda", "Aggiornare node alla 22",
    "Limite di richieste per IP e per chiave\nIl limite deve valere per ogni chiave.", "La ricerca è lenta con gli account grandi", "Non inviare la mail due volte", "Mostrare uno spinner durante il caricamento", "Ordinare per data",
    "Rimuovere il vecchio endpoint", "Il file esportato non ha l'ultima riga", "Cache per ogni tenant\nUna cache che si svuota quando cambia la configurazione.", "Timeout sulla coda dei lavori", "Documentare il webhook\nDeve essere chiaro quali eventi sono inviati.",
    "Script una tantum per il backfill", "La pagina delle fatture mostra il totale sbagliato", "Permettere di annullare un invio", "Tradurre i messaggi di errore della procedura", "Pulizia dei rami dopo il merge",
  ],
};

test("forty cards as they are written are read in their own language or not at all, never the other", () => {
  for (const [language, cards] of Object.entries(CARDS)) {
    for (const card of cards) assert.ok([language, null].includes(detectLanguage(card)), `${card}: ${detectLanguage(card)}`);
    const read = cards.filter((card) => detectLanguage(card) === language).length;
    assert.ok(read >= 6, `${language}: only ${read} of ${cards.length} read`);
  }
});

test("a language fallen back on is read again from the card until something is written there", async (t) => {
  const cards = { c1: { title: "CSV" } };
  const run = await setup(t, { cards });
  run.service.board.enqueue({ installation: "lin", project: "app", delivery: "d", language: "en", detected: false, card: { id: "c1", identifier: "APP-1", priority: 1, createdAt: "2026-01-01T00:00:00Z" } });
  Object.assign(cards.c1, ITALIAN);
  await run.service.tick();
  const claim = await run.service.board.assign({ runner: "r", capacity: 1 });
  assert.equal((await run.service.tools.ask(claim, ASKED)).ok, true, "an Italian card, so once is enough");
  assert.equal(run.language("c1"), "it");
});
