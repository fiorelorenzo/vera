import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { after, test } from "node:test";
import { fileURLToPath } from "node:url";
import { checkDocs, collectFacts, repoFiles } from "./docs-check.mjs";
import { missingPage } from "./docs-reminder.mjs";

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

test("a pull request is reminded of a page only when what a person sees changed without one", () => {
  const screen = "apps/librechat/client/src/components/Chat/Input.tsx";
  assert.deepEqual(missingPage([screen, "docs/develop/head/new-chat.md", "apps/librechat/client/src/components/Chat/Input.spec.tsx"]), [screen]);
  assert.deepEqual(missingPage([screen, "docs/use/what-vera-does.md"]), []);
  assert.deepEqual(missingPage(["src/install/install.mjs"]), []);
});
