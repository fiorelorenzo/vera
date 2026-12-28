#!/usr/bin/env node
// The map service (`memory-map`): keeps the layout of each memory archive (`map.mjs`). It runs in Hindsight's network namespace, the one place the bundled database answers (and from
// which an outside one is reached as Hindsight reaches it), reads it read-only, and writes only under MEMORY_MAP_DIR. The themes it groups by are the memory cleanup's catalogue
// (MEMORY_THEMES_DIR, read-only). The one credential it is ever given is an outside database's URL.
// Lowest priority: every two minutes it looks at the marks the memory gate leaves (MEMORY_MARKS_DIR, read-only), once an hour at every bank; a whole run is minutes of one core.
import { setPriority } from "node:os";
import { createThemeStore } from "../memory-gate/themes.mjs";
import { createArchiveDatabase } from "./database.mjs";
import { createMapStore, createWatch, updateLayouts } from "./map.mjs";
import { createMarks } from "./marks.mjs";

const EVERY_MS = 120_000;

const { MEMORY_MAP_DIR, MEMORY_THEMES_DIR, MEMORY_MARKS_DIR } = process.env;
if (!MEMORY_MAP_DIR || !MEMORY_THEMES_DIR || !MEMORY_MARKS_DIR) throw new Error("memory map: MEMORY_MAP_DIR, MEMORY_THEMES_DIR and MEMORY_MARKS_DIR name no directory");

setPriority(19);
const log = (entry) => process.stdout.write(`${JSON.stringify({ at: new Date().toISOString(), ...entry })}\n`);
const database = createArchiveDatabase();
const store = createMapStore(MEMORY_MAP_DIR);
const themes = createThemeStore(MEMORY_THEMES_DIR);
const marks = createMarks(MEMORY_MARKS_DIR);
const watch = createWatch();

for (const signal of ["SIGINT", "SIGTERM"]) process.on(signal, () => process.exit(0));

let failures = 0;
for (;;) {
  try {
    await updateLayouts({ database, store, themes, marks, watch, log });
    failures = 0;
  } catch (err) {
    failures += 1;
    log({ level: "warn", msg: "memory map cannot read the archive", reason: err.message });
    // Hindsight restarted takes its network namespace with it: after a while without it, leave, and the restart joins the new one.
    if (failures >= 10) process.exit(1);
  }
  // No connection is held while there is nothing to ask.
  database.close();
  await new Promise((resolve) => setTimeout(resolve, EVERY_MS));
}
