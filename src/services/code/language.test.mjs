import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { chatStrings } from "../../render/chat-strings.mjs";
import { createGateBroker } from "../escalation/gate-store.mjs";
import { detectLanguage } from "./language.mjs";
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

async function setup(t, { language, cards = {} } = {}) {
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
  const service = createCodeService({ stateDir: dir, owner: "ada@example.com", installations: [{ id: "lin" }], trackers: new Map([["lin", tracker]]), projects: [project], questions, strings: chatStrings("it").code, notify: () => {} });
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
