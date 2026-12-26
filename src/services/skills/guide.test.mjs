// The guide a voice answers from: every page is in its skill's table and every row is a page, ten common questions land on the
// right one by the words of that table, and what the image generates passes the same lint as every product skill. Whether a
// real model picks the page is for a live try.
import { test } from "node:test";
import assert from "node:assert/strict";
import { cpSync, existsSync, mkdtempSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PRODUCT_REPO_ROOT, skillTreeDir } from "../../tenant/skill-trees.mjs";
import { GUIDE_SKILLS, guidePages, writeGuide } from "./guide.mjs";
import { lintTrees } from "./lint-trees.mjs";

/** The rows of a skill's table: the page and everything the row says it is asked as, both languages and its name. */
function rows(door) {
  const { tree, name } = GUIDE_SKILLS[door];
  const body = readFileSync(join(skillTreeDir(tree), name, "SKILL.md"), "utf8");
  return [...body.matchAll(/^\| ([a-z][a-z-]*) \| ([^|]+) \| ([^|]+) \|$/gm)].map(([, page, en, it]) => ({ door, page, text: `${page} ${en} ${it}` }));
}

const COMMON = new Set("a about an and are can do does faccio get how i in is it me my of on or she the this to use what where with you your vera che come di e il in la le mi mio mia per un una".split(" "));
/** A word by how it begins, so "approving" meets "approve" and "notifiche" meets "notifica". */
const words = (text) => [...new Set((text.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? []).filter((word) => !COMMON.has(word)).map((word) => word.slice(0, 5)))];

/** The row whose words the question shares most, a word counted less the more rows have it; none or two alike is no answer. */
function lookup(question, table) {
  const asked = words(question);
  const spread = (word) => table.filter((row) => words(row.text).includes(word)).length;
  const scored = table
    .map((row) => ({ row, score: words(row.text).filter((word) => asked.includes(word)).reduce((sum, word) => sum + 1 / spread(word), 0) }))
    .sort((a, b) => b.score - a.score);
  return scored[0].score > (scored[1]?.score ?? 0) ? `${scored[0].row.door}/${scored[0].row.page}` : null;
}

test("every page of the guide is in its skill's table, and every row is a page", () => {
  for (const door of Object.keys(GUIDE_SKILLS)) {
    assert.deepEqual(rows(door).map((row) => `${row.page}.md`).sort(), guidePages(PRODUCT_REPO_ROOT, door), door);
  }
});

test("ten common questions each land on their page", () => {
  const table = [...rows("use"), ...rows("administer")];
  for (const [question, page] of [
    ["How do I approve what you are about to send?", "use/asking-and-approving"],
    ["Come faccio a farti dimenticare una cosa?", "use/memory"],
    ["Where do I find the files you made?", "use/files"],
    ["How do I get notifications on my phone?", "use/phone-and-notifications"],
    ["Can you check the price of this page every morning?", "use/schedules-and-watches"],
    ["Come collego la mia posta?", "use/connected-accounts"],
    ["How do I invite a colleague?", "administer/people-and-roles"],
    ["Come aggiorno la versione di questa installazione?", "administer/backup-and-updates"],
    ["How do I share this chat with a colleague?", "use/sharing"],
    ["Come cancello i dati di una persona?", "administer/erasing-a-person"],
    // And one that must not be sent to the administrators' pages: a person's own account.
    ["How do I delete my account?", "use/your-data"],
    // An app from outside is not a connector of theirs.
    ["How do I let Claude in as an app?", "use/your-settings"],
  ]) {
    assert.equal(lookup(question, table), page, question);
  }
});

test("the generated references are every page in both languages, without pictures or links, and pass the lint", (t) => {
  const root = mkdtempSync(join(tmpdir(), "guide-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  cpSync(join(PRODUCT_REPO_ROOT, "docs"), join(root, "docs"), { recursive: true });
  cpSync(join(PRODUCT_REPO_ROOT, "skills"), join(root, "skills"), { recursive: true });
  writeGuide(root);
  for (const [door, { tree, name }] of Object.entries(GUIDE_SKILLS)) {
    const dir = join(skillTreeDir(tree, root), name, "references");
    const pages = guidePages(root, door);
    assert.deepEqual(readdirSync(dir).sort(), pages.flatMap((page) => [`en-${page}`, `it-${page}`]).sort(), door);
    for (const file of readdirSync(dir)) assert.doesNotMatch(readFileSync(join(dir, file), "utf8"), /!\[|\]\((?![a-z]+:)/, file);
  }
  assert.deepEqual(lintTrees(root, { terms: [] }).problems, []);
  // Without the pages (an install's product copy) what is there stays.
  rmSync(join(root, "docs"), { recursive: true });
  writeGuide(root);
  assert.ok(existsSync(join(skillTreeDir("head", root), "how-vera-works", "references", "en-memory.md")));
});
