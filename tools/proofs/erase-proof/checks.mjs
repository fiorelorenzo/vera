#!/usr/bin/env node
// The erasure proof's search and verdict (`../erase-proof.mjs`): where a marker or an account id is in a tree of files and git objects, and what that
// says of each store of the registry. No installation and no container engine is needed here, so `checks.test.mjs` runs it over folders it fills.
//
//   node checks.mjs --needle <text> [--needle <text>] --root <dir> [--root <dir>]     prints the hits as JSON
//
// A store's items carry `zzada-<store>-` when they must be gone, `keptada-<store>-` when they pass to others and stay, `zzbea-<store>-` when they are
// Bea's. What no marker can show (a session at a gateway, a key pseudonymised) is a check the proof made itself. Nothing here matches by guesswork: a
// store without proof of having been filled and seen is "not proven", and that fails unless the proof's own fixed list says why it cannot be.
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, readdirSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { parseArgs } from "node:util";

export const gone = (store) => `zzada-${store}-`;
export const stays = (store) => `keptada-${store}-`;
export const beas = (store) => `zzbea-${store}-`;

/** Larger files are read all the same, in pieces that overlap by more than any needle. */
const PIECE = 16 * 1024 * 1024;
const OVERLAP = 4096;

const isGitDir = (dir) => existsSync(join(dir, "objects")) && existsSync(join(dir, "HEAD"));

function linesWith(text, needles) {
  if (!needles.some((needle) => text.includes(needle))) return [];
  return text.split("\n").filter((line) => needles.some((needle) => line.includes(needle)));
}

/**
 * A `.json` file as one value a line, without indentation or the comma after it: a file written in one line, or one a record left, would otherwise make
 * every other person's line look changed. Text that is not JSON stays as it is.
 */
function oneValueALine(text) {
  try {
    return JSON.stringify(JSON.parse(text), null, 1)
      .split("\n")
      .map((line) => line.trim().replace(/,$/, ""))
      .join("\n");
  } catch {
    return text;
  }
}

/** Every line of every file and git object under `roots` that holds a needle, and every path that does: `{ location, text }`. */
export function scanTree(roots, needles) {
  const hits = [];
  const found = (location, lines) => {
    for (const line of lines) hits.push({ location, text: line.length > 2000 ? needles.filter((n) => line.includes(n)).join(" ") : line });
  };
  const file = (path) => {
    const size = statSync(path).size;
    if (size <= PIECE) {
      const text = readFileSync(path, "latin1");
      return found(path, linesWith(path.endsWith(".json") && needles.some((needle) => text.includes(needle)) ? oneValueALine(text) : text, needles));
    }
    const whole = readFileSync(path);
    for (let at = 0; at < whole.length; at += PIECE - OVERLAP) found(path, linesWith(whole.subarray(at, at + PIECE).toString("latin1"), needles));
  };
  const repository = (dir) => {
    const git = (args) => execFileSync("git", ["-c", "safe.directory=*", `--git-dir=${dir}`, ...args], { maxBuffer: 512 * 1024 * 1024 });
    // Packed or loose, reachable or not: what is still an object is still on the disk.
    found(`${dir}#objects`, linesWith(git(["cat-file", "--batch", "--batch-all-objects"]).toString("latin1"), needles));
  };
  const walk = (dir) => {
    if (isGitDir(dir)) repository(dir);
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const path = join(dir, entry.name);
      for (const needle of needles) if (entry.name.includes(needle)) hits.push({ location: path, text: `name: ${entry.name}` });
      if (entry.isDirectory()) {
        // Git's compressed objects are read through git above.
        if (!(entry.name === "objects" && isGitDir(dir))) walk(path);
      } else if (entry.isFile()) file(path);
    }
  };
  for (const root of roots) {
    if (!existsSync(root)) throw new Error(`nothing to search at ${root}`);
    if (statSync(root).isDirectory()) walk(root);
    else file(root);
  }
  return hits;
}

/**
 * What a place is: `history` (the configuration's earlier versions, kept by design), `log` (logs, kept by design; the usage guard's is a file named
 * `log`), `state` (everything else, where nothing of an erased person may remain). The egress proxy's per-person logs are erased, so they are state.
 */
