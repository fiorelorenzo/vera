// The query patterns of skills/head/searching-the-company-drive, run against a fake of Google's Drive API (`tools/evals/drive-fake.mjs`) through the Drive reads of the
// pinned Google Workspace MCP server (`tools/evals/drive-tools.mjs`): every pattern the skill gives is a query Drive accepts and the server sends as written, and the
// steps it describes find and read the contract signed in 2025 of a company archive, once as a PDF with a text layer and once as a scan with no text at all.
import { after, before, describe, test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { ANNA, ARCHIVE, MARCO, SHARED_DRIVE } from "../../tools/evals/drive-archive.fixture.mjs";
import { createDriveFake, textLayerOf } from "../../tools/evals/drive-fake.mjs";
import { createDriveTools, hitsOf, isStructuredQuery } from "../../tools/evals/drive-tools.mjs";

const skill = readFileSync(new URL("../../skills/head/searching-the-company-drive/SKILL.md", import.meta.url), "utf8");
const patterns = Object.fromEntries(
  skill
    .match(/```text\n([\s\S]*?)```/)[1]
    .trim()
    .split("\n")
    .map((line) => [line.slice(0, line.indexOf(": ")), line.slice(line.indexOf(": ") + 2)]),
);
/** A pattern with its placeholders filled in. */
const query = (label, values) => patterns[label].replace(/<(\w+)>/g, (_, key) => values[key] ?? assert.fail(`${label} needs <${key}>`));

describe("the Drive query patterns of the skill", () => {
  let fake, base, anna;
  before(async () => {
    fake = createDriveFake(ARCHIVE);
    base = await fake.start();
    anna = createDriveTools({ baseUrl: base, email: ANNA });
  });
  after(() => fake.stop());

  test("every pattern is a query Drive accepts, sent to it as written", async () => {
    assert.deepEqual(Object.keys(patterns).toSorted(), ["both", "content", "folder", "inside", "name", "phrase", "since", "type"]);
    for (const label of Object.keys(patterns)) {
      const q = query(label, { word: "contratto", phrase: "contratto di fornitura", id: "fld-acme", date: "2025-01-01T00:00:00" });
      assert.ok(isStructuredQuery(q), `${label} would be wrapped as free text`);
      await anna.search_drive_files({ query: q, corpora: "allDrives" }); // a 400 from Drive throws
    }
  });

  test("the contract signed in 2025, a PDF with a text layer, is found by what it says and read", async () => {
    const found = await anna.search_drive_files({ query: query("both", { phrase: "contratto di fornitura", word: "2025" }), corpora: "allDrives" });
    const hits = hitsOf(found);
    // The year is in the text, not in the name. The older contract, the quote and the trashed draft are not what the query matches; the template and the
    // person's own notes are, so the right one is chosen from where it sits and what it is called.
    assert.deepEqual(hits.map((h) => h.name).toSorted(), ["Acme Srl - Contratto di fornitura.pdf", "Appunti trattativa Acme", "Modello contratto di fornitura"]);
    const chosen = hits.find((h) => h.name.startsWith("Acme"));
    const text = await anna.get_drive_file_content({ file_id: chosen.id });
    assert.match(text, /Firmato a Milano il 14 marzo 2025/);
    assert.match(text, /recesso con preavviso di 90 giorni/);
  });

  test("a broad content word fills a page, and one more condition narrows it to a few", async () => {
    const broad = await anna.search_drive_files({ query: query("content", { word: "contratto" }), corpora: "allDrives" });
    assert.equal(hitsOf(broad).length, 10);
    assert.match(broad, /nextPageToken: /);
    const narrow = await anna.search_drive_files({ query: query("both", { phrase: "contratto di fornitura", word: "2024" }), corpora: "allDrives" });
    assert.deepEqual(hitsOf(narrow).map((h) => h.name), ["Acme Srl - Contratto di fornitura (precedente).pdf"]);
  });

  test("a client's scanned contract is found through its folder, and a scan is downloaded, never read as text", async () => {
    // Searching by name or by words finds nothing of the 2025 scan: its name says nothing and Drive recognised none of its text.
    const byName = await anna.search_drive_files({ query: query("name", { word: "borea" }), corpora: "allDrives" });
    assert.match(byName, /^No files found/);
    const byPhrase = await anna.search_drive_files({ query: query("phrase", { phrase: "contratto di servizio" }), corpora: "allDrives" });
    assert.deepEqual(hitsOf(byPhrase).map((h) => h.name), ["scan0017.pdf"], "only the 2023 scan, whose text Drive recognised");

    // The folder route of the skill: look the client's folder up, then list it, then list the folder inside it.
    const folders = hitsOf(await anna.search_drive_files({ query: query("folder", { word: "borea" }), corpora: "allDrives" }));
    assert.deepEqual(folders.map((h) => h.name), ["Borea SpA"]);
    const inside = (id) => anna.search_drive_files({ query: query("inside", { id }), drive_id: SHARED_DRIVE });
    const contracts = hitsOf(await inside(folders[0].id)).find((h) => h.name === "Contratti");
    const scans = hitsOf(await inside(contracts.id));
    assert.deepEqual(scans.map((h) => h.name).toSorted(), ["IMG_2041.jpg", "scan0017.pdf", "scan0042.pdf"]);

    // The dates choose between the scans; the 2025 one has no text to read.
    const since = await anna.search_drive_files({ query: `${query("inside", { id: contracts.id })} and modifiedTime > '2025-01-01T00:00:00'`, drive_id: SHARED_DRIVE, order_by: "modifiedTime desc" });
    const chosen = hitsOf(since).find((h) => h.type === "application/pdf");
    assert.equal(chosen.name, "scan0042.pdf");
    assert.match(await anna.get_drive_file_content({ file_id: chosen.id }), /scanned\/image-only\. Use get_drive_file_download_url/);

    // The download is the file itself, a PDF with no text layer, which the head then shows the model as pictures.
    const link = /attachments\/([0-9a-f-]{36})/.exec(await anna.get_drive_file_download_url({ file_id: chosen.id }));
    const kept = anna.attachments.get(link[1]);
    assert.equal(textLayerOf(kept.bytes), null);
    assert.equal(kept.name, "scan0042.pdf");
  });

  test("a shared drive is listed by name, so a search can be limited to it", async () => {
    const listed = await anna.list_shared_drives({ query: "name contains 'archivio'" });
    assert.match(listed, new RegExp(`Name: "Archivio aziendale" \\(ID: ${SHARED_DRIVE},`));
  });

  test("it is the person's own search: a file only another person can see never shows", async () => {
    const marco = createDriveTools({ baseUrl: base, email: MARCO });
    const content = query("content", { word: "trattativa" });
    assert.deepEqual(hitsOf(await anna.search_drive_files({ query: content, corpora: "allDrives" })).map((h) => h.name), ["Appunti trattativa Acme"]);
    assert.match(await marco.search_drive_files({ query: content, corpora: "allDrives" }), /^No files found/);
    // What both are members of is the same for both.
    const shared = query("phrase", { phrase: "contratto di fornitura" });
    assert.deepEqual(hitsOf(await marco.search_drive_files({ query: shared, corpora: "allDrives" })).map((h) => h.name).toSorted(), hitsOf(await anna.search_drive_files({ query: shared, corpora: "allDrives" })).map((h) => h.name).filter((n) => n !== "Appunti trattativa Acme").toSorted());
  });
});
