import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { after, test } from "node:test";
import { fileURLToPath } from "node:url";
import { checkDocs, collectFacts, repoFiles, voiceWords } from "./docs-check.mjs";
import { NONE, fromUpstream, missingPage } from "./docs-reminder.mjs";

const facts = collectFacts(fileURLToPath(new URL("../..", import.meta.url)));
const roots = [];
after(() => roots.forEach((root) => rmSync(root, { recursive: true, force: true })));

/** The findings of a throwaway repository holding `pages`, checked against the facts of this one. */
function findings(pages, changed = {}) {
  const root = mkdtempSync(path.join(tmpdir(), "docs-check-"));
  roots.push(root);
  execFileSync("git", ["init", "-q"], { cwd: root });
  for (const [file, text] of Object.entries(pages)) {
    mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
    writeFileSync(path.join(root, file), text);
  }
  return checkDocs({ root, facts: { ...facts, pointers: [], ...changed, files: repoFiles(root) } });
}

const PAGE = [
  "# Running",
  "",
  "In `tenant.yaml`.",
  "Turn `features.browser` on, then `veractl config undo` if need be. See `src/tenant/tenant.mjs`.",
  "",
  "```yaml",
  "features:",
  "  browser: true",
  "```",
  "",
].join("\n");
const layout = (page) => ({ "docs/operate/README.md": "# Operate\n\n[Running](running.md)\n", "docs/operate/running.md": page, "src/tenant/tenant.mjs": "" });

test("a page that names what the sources define passes", () => {
  assert.deepEqual(findings(layout(PAGE)), []);
});

test("a renamed setting is found, inline and in a yaml block", () => {
  const settings = new Map(facts.settings);
  const features = new Map(settings.get("features"));
  features.set("chrome", features.get("browser"));
  features.delete("browser");
  settings.set("features", features);
  assert.deepEqual(findings(layout(PAGE), { settings }), [
    "docs/operate/running.md:4: tenant.yaml has no setting features.browser",
    "docs/operate/running.md:8: tenant.yaml has no setting features.browser",
  ]);
});

test("a renamed command is found", () => {
  const veractl = new Map(facts.veractl).set("config", new Set(["export", "revert"]));
  assert.deepEqual(findings(layout(PAGE), { veractl }), ['docs/operate/running.md:4: veractl config has no "undo"']);
});

test("a renamed file is found", () => {
  const pages = layout(PAGE);
  delete pages["src/tenant/tenant.mjs"];
  pages["src/tenant/schema.mjs"] = "";
  assert.deepEqual(findings(pages), ["docs/operate/running.md:4: no file src/tenant/tenant.mjs"]);
});

test("a service, a variable and a route that are gone are found", () => {
  const page = "# Running\n\nThe `dispatch` service reads `VERA_NO_SUCH_SETTING` and answers `GET /api/tenant/nothing-here`; the head has `/api/tenant/usage/windows`.\n";
  assert.deepEqual(findings(layout(page)).sort(), [
    "docs/operate/running.md:3: no compose service dispatch",
    "docs/operate/running.md:3: no route /api/tenant/nothing-here",
    "docs/operate/running.md:3: nothing in the sources is named VERA_NO_SUCH_SETTING",
  ]);
});

test("a dead link and a dead anchor are found", () => {
  const page = "# Running\n\n## Backing up\n\n[ok](#backing-up), [no](#restoring), [gone](gone.md) and `[not a link](nowhere.md)`.\n";
  assert.deepEqual(findings(layout(page)), ["docs/operate/running.md:5: dead anchor #restoring", "docs/operate/running.md:5: dead link gone.md"]);
});

test("code that points at a page which moved is found", () => {
  const pointers = [{ file: "src/tenant/tenant.mjs", number: 4, to: "docs/running.md" }, { file: "src/tenant/tenant.mjs", number: 5, to: "docs/theirs.md" }];
  assert.deepEqual(findings(layout(PAGE), { pointers }), ["src/tenant/tenant.mjs:4: no page docs/running.md; it has moved"]);
});

test("a quoted section the page does not have is found, in a page and in the code", () => {
  const page = '# Running\n\n## Backing up\n\n**By hand.** See [here](running.md), "Backing up", `running.md`, "By hand" and `docs/operate/running.md`, "Restoring".\n';
  const pointers = [{ file: "src/tenant/tenant.mjs", number: 2, to: "docs/operate/running.md", section: "Restoring" }];
  assert.deepEqual(findings(layout(page), { pointers }), [
    'docs/operate/running.md:5: docs/operate/running.md has no section "Restoring"',
    'src/tenant/tenant.mjs:2: docs/operate/running.md has no section "Restoring"',
  ]);
});

test("a dotted name is a setting only on a page about the tenant file, and never a method the code calls", () => {
  assert.deepEqual(findings(layout("# Running\n\n`servers.nothing` and `features.nothing`.\n")), []);
  assert.deepEqual(findings(layout("# Running `tenant.yaml`\n\n`servers.filter` and `voices.map`.\n")), []);
});

