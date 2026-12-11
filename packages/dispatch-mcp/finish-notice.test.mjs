// LOR-1143: what a finished run's note shows the person. A research note used to be a heading whose question was cut mid-sentence, then the report; the push and the toast showed only that
// heading, so the person read a question and never the answer. The note now carries the answer on every surface.
import { test } from "node:test";
import assert from "node:assert/strict";
import { chatStrings } from "@assistant/core/chat-strings.mjs";
import { REPORT_IN_CHAT_CHARS, SUBJECT_CHARS, finishNotice, reportInChat } from "./finish-notice.mjs";

const it = chatStrings("it");
const QUESTION =
  "Qual è l'ultima versione stabile (non rc, non pre-release) di LibreChat (github.com/danny-avila/LibreChat) ad oggi, 3 dicembre 2026, e in che data è stata pubblicata? Rispondi in due righe in italiano, con il link alla fonte.";
const REPORT = [
  "**Risposta**",
  "L'ultima versione stabile di LibreChat è la **v0.8.9**, pubblicata il **17 novembre 2026**. È arrivata dopo la v0.8.9-rc1 del 26 ottobre 2026.",
  "Fonte: https://www.librechat.ai/changelog/v0.8.9",
  "",
  "**Come ho interpretato la domanda.** Ho considerato stabile una release con tag senza suffisso `-rcN`.",
].join("\n");
const base = { strings: it, kind: "research", identifier: "research-9fff4a42", exitCode: 0, outcome: it.outcomeFinished, elapsed: "1 min", subject: QUESTION };

test("the note of a finished research is its heading and then the whole answer", () => {
  const { text } = finishNotice({ ...base, report: REPORT });
  const [heading, blank, ...rest] = text.split("\n");
  assert.match(heading, /^Ricerca completata dopo 1 min: Qual è l'ultima versione stabile/);
  assert.equal(blank, "");
  assert.equal(rest.join("\n"), REPORT, "the report arrives as the agent wrote it, from its first line to its last");
});

test("the question in the heading is a marked excerpt of it, cut at a word: never a sentence that stops", () => {
  const [heading] = finishNotice({ ...base, report: REPORT }).text.split("\n");
  const shown = heading.slice("Ricerca completata dopo 1 min: ".length);
  assert.ok(shown.endsWith("…"), shown);
  assert.ok(shown.length <= SUBJECT_CHARS);
  const words = shown.slice(0, -1);
  assert.ok(QUESTION.startsWith(words) && QUESTION[words.length] === " ", `cut inside a word: ${shown}`);
  assert.equal(finishNotice({ ...base, subject: "Confronta i due proxy", report: REPORT }).text.split("\n")[0], "Ricerca completata dopo 1 min: Confronta i due proxy", "a short question is shown whole, with no mark");
});

test("a multi-line question is one line in the heading", () => {
  const [heading, blank] = finishNotice({ ...base, subject: "Prima riga.\n\nSeconda riga, con il contesto.", report: REPORT }).text.split("\n");
  assert.equal(heading, "Ricerca completata dopo 1 min: Prima riga. Seconda riga, con il contesto.");
  assert.equal(blank, "");
});

test("a push and a toast lead with the answer, not the question", () => {
  const { preview } = finishNotice({ ...base, report: REPORT });
  const [first, second] = preview.split("\n");
  assert.equal(first, "Ricerca completata dopo 1 min");
  assert.match(second, /^Risposta$/);
  assert.match(preview, /L'ultima versione stabile di LibreChat è la v0\.8\.9/);
  assert.ok(!preview.includes("Qual è"), "the question is not what a lock screen shows");
  assert.ok(!preview.includes("**"), "plain text");
});

test("a report longer than the chat carries is cut at a paragraph, says it is the start, and says where the whole of it is", () => {
  const paragraphs = Array.from({ length: 40 }, (_, i) => `Paragrafo ${i + 1}: ${"parola ".repeat(80).trim()}.`);
  const report = paragraphs.join("\n\n");
  assert.ok(report.length > REPORT_IN_CHAT_CHARS);
  const { text, preview } = finishNotice({ ...base, report });
  assert.ok(text.endsWith(`\n${it.reportExcerpt}`), "the note names the panel last");
  const shown = text.slice(text.indexOf("\n\n") + 2, text.length - it.reportExcerpt.length - 2);
  assert.ok(shown.length <= REPORT_IN_CHAT_CHARS);
  assert.ok(paragraphs.includes(shown.split("\n\n").at(-1)), "the last paragraph shown is a whole one");
  assert.ok(report.startsWith(shown));
  assert.ok(preview.split("\n").length > 1 && !preview.includes(it.reportExcerpt));
});

test("a report that fits is never marked as an excerpt; one character over is", () => {
  const report = "x".repeat(REPORT_IN_CHAT_CHARS);
  assert.ok(!finishNotice({ ...base, report }).text.includes(it.reportExcerpt));
  assert.equal(reportInChat(report).cut, false);
  assert.equal(reportInChat(`${report}.`).cut, true);
});

test("a cut inside a fenced code block closes it, or the line that follows would be swallowed by it", () => {
  const report = `${"intro\n\n".repeat(200)}\`\`\`\n${"codice\n".repeat(1500)}\`\`\`\n\nfine`;
  const cut = reportInChat(report);
  assert.ok(cut.cut);
  assert.equal((cut.text.match(/^```/gm) ?? []).length % 2, 0, "every fence it opens, it closes");
  assert.ok(cut.text.endsWith("```"));
  const { text } = finishNotice({ ...base, report });
  assert.ok(text.endsWith(`\`\`\`\n\n${it.reportExcerpt}`), "the note about the excerpt stands outside the fence");
});

test("a research that left no report says so, in the note and in the preview", () => {
  const { text, preview } = finishNotice({ ...base, report: "" });
  assert.equal(text.split("\n").slice(1).join("\n"), `\n${it.noReport}`);
  assert.equal(preview, "Ricerca completata dopo 1 min\nNessun report prodotto. La traccia è in run_output.");
});

test("a research that failed says why, ahead of whatever the agent last said", () => {
  const { text, preview } = finishNotice({ ...base, exitCode: 3, failure: "omp is not signed in.", report: "Parziale." });
  const lines = text.split("\n");
  assert.match(lines[0], /^Ricerca fallita \(uscita 3\) dopo 1 min: /);
  assert.deepEqual(lines.slice(1), ["", "omp is not signed in.", "", "Parziale."]);
  assert.equal(preview, "Ricerca fallita (uscita 3) dopo 1 min\nomp is not signed in.\nParziale.");
});

test("an assignment's note keeps its heading and its report, and leaves its preview to the sender", () => {
  const out = finishNotice({ strings: it, kind: "task", identifier: "task-1a2b", exitCode: 0, outcome: it.outcomeFinished, elapsed: "2 min", subject: "repo: sistema il test", report: "Fatto: la PR è aperta." });
  assert.equal(out.text, "Incarico **task-1a2b** completato dopo 2 min: repo: sistema il test\n\nFatto: la PR è aperta.");
  assert.equal(out.preview, undefined);
});
