// The pages a new project starts with. A person's own frame (edited on the project pages like any folder) wins over the
// installation's (`projects/frame/` of the tenant directory), which wins over the built-in one. A frame is a starting point, not a
// schema: the code relies only on `brief.md`, the first section of `status.md` and the date in a note's file name.
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { LIMITS, checkPath, isPagePath } from "./store.mjs";

const BUILT_IN = {
  en: {
    "brief.md": "# Brief\n\n## What this is\n\n## Who is involved\n\n## How we work together\n",
    "status.md": "## Now\n\n## Next steps\n\n## Waiting on others\n",
    "people.md": "# People\n",
    "glossary.md": "# Glossary\n",
    "decisions.md": "# Decisions\n",
  },
  it: {
    "brief.md": "# Scheda\n\n## Di cosa si tratta\n\n## Chi è coinvolto\n\n## Come lavoriamo\n",
    "status.md": "## Ora\n\n## Prossimi passi\n\n## Aspettiamo da altri\n",
    "people.md": "# Persone\n",
    "glossary.md": "# Glossario\n",
    "decisions.md": "# Decisioni\n",
  },
};

/**
 * The installation's frame, `{ path: content }` of the files under `dir`, or null when it has none. Dot files are not pages. A file
 * that cannot be a page (a link, one over a page's size, a name the store refuses, one that cannot be read) is left out and logged:
 * it must not keep a project from opening.
 */
function folder(dir, log, prefix = "", out = {}) {
  let entries;
  try {
    entries = readdirSync(join(dir, prefix), { withFileTypes: true });
  } catch (error) {
    if (error.code !== "ENOENT") log({ level: "warn", msg: "the frame folder cannot be read", path: prefix || ".", error: error.code });
    return null;
  }
  for (const entry of entries) {
    if (entry.name.startsWith(".")) continue;
    const path = prefix ? `${prefix}/${entry.name}` : entry.name;
    if (entry.isDirectory()) {
      folder(dir, log, path, out);
      continue;
    }
    try {
      if (!entry.isFile()) throw new Error("not a plain file");
      const file = join(dir, path);
      if (statSync(file).size > (isPagePath(path) ? LIMITS.pageBytes : LIMITS.fileBytes)) throw new Error("too large");
      out[checkPath(path)] = readFileSync(file);
    } catch (error) {
      log({ level: "warn", msg: "a file of the frame is left out", path, error: error.code ?? error.message });
    }
  }
  return Object.keys(out).length > 0 ? out : null;
}

export const builtInFrame = (language) => BUILT_IN[String(language ?? "").startsWith("it") ? "it" : "en"];

/** The installation's frame, else the built-in one in the installation's language. */
export const installationFrame = ({ dir, language, log = () => {} }) => (dir ? folder(dir, log) : null) ?? builtInFrame(language);
