#!/usr/bin/env node
// The guide of `docs/use` and `docs/administer` as the references of the two product skills that answer from it
// (`skills/head/how-vera-works`, `skills/admin/administering-vera`), so a voice answers with the pages of the running version.
// The pages are written once, in `docs/`; the references are generated, never committed: the services image makes them when it
// is built (`deploy/install/Dockerfile`), from which an install and an update copy `skills/` (`install.mjs`, `PRODUCT_PARTS`),
// and `veractl render` makes them for a head that mounts a checkout.
//
//   node src/services/skills/guide.mjs [<vera checkout>]
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { PRODUCT_REPO_ROOT, skillTreeDir } from "../../tenant/skill-trees.mjs";

/** Which skill carries the pages of which door. */
export const GUIDE_SKILLS = Object.freeze({
  use: { tree: "head", name: "how-vera-works" },
  administer: { tree: "admin", name: "administering-vera" },
});

export const GUIDE_LANGUAGES = Object.freeze(["en", "it"]);

/** A technical reference, in English alone, says so on its first line: it is no page of the guide. */
export const REFERENCE_MARK = "<!-- reference: English only -->";

/** The names of the guide's pages of one door (`first-chat.md`): every page of the folder but its index and the references. */
export function guidePages(repoRoot, door) {
  const dir = join(repoRoot, "docs", door);
  if (!existsSync(dir)) return [];
  return readdirSync(dir)
    .filter((file) => file.endsWith(".md") && file !== "README.md" && !readFileSync(join(dir, file), "utf8").startsWith(REFERENCE_MARK))
    .sort();
}

/** A page as a voice reads it: no pictures (it cannot show them) and no links to files it does not have. */
export function referenceText(markdown) {
  return markdown
    .replace(/^!\[[^\]]*\]\([^)]*\)\n\n?/gm, "")
    .replace(/\[([^\]]+)\]\((?![a-z]+:)[^)]*\)/g, "$1");
}

/** The references one door's skill carries, `[file name, text]`: `en-first-chat.md`, `it-first-chat.md`. */
export function guideReferences(repoRoot, door) {
  return guidePages(repoRoot, door).flatMap((page) =>
    GUIDE_LANGUAGES.map((language) => [`${language}-${page}`, referenceText(readFileSync(join(repoRoot, "docs", door, language === "en" ? "" : language, page), "utf8"))]),
  );
}

/**
 * Writes each skill's references from the pages of `repoRoot`, touching only what differs (a services image already has them, and
 * its code is read-only). A root with no `docs/` (the product copy of an install) is left as it is.
 */
export function writeGuide(repoRoot = PRODUCT_REPO_ROOT) {
  for (const [door, skill] of Object.entries(GUIDE_SKILLS)) {
    const references = new Map(guideReferences(repoRoot, door));
    if (!references.size) continue;
    const dir = join(skillTreeDir(skill.tree, repoRoot), skill.name, "references");
    mkdirSync(dir, { recursive: true });
    for (const file of readdirSync(dir)) if (!references.has(file)) rmSync(join(dir, file));
    for (const [file, text] of references) {
      const path = join(dir, file);
      if (!existsSync(path) || readFileSync(path, "utf8") !== text) writeFileSync(path, text);
    }
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) writeGuide(process.argv[2] ? resolve(process.argv[2]) : PRODUCT_REPO_ROOT);
