// The watch list as one JSON file, replaced atomically (same-directory temp plus rename) and
// kept 0600: the URLs and conditions are the owner's. One process owns it; there is no locking
// because there is no second writer.
import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";

export function createWatchStore(path) {
  let watches = [];
  try {
    const parsed = JSON.parse(readFileSync(path, "utf8"));
    if (Array.isArray(parsed.watches)) watches = parsed.watches;
  } catch (error) {
    if (error.code !== "ENOENT") throw new Error(`cannot read the watch list at ${path}: ${error.message}`);
  }
  function save() {
    mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
    const tmp = `${path}.${process.pid}.tmp`;
    writeFileSync(tmp, `${JSON.stringify({ watches }, null, 2)}\n`, { mode: 0o600 });
    renameSync(tmp, path);
  }
  return {
    all: () => watches,
    get: (id) => watches.find((w) => w.id === id) ?? null,
    put(watch) {
      const i = watches.findIndex((w) => w.id === watch.id);
      if (i === -1) watches = [...watches, watch];
      else watches = watches.map((w) => (w.id === watch.id ? watch : w));
      save();
      return watch;
    },
    remove(id) {
      const before = watches.length;
      watches = watches.filter((w) => w.id !== id);
      if (watches.length !== before) save();
      return watches.length !== before;
    },
  };
}