test("a parameter of a route does not stand for a word nothing says", () => {
  const page = "# Running\n\n`GET /api/tenant/usage/no-such-part-of-it`.\n";
  assert.deepEqual(findings(layout(page)), ["docs/operate/running.md:3: no route /api/tenant/usage/no-such-part-of-it"]);
});

test("a page outside the five doors, or off its door's page, has no reader", () => {
  const found = findings({ ...layout("# Running\n"), "docs/loose.md": "# Loose\n", "docs/operate/forgotten.md": "# Forgotten\n" });
  assert.deepEqual(found.sort(), [
    "docs/loose.md:1: a page with no reader: move it under docs/{use,administer,self-host,operate,develop}/",
    "docs/operate/forgotten.md:1: a page with no reader: list it on docs/operate/README.md",
  ]);
});

test("a mark covers its line, its block or its section, and nothing past it", () => {
  const page = [
    "# Running of `tenant.yaml`",
    "",
    "`features.dispatch` is gone, see [it](gone.md). <!-- historic -->",
    "",
    "<!-- external -->",
    "```sh",
    "veractl dispatch",
    "```",
    "",
    "## Before <!-- historic -->",
    "",
    "`features.dispatch`",
    "",
    "## Now",
    "",
    "`features.dispatch`",
    "",
  ].join("\n");
  assert.deepEqual(findings(layout(page)), ["docs/operate/running.md:3: dead link gone.md", "docs/operate/running.md:16: tenant.yaml has no setting features.dispatch"]);
});

/** A repository with history: each step writes its files and commits them with its message; `dirty` is written and left uncommitted. */
function history(steps, dirty = {}) {
  const root = mkdtempSync(path.join(tmpdir(), "docs-check-"));
  roots.push(root);
  const git = (...args) => execFileSync("git", ["-c", "user.name=Test", "-c", "user.email=test@example.com", "-c", "commit.gpgsign=false", ...args], { cwd: root });
  git("init", "-q");
  for (const [message, pages] of steps) {
    for (const [file, text] of Object.entries(pages)) {
      mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
      writeFileSync(path.join(root, file), text);
    }
    git("add", "-A");
    git("commit", "-q", "-m", message);
  }
  for (const [file, text] of Object.entries(dirty)) writeFileSync(path.join(root, file), text);
  return checkDocs({ root, facts: { ...facts, pointers: [], files: repoFiles(root) } });
}

const GUIDE = {
  "docs/use/README.md": "# Use\n\n[Chat](chat.md), [in Italian](it/README.md)\n",
  "docs/use/chat.md": "# Chat\n",
  "docs/use/it/README.md": "# Usare\n\n[La chat](chat.md)\n",
  "docs/use/it/chat.md": "# La chat\n",
};

test("a \"?\" of the head that names a page the guide does not have is a finding", () => {
  const places = "apps/librechat/client/src/components/Guide/places.ts";
  const reference = { "docs/use/README.md": `${GUIDE["docs/use/README.md"]}[R](r.md)\n`, "docs/use/r.md": "<!-- reference: English only -->\n\n# R\n" };
  const source = "export const GUIDE_PLACES = {\n  chat: 'use/chat',\n  gone: 'use/gone',\n  r: 'use/r',\n};\n";
  assert.deepEqual(history([["docs: guide", { ...GUIDE, ...reference, [places]: source }]]), [
    `${places}:3: no page of the guide docs/use/gone.md`,
    `${places}:4: no page of the guide docs/use/r.md`,
  ]);
});

test("the guide has each page in both languages, a technical reference in English alone", () => {
  assert.deepEqual(history([["docs: guide", GUIDE]]), []);
  const reference = { "docs/administer/README.md": "# A\n\n[R](r.md)\n", "docs/administer/r.md": "<!-- reference: English only -->\n\n# R\n" };
  assert.deepEqual(history([["docs: guide", { ...GUIDE, ...reference }]]), []);
  const oneLanguage = { ...GUIDE, "docs/use/README.md": `${GUIDE["docs/use/README.md"]}[Files](files.md)\n`, "docs/use/files.md": "# Files\n" };
  oneLanguage["docs/use/it/README.md"] += "[Sola](sola.md)\n";
  oneLanguage["docs/use/it/sola.md"] = "# Sola\n";
  assert.deepEqual(history([["docs: guide", oneLanguage]]).sort(), [
    "docs/use/files.md:1: no Italian page docs/use/it/files.md",
    "docs/use/it/sola.md:1: an Italian page with no English page docs/use/sola.md",
  ]);
});

