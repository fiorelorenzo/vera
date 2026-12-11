// A pin site is a regular expression over one file whose NAMED groups are the pinned values (`(?<version>...)`, `(?<digest>...)`); everything else in the pattern only says where. Reading a
// tool collects the groups of every site, rewriting replaces exactly the groups and leaves the rest of the line alone. The pattern is applied with the flags g, m and d, so `^` and `$`
// are line anchors and a pattern that occurs several times in a file (compose.yml names one image on more than one line) is read and rewritten at every occurrence.
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const flags = "gmd";

function* matchesOf(site, text) {
  for (const m of text.matchAll(new RegExp(site.pattern, flags))) yield m;
}

/** The named groups of a pattern, in order. */
export function groupNames(pattern) {
  return [...pattern.matchAll(/\(\?<([A-Za-z][A-Za-z0-9]*)>/g)].map((m) => m[1]);
}

/**
 * What a tool's sites say today: `{ values: { name: value }, found: [{ file, name, value }] }`. A site that matches nothing is a pattern that no longer describes its file, and two places
 * that disagree about a value are a pin that was changed by hand in one of them: both throw, with the file, because a bump over either would write a wrong or a half-moved pin.
 */
export function readPins(tool, root) {
  const found = [];
  const values = {};
  for (const site of tool.sites) {
    const text = readFileSync(join(root, site.file), "utf8");
    let hits = 0;
    for (const m of matchesOf(site, text)) {
      hits++;
      for (const [name, value] of Object.entries(m.groups ?? {})) {
        if (value === undefined) continue;
        found.push({ file: site.file, name, value });
        if (name in values && values[name] !== value) {
          throw new Error(`${tool.id}: ${site.file} says ${name} ${value} where another site says ${values[name]}; the pin is moved in one place only`);
        }
        values[name] = value;
      }
    }
    if (!hits) throw new Error(`${tool.id}: the pattern ${site.pattern} matches nothing in ${site.file}; the manifest no longer describes the file`);
  }
  return { values, found };
}

/** Replaces every group of every site of the tool with its value in `values`, in place. Returns the files written and, per file, the changes (`{ name, from, to }`). */
export function rewritePins(tool, root, values) {
  const changed = new Map();
  for (const site of tool.sites) {
    const path = join(root, site.file);
    const text = readFileSync(path, "utf8");
    const edits = [];
    for (const m of matchesOf(site, text)) {
      for (const [name, span] of Object.entries(m.indices.groups ?? {})) {
        if (!span || !(name in values)) continue;
        const [start, end] = span;
        if (text.slice(start, end) !== values[name]) edits.push({ start, end, name, from: text.slice(start, end), to: values[name] });
      }
    }
    if (!edits.length) continue;
    let out = text;
    for (const e of [...edits].sort((a, b) => b.start - a.start)) out = out.slice(0, e.start) + e.to + out.slice(e.end);
    writeFileSync(path, out);
    changed.set(site.file, [...(changed.get(site.file) ?? []), ...edits.map(({ name, from, to }) => ({ name, from, to }))]);
  }
  return changed;
}