export function kindOf(location) {
  if (location.includes("/.config/vera/tenants/") && location.endsWith("#objects")) return "history";
  if (location.includes("/sandbox-egress/")) return "state";
  return /\/logs\/|\/vera-budget\/log$|\.log(\.\d+)?$|decisions\.jsonl$|challenges\.jsonl$/.test(location) ? "log" : "state";
}

const linesOf = (hits, needle) =>
  hits
    .filter((hit) => kindOf(hit.location) === "state" && hit.text.includes(needle))
    .map((hit) => `${hit.location.replace(/#objects$/, "")}\u0000${hit.text}`)
    .sort();

/** A record that stays is sealed again from the first change on: the seals are not what it says. */
const unsealed = (text) => text.replace(/\b[0-9a-f]{64}\b/g, "#");

/** The lines of `hits` in the places `where` matches that hold `needle`. */
export const linesIn = (hits, where, needle) => hits.filter((hit) => where.test(hit.location) && hit.text.includes(needle));

/** Whether every line holding `needle` in those places before is still there as it was, seals aside, and there was one. */
export function keptIn(before, after, where, needle) {
  const key = (hit) => `${hit.location}\u0000${unsealed(hit.text)}`;
  const now = new Set(linesIn(after, where, needle).map(key));
  const was = linesIn(before, where, needle);
  return was.length > 0 && was.every((hit) => now.has(key(hit)));
}

/**
 * @param {{
 *   stores: Array<{ id: string, by: string, how: string }>,
 *   seeded: Record<string, { gone?: boolean, stays?: boolean, bea?: boolean, unfilled?: string, checks?: Array<{ ok: boolean, what: string }>, beaChecked?: boolean }>,
 *   unproven?: Array<{ store: string, part?: string, why: string }>,
 *   before: Array<{ location: string, text: string }>, after: Array<{ location: string, text: string }>,
 *   record: Array<{ id: string, state: string, count?: number, passedOn?: number, detail?: string }>,
 *   ids: string[], lostCommits: string[],
 * }} input `ids` are Ada's account id and address; `lostCommits` the configuration commits of before that are no longer there; `checks` what the proof
 *   itself found, each saying what is wrong when it is not `ok`; `beaChecked` says one of those checks is that Bea's is untouched; `unproven` is the
 *   proof's fixed list of what cannot be proven, a whole store or a `part` of one
 * @returns {{ lines: string[], failures: string[], unproven: string[] }}
 */
