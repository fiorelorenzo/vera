// Every kind of notification, in both languages: the words approved for it, and the two limits whatever it is handed.
import { test } from "node:test";
import assert from "node:assert/strict";
import { notificationsIn, TEXT_MAX, TITLE_MAX } from "./notifications.mjs";
import { blockedNotice } from "../escalation/handoff.mjs";

const NOW = Date.parse("2026-12-24T10:00:00Z");

/** One call of every builder, with `long` wherever a person, a model or a page writes the words. */
const everyKind = (say, long) => [
  say.urgent({ title: long, detail: long, deadline: new Date(0), timeZone: "Europe/Rome" }),
  say.urgent({ title: null, label: long, source: "calendar", deadline: new Date(0), timeZone: "Europe/Rome" }),
  say.reply({ title: long, line: long }),
  say.reply({ title: long, failed: true }),
  say.reply({ title: long, line: long, temporary: true }),
  say.approval({ title: long, what: long }),
  say.chatQuestion({ title: long, question: long }),
  say.confirm({ host: `${"sub.".repeat(30)}example.com`, tool: "click", label: long }),
  say.confirm({ host: null, tool: "fill", label: long }),
  say.screen({ label: long, reason: long }),
  say.screenBlocked({ label: long, reason: long }),
  say.password({ host: `${"sub.".repeat(30)}example.com`, persona: long }),
  say.machineQuestion({ machine: long, question: long }),
  say.machineKey({ machine: long, secret: long, minutes: 100000 }),
  say.machineNews({ machine: long, title: long }),
  say.machineNews({ machine: long, problem: true, title: long }),
  say.question({ question: long }),
  say.codeQuestion({ question: long }),
  say.codeQuestion({ about: { kind: "release", title: long, facts: [{ type: "checks", passed: 3, failed: 0 }] }, question: long }),
  say.codeQuestion({ about: { kind: "choice", title: long }, question: long }),
  say.scheduleResult({ name: long, line: long }),
  say.scheduleFailed({ name: long, reason: long }),
  say.scheduleApproval({ name: long }),
  say.scheduleStopped({ name: long, reason: long }),
  say.scheduleOff({ name: long, reason: long }),
  say.artifacts([{ title: long, questions: 3, machine: long }]),
  say.artifacts(Array.from({ length: 12 }, () => ({ title: long }))),
  say.watchPrice({ title: long, price: 123456789.5, limit: 999999999, currency: "€" }),
  say.watchChanged({ title: long }),
  say.watchContains({ title: long, value: long }),
  say.watchStopped({ title: long }),
  say.usage({ name: long, percent: 95, window: "7d", resetsAt: "2026-12-28T08:00:00Z", who: long, now: NOW, timeZone: "Europe/Rome" }),
  say.signIn({ service: long }),
  say.signedOut({ name: long }),
  say.outside({ kind: "connected", app: long }),
  say.outside({ kind: "trying", app: long }),
  say.outside({ kind: "unusual", app: long }),
  say.outside({ kind: "ending", app: long }),
  say.outside({ kind: "machine", app: long }),
  say.health({ parts: [say.part.connector(long)] }),
  say.health({ parts: [say.part.service(long)] }),
  say.health({ parts: Array.from({ length: 12 }, () => say.part.runner(long)) }),
  say.memory({ open: 123456 }),
  say.codeNotice({ kind: "stopped", subject: long }),
  say.filedDigest({ titles: Array.from({ length: 12 }, () => long) }),
];

test("no kind passes 40 characters of title or 90 of text, in Italian or English, whatever it is handed", () => {
  for (const locale of ["it", "en"]) {
    for (const long of ["a sentence that goes on and on ".repeat(20), "x".repeat(600), "**bold** [a link](https://example.com/very/long/path) -> ".repeat(20)]) {
      for (const [index, { from, text }] of everyKind(notificationsIn(locale), long).entries()) {
        const where = `${locale} #${index}`;
        assert.ok(from.length > 0 && from.length <= TITLE_MAX, `${where} title (${from.length}): ${from}`);
        assert.ok(text.length > 0 && text.length <= TEXT_MAX, `${where} text (${text.length}): ${text}`);
      }
    }
  }
});