test("an Italian page its English one has moved past fails, unless the commit says it need not change", () => {
  const start = ["docs: guide", GUIDE];
  const stale = "docs/use/it/chat.md:1: older than docs/use/chat.md: change it with it, or say `Italian: unchanged` on a line of the commit that changed the English page";
  const edit = (text) => ({ "docs/use/chat.md": `# Chat\n\n${text}\n` });
  assert.deepEqual(history([start, ["docs: more", edit("Press Send.")]]), [stale]);
  assert.deepEqual(history([start, ["docs: typo\n\nItalian: unchanged, a typo", edit("Press Send.")]]), []);
  // One excused commit does not excuse the one before it.
  assert.deepEqual(history([start, ["docs: more", edit("Press Send.")], ["docs: typo\n\nItalian: unchanged", edit("Press send.")]]), [stale]);
  // Put back as it read when the Italian page last changed: nothing is behind.
  assert.deepEqual(history([start, ["docs: typo\n\nItalian: unchanged", edit("Press Send.")], ["docs: revert", { "docs/use/chat.md": GUIDE["docs/use/chat.md"] }]]), []);
  assert.deepEqual(history([start, ["docs: more", edit("Press Send.")]], { "docs/use/it/chat.md": "# La chat\n\nPremi Invia.\n" }), [], "a fix not yet committed is being made");
  assert.deepEqual(history([start, ["docs: more", edit("Press Send.")], ["docs: italiano", { "docs/use/it/chat.md": "# La chat\n\nPremi Invia.\n" }]]), []);
});

test("a changed string or a new settings field fails without a page of the guide, and nothing else does", () => {
  const catalogue = "apps/librechat/client/src/locales/en/translation.json";
  const fields = "src/tenant/tenant-fields.mjs";
  const table = (...names) => `import x from "y";\nexport const FIELDS = {\n${names.map((name) => `  ${name}: f("Label ${name}", "Etichetta"),\n`).join("")}};\n`;
  const reads = (files) => (file) => ({ before: files[file]?.[0] ?? "", after: files[file]?.[1] ?? "" });
  assert.deepEqual(missingPage([catalogue], reads({ [catalogue]: ['{"a":"Send"}', '{"a":"Send now","b":"New"}'] })), [`${catalogue}: a`, `${catalogue}: b`]);
  assert.deepEqual(missingPage([catalogue], reads({ [catalogue]: ['{"a":"Send","b":"Old"}', '{"a":"Send"}'] })), [], "a key taken away is nothing to learn");
  assert.deepEqual(missingPage([fields], reads({ [fields]: [table("id", '"a.b"'), table("id", '"a.b"', '"a.c"')] })), [`${fields}: a.c`]);
  assert.deepEqual(missingPage([fields], reads({ [fields]: [table("id"), table("id").replace("Label id", "Better label")] })), [], "a reworded field is no new field");
  assert.deepEqual(missingPage(["apps/librechat/client/src/components/Chat/Input.tsx", "src/render/chat-strings.mjs"], reads({})), []);
  const changed = { [catalogue]: ["{}", '{"a":"Send"}'], "docs/use/it/chat.md": ["", "# La chat\n"], "docs/administer/r.md": ["", "<!-- reference: English only -->\n\n# R\n"] };
  assert.deepEqual(missingPage([catalogue, "docs/use/it/chat.md"], reads(changed)), []);
  assert.deepEqual(missingPage([catalogue, "docs/administer/r.md"], reads(changed)), [`${catalogue}: a`], "a technical reference is no page of the guide");
});

test("a pull request that takes upstream in is not held: its release record changed, or all its commits are picks", () => {
  const pick = `fix: something\n\n(cherry picked from upstream commit ${"a1".repeat(20)})`;
  assert.equal(fromUpstream(["deploy/fork/upstream.json", "apps/librechat/x.ts"], ["chore(fork): merge upstream"]), true);
  assert.equal(fromUpstream(["apps/librechat/x.ts"], [pick, pick]), true);
  assert.equal(fromUpstream(["apps/librechat/x.ts"], [pick, "feat(head): a button of our own"]), false);
  assert.equal(fromUpstream(["apps/librechat/x.ts"], []), false);
});

test("the way out names its reason, on its own line or in a list", () => {
  assert.match("Fixes a wrap.\n\nDocs: none, only the spacing changed\n", NONE);
  assert.match("- Docs: none, typo", NONE);
  assert.match("docs: none: internal", NONE);
  assert.doesNotMatch("Docs: none", NONE);
  assert.doesNotMatch("Docs: none, \nmore text", NONE);
});

test("a page people read that says voice for an agent is found; speech and the key in code are not", () => {
  assert.deepEqual(voiceWords("docs/use/schedules.md", "Choose a voice.\nUse voice input, or the `voices:` key.\n"), [
    "docs/use/schedules.md:1: says voice where people read agent; reword it, or, where it speaks of speech, a menu or tone, add <!-- voice --> to the line",
  ]);
  assert.deepEqual(voiceWords("docs/develop/skills.md", "Choose a voice.\n"), []);
});

test("ordinary words about speech, menus and tone pass, in both languages, and a line can be allowed", () => {
  const passes = ["Open voice settings.", "Keep the same tone of voice.", "Turn on voice-to-text.", "Leggi ad alta voce.", "Premi la voce del menu.", "Vai in Impostazioni > Voce.", "The choir has one voice. <!-- voice -->"];
  assert.deepEqual(voiceWords("docs/use/a.md", passes.join("\n")), []);
  assert.equal(voiceWords("docs/use/a.md", "Scegli una voce.\nAsk another voice.").length, 2);
});