export function judge({ stores, seeded, unproven = [], before, after, record, ids, lostCommits }) {
  const lines = [];
  const failures = [];
  const missing = [];
  /** What of Ada's items is still in the places that are kept, a line each with how often it is there. */
  const stayed = new Map();
  const listed = unproven.map(({ store, part, why }) => `${store}${part ? ` (${part})` : ""}: ${why}`);
  for (const store of stores) {
    if (store.by === "none") {
      lines.push(`${store.id}: kept by design`);
      continue;
    }
    const said = record.find((each) => each.id === store.id);
    if (store.how === "keep") {
      lines.push(`${store.id}: kept by design; record ${said ? said.state : "-"}`);
      if (said?.state !== "kept") failures.push(`${store.id}: the erasure does not say it is kept`);
      continue;
    }
    const known = unproven.find((each) => each.store === store.id && !each.part);
    if (known) {
      lines.push(`${store.id}: NOT PROVEN, and cannot be: ${known.why}`);
      continue;
    }
    const put = seeded[store.id];
    const doubt = [];
    if (!put || put.unfilled) {
      missing.push(`${store.id} (${put?.unfilled ?? "nothing was put in it"})`);
      lines.push(`${store.id}: NOT PROVEN: ${put?.unfilled ?? "nothing was put in it"}`);
      continue;
    }
    const count = (hits, needle) => hits.filter((hit) => hit.text.includes(needle)).length;
    if (!store.by.startsWith("self:")) {
      if (!said) doubt.push("the erasure's record does not name it");
      else if (!["done", "kept"].includes(said.state) || !((said.count ?? 0) + (said.passedOn ?? 0) > 0)) doubt.push(`the erasure says ${said.state}${said.detail ? ` (${said.detail})` : ""} with nothing counted, so it did not see what was put in`);
    }
    if (put.gone) {
      if (linesOf(before, gone(store.id)).length === 0) doubt.push("what was put in for Ada was not found before the erasure");
      const left = linesOf(after, gone(store.id));
      if (left.length > 0) doubt.push(`${left.length} line(s) of Ada's are left, first in ${left[0].split("\u0000")[0]}`);
    }
    if (put.stays && linesOf(after, stays(store.id)).length === 0) doubt.push("what was to pass on is gone");
    if (put.bea) {
      const was = linesOf(before, beas(store.id));
      const is = linesOf(after, beas(store.id));
      if (was.length === 0) doubt.push("what was put in for Bea was not found before the erasure");
      else if (JSON.stringify(was) !== JSON.stringify(is)) {
        const shown = (line) => (line === undefined ? "none" : line.replace("\u0000", ": ").slice(0, 200));
        doubt.push(`Bea's changed (first line gone: ${shown(was.find((line) => !is.includes(line)))}; first new: ${shown(is.find((line) => !was.includes(line)))})`);
      }
    } else if (!put.beaChecked) doubt.push("nothing was put in for Bea, so nothing shows hers is untouched");
    for (const check of put.checks ?? []) if (!check.ok) doubt.push(check.what);
    const kept = after.filter((hit) => kindOf(hit.location) !== "state" && hit.text.includes(gone(store.id)));
    for (const hit of kept) {
      const line = `${store.id}: ${kindOf(hit.location)} ${hit.location}: ${hit.text.trim().slice(0, 200)}`;
      stayed.set(line, (stayed.get(line) ?? 0) + 1);
    }
    const marked = put.gone || put.bea ? `put in Ada ${count(before, gone(store.id)) + count(before, stays(store.id))} line(s), Bea ${count(before, beas(store.id))}; left of Ada ${linesOf(after, gone(store.id)).length}${kept.length > 0 ? ` (and ${kept.length} in ${[...new Set(kept.map((hit) => (kindOf(hit.location) === "log" ? "logs" : "configuration history")))].join(" and ")}, kept)` : ""}; Bea ${doubt.some((each) => each.startsWith("Bea's changed")) ? "CHANGED" : "unchanged"}` : "";
    const checked = put.checks ? `${put.checks.filter((check) => check.ok).length}/${put.checks.length} checks` : "";
    lines.push(`${store.id}: ${[marked, checked].filter(Boolean).join(", ")}; record ${said ? `${said.state} ${said.count ?? 0}+${said.passedOn ?? 0}` : "-"}${doubt.length > 0 ? `; FAIL: ${doubt.join("; ")}` : ""}`);
    if (doubt.length > 0) failures.push(`${store.id}: ${doubt.join("; ")}`);
  }
  const named = after.filter((hit) => kindOf(hit.location) === "state" && [...ids, "zzada-"].some((needle) => hit.text.includes(needle)));
  for (const location of new Set(named.map((hit) => hit.location))) {
    const first = named.find((hit) => hit.location === location).text;
    failures.push(`Ada is still named in ${location}: ${first.slice(0, 200)}`);
  }
  if (lostCommits.length > 0) failures.push(`the configuration's history lost ${lostCommits.length} commit(s)`);
  if (missing.length > 0) failures.push(`not proven: ${missing.join(", ")}`);
  lines.push(`in logs and configuration history, both kept: ${after.filter((hit) => kindOf(hit.location) !== "state" && ids.some((id) => hit.text.includes(id))).length} line(s) name Ada`);
  for (const [line, times] of stayed) lines.push(`stays, ${times} time(s): ${line}`);
  return { lines, failures, unproven: listed };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const { values } = parseArgs({ options: { needle: { type: "string", multiple: true }, root: { type: "string", multiple: true }, out: { type: "string" } } });
  const json = JSON.stringify(scanTree(values.root, values.needle));
  if (values.out) writeFileSync(values.out, json);
  else process.stdout.write(`${json}\n`);
}
