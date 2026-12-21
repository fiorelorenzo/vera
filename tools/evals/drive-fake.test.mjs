// The Drive API fake and the server's Drive reads over it (`drive-fake.mjs`, `drive-tools.mjs`): the base the skill tests stand on, so that a test of a skill's
// queries means something. Each case is a rule the fake claims, taken from Google's query reference or from the pinned server's source.
import { after, before, describe, test } from "node:test";
import assert from "node:assert/strict";
import { ANNA, ARCHIVE, MARCO, SHARED_DRIVE } from "./drive-archive.fixture.mjs";
import { InvalidQuery, createDriveFake, parseQuery, textLayerOf } from "./drive-fake.mjs";
import { createDriveTools, hitsOf, isStructuredQuery } from "./drive-tools.mjs";

describe("the query language", () => {
  test("a query Google would refuse is refused", () => {
    for (const bad of [
      'name contains "acme"', // double quotes around a value
      "name contains acme", // no quotes
      "fullText = 'acme'", // fullText only takes contains
      "modifiedTime > '2025-01-01'", // a date with no time
      "name > 'a'", // name takes no comparison
      "'abc' in name", // not a collection
      "name contains 'a' and", // nothing after and
      "(name contains 'a'", // unbalanced
      "trashed = maybe",
    ]) assert.throws(() => parseQuery(bad), InvalidQuery, bad);
  });

  test("the combinations a voice writes parse", () => {
    for (const good of [
      "name contains 'a' and mimeType != 'application/vnd.google-apps.folder'",
      "fullText contains '\"a b\"' and fullText contains 'c'",
      "'fld' in parents",
      "(name contains 'a' or name contains 'b') and trashed = false",
      "modifiedTime > '2025-01-01T00:00:00'",
      "name contains 'l\\'amico'",
    ]) assert.doesNotThrow(() => parseQuery(good), good);
  });
});

describe("what the fake matches, as the reference and the server's source say", () => {
  let fake, base, anna;
  before(async () => {
    fake = createDriveFake(ARCHIVE);
    base = await fake.start();
    anna = createDriveTools({ baseUrl: base, email: ANNA });
  });
  after(() => fake.stop());
  const namesFor = async (tools, args) => hitsOf(await tools.search_drive_files({ corpora: "allDrives", ...args })).map((h) => h.name);

  test("name contains matches the start of a word, not the middle of one", async () => {
    assert.deepEqual(await namesFor(anna, { query: "name contains 'prec' and mimeType != 'application/vnd.google-apps.folder'" }), ["Acme Srl - Contratto di fornitura (precedente).pdf"]);
    assert.deepEqual(await namesFor(anna, { query: "name contains 'cedente'" }), []);
  });

  test("fullText matches whole words and quoted phrases, in order", async () => {
    assert.deepEqual(await namesFor(anna, { query: "fullText contains 'fornitur'" }), []);
    assert.ok((await namesFor(anna, { query: "fullText contains 'fornitura'" })).includes("Acme Srl - Contratto di fornitura.pdf"));
    assert.deepEqual(await namesFor(anna, { query: "fullText contains '\"fornitura contratto\"'" }), []);
  });

  test("in parents lists direct children only", async () => {
    const direct = await namesFor(anna, { query: "'fld-acme' in parents", drive_id: SHARED_DRIVE, corpora: "drive" });
    assert.deepEqual(direct.toSorted(), ["Acme Srl - Preventivo.pdf", "Contratti"]);
  });

  test("a trashed file is left out by the server unless asked for", async () => {
    assert.ok(!(await namesFor(anna, { query: "fullText contains 'bozza'" })).includes("Acme Srl - Contratto bozza.pdf"));
    assert.ok((await namesFor(anna, { query: "fullText contains 'bozza'", include_trashed: true })).includes("Acme Srl - Contratto bozza.pdf"));
  });

  test("the server wraps plain words as full text and sends an operator query as written", () => {
    assert.equal(isStructuredQuery("contratto Acme"), false);
    assert.equal(isStructuredQuery("name contains 'acme'"), true);
    assert.equal(isStructuredQuery("'abc' in parents"), true);
  });

  test("a PDF with a text layer reads as text, a scan as a hint, a photo as base64, and a download keeps the bytes", async () => {
    assert.match(await anna.get_drive_file_content({ file_id: "f-acme-2025" }), /Firmato a Milano il 14 marzo 2025/);
    assert.match(await anna.get_drive_file_content({ file_id: "f-borea-2025" }), /scanned\/image-only\. Use get_drive_file_download_url/);
    assert.match(await anna.get_drive_file_content({ file_id: "f-borea-photo" }), /\[base64_image:image\/jpeg\]/);
    const answer = await anna.get_drive_file_download_url({ file_id: "f-borea-2025" });
    const link = /Download URL: http:\/\/localhost:8771\/attachments\/([0-9a-f-]{36})/.exec(answer);
    assert.ok(link, answer);
    const kept = anna.attachments.get(link[1]);
    assert.equal(kept.mimeType, "application/pdf");
    assert.equal(textLayerOf(kept.bytes), null);
  });

  test("a file the asker cannot see is absent from a search and not found by id", async () => {
    const marco = createDriveTools({ baseUrl: base, email: MARCO });
    const query = "fullText contains 'riservato'";
    assert.deepEqual(await namesFor(anna, { query, corpora: "user" }), ["Appunti trattativa Acme"]);
    assert.deepEqual(await namesFor(marco, { query, corpora: "user" }), []);
    await assert.rejects(marco.get_drive_file_content({ file_id: "f-private" }), /404/);
  });
});