test("each kind says its subject and one fact, in the approved words", () => {
  const say = notificationsIn("it");
  const said = ({ from, text }) => [from, text];
  assert.deepEqual(
    [
      say.reply({ title: "Demo con Ada", line: "Ada propone giovedì alle 15. Sei libero." }),
      say.reply({ title: "Report vendite di novembre", failed: true }),
      say.approval({ title: "Demo con Ada", what: "mail a Ada Byron" }),
      say.chatQuestion({ title: "Post di gennaio", question: "Quale immobile nel prossimo post?" }),
      say.confirm({ host: "linkedin.com", tool: "click", label: "Pubblica" }),
      say.screen({ label: "AWS", reason: "servono password e codice MFA" }),
      say.password({ host: "github.com", persona: "Vera" }),
      say.scheduleResult({ name: "Controllo serale", line: "2 mail da leggere." }),
      say.scheduleFailed({ name: "Controllo serale", reason: "il modello non risponde" }),
      say.artifacts([{ title: "Il volto di Vera", questions: 3 }]),
      say.usage({ name: "Claude", percent: 95, window: "7d", resetsAt: "2026-12-28T08:00:00Z", now: NOW, timeZone: "Europe/Rome" }),
      say.signIn({ service: "Claude" }),
      say.signedOut({ name: "Google Work" }),
      say.watchPrice({ title: "Volo Lisbona", price: 89, limit: 100, currency: "€" }),
      say.machineKey({ machine: "laptop-2", secret: "github-token", minutes: 10 }),
      say.codeQuestion({ about: { kind: "release", title: "Modelli sul piano della persona", facts: [{ type: "checks", passed: 4, failed: 0 }] }, question: "?" }),
      say.memory({ open: 3 }),
    ].map(said),
    [
      ["Demo con Ada", "Ada propone giovedì alle 15. Sei libero."],
      ["Report vendite di novembre", "Risposta interrotta. Da rilanciare."],
      ["Demo con Ada", "Da approvare: mail a Ada Byron."],
      ["Post di gennaio", "Quale immobile nel prossimo post?"],
      ["Conferma su linkedin.com", 'Clic su "Pubblica".'],
      ["Schermo: AWS", "Servono password e codice MFA."],
      ["Password per github.com", "Da scrivere nella scheda di Vera."],
      ["Controllo serale", "2 mail da leggere."],
      ["Controllo serale non riuscito", "Il modello non risponde."],
      ["Il volto di Vera", "Da guardare, 3 domande."],
      ["Claude al 95%", "Limite settimanale, si azzera lunedì alle 9."],
      ["Claude da ricollegare", "Tra qualche ora smette di rispondere."],
      ["Google Work scollegato", "Serve un nuovo accesso."],
      ["Volo Lisbona a 89 €", "Sotto i 100 € che avevi chiesto."],
      ["Chiave per laptop-2", "github-token. Scade tra 10 minuti."],
      ["Pubblicare in produzione?", "Modelli sul piano della persona, controlli superati."],
      ["3 domande sulla memoria", "Informazioni che si contraddicono."],
    ],
  );
});

test("a browser that was taken back with something waiting says what is blocked; the person's own control running out says nothing", async () => {
  const deps = { getTenant: () => ({ locale: { default: "en" }, servers: [] }), listProfiles: async () => ({ enabled: false }) };
  assert.equal(await blockedNotice({ profile: "work", requestedBy: "person", reason: "look" }, deps), null);
  assert.deepEqual(await blockedNotice({ profile: "work", requestedBy: "vera", reason: "password needed." }, deps), { from: "Screen closed: work", text: "Still waiting: password needed." });
});
