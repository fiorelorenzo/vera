// The pages a new project starts with. A person's own frame (edited on the project pages like any folder) wins over the
// installation's (`projects/frame/` of the tenant directory), which wins over the built-in one. A frame is a starting point, not a
// schema: the code relies only on `brief.md`, the first section of `status.md` and the date in a note's file name.
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";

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

/** The installation's frame, `{ path: content }` of the files under `dir`, or null when it has none. Dot files are not pages. */
function folder(dir, prefix = "", out = {}) {
  let entries;
  try {
    entries = readdirSync(join(dir, prefix), { withFileTypes: true });
  } catch {
    return null;
  }
  for (const entry of entries) {
    if (entry.name.startsWith(".")) continue;
    const path = prefix ? `${prefix}/${entry.name}` : entry.name;
    if (entry.isDirectory()) folder(dir, path, out);
    else if (statSync(join(dir, path)).isFile()) out[path] = readFileSync(join(dir, path));
  }
  return Object.keys(out).length > 0 ? out : null;
}

export const builtInFrame = (language) => BUILT_IN[String(language ?? "").startsWith("it") ? "it" : "en"];

/** The installation's frame, else the built-in one in the installation's language. */
export const installationFrame = ({ dir, language }) => (dir ? folder(dir) : null) ?? builtInFrame(language);
