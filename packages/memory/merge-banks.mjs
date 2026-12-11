#!/usr/bin/env node
// Copy Hindsight banks into one target bank, adding tags (LOR-638). Copy-only, one transaction, resumable:
// `merge_banks_log` records each source bank that finished and a second run skips it. The work is SQL
// (merge-banks.sql, written against the 0.9.2 schema in schema-0.9.2.sql); this file validates the map and runs
// the SQL through psql, so there is no database driver dependency.
//
//   node packages/memory/merge-banks.mjs --db <postgres url> --map <map.json> --target lorenzo [--dry-run]
//        [--psql "docker exec -i hindsight /home/hindsight/.pg0/installation/18.1.0/bin/psql"]
//
// The map is { "<old bank>": ["client:acme", "project:acme"], ..., "renameTags": { "cliente:acme": "client:acme" } }
// (see merge-map.example.json). `renameTags` is also applied to the target's own rows. `--psql` is the command
// that runs psql (default `psql`); for the bundled database inside the container it is the docker exec above and
// `--db` is the URL as the container sees it. Stop every writer of the instance first.
import { spawn } from "node:child_process";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const SQL_FILE = join(dirname(fileURLToPath(import.meta.url)), "merge-banks.sql");
const TAG_RE = /^[a-z][a-z0-9-]*:[a-z0-9][a-z0-9._-]*$/;
const REPORT_PREFIX = "MERGE_BANKS_REPORT ";

/** Throws on a map that is not { bank: [tag...], renameTags?: { tag: tag } }; returns it unchanged. */
export function validateMap(map, target) {
  if (!map || typeof map !== "object" || Array.isArray(map)) throw new Error("the map must be a JSON object");
  for (const [bank, value] of Object.entries(map)) {
    if (bank === "renameTags") {
      if (!value || typeof value !== "object" || Array.isArray(value)) {
        throw new Error("renameTags must be an object of tag: tag");
      }
      for (const [from, to] of Object.entries(value)) {
        if (typeof to !== "string" || !TAG_RE.test(to) || !TAG_RE.test(from)) {
          throw new Error(`renameTags ${JSON.stringify(from)} -> ${JSON.stringify(to)}: both must look like key:value`);
        }
      }
      continue;
    }
    if (!bank) throw new Error("a bank name in the map is empty");
    if (bank === target) throw new Error(`the target bank ${target} is also a source in the map`);
    if (!Array.isArray(value) || value.some((t) => typeof t !== "string" || !TAG_RE.test(t))) {
      throw new Error(`map entry ${bank} must be a list of tags like client:acme`);
    }
  }
  return map;
}

/** Run the merge. Resolves with the report psql printed; rejects with psql's stderr on any failure. */
export function mergeBanks({ db, map, target, dryRun = false, psql = "psql" }) {
  if (!db) return Promise.reject(new Error("--db is required"));
  if (!target) return Promise.reject(new Error("--target is required"));
  try {
    validateMap(map, target);
  } catch (err) {
    return Promise.reject(err);
  }
  const [cmd, ...cmdArgs] = psql.trim().split(/\s+/);
  const args = [
    ...cmdArgs, "-X", "-q", "-A", "-t",
    "-v", "ON_ERROR_STOP=1",
    "-v", `target=${target}`,
    "-v", `map=${JSON.stringify(map)}`,
    "-v", `dry_run=${dryRun ? 1 : 0}`,
    "--dbname", db,
  ];
  return new Promise((resolve, reject) => {
    const child = spawn(cmd, args, { stdio: ["pipe", "pipe", "pipe"] });
    let out = "";
    let err = "";
    child.stdout.on("data", (d) => { out += d; });
    child.stderr.on("data", (d) => { err += d; });
    child.on("error", reject);
    child.on("close", (code) => {
      if (code !== 0) return reject(new Error(`psql exited ${code}: ${err.trim() || out.trim()}`));
      const line = out.split("\n").find((l) => l.startsWith(REPORT_PREFIX));
      if (!line) return reject(new Error(`psql printed no report: ${out.trim()} ${err.trim()}`));
      resolve(JSON.parse(line.slice(REPORT_PREFIX.length)));
    });
    child.stdin.end(readFileSync(SQL_FILE, "utf8"));
  });
}

function parseArgs(argv) {
  const opts = { dryRun: false, psql: "psql" };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    const next = () => {
      if (i + 1 >= argv.length) throw new Error(`${a} needs a value`);
      return argv[++i];
    };
    if (a === "--db") opts.db = next();
    else if (a === "--map") opts.mapPath = next();
    else if (a === "--target") opts.target = next();
    else if (a === "--psql") opts.psql = next();
    else if (a === "--dry-run") opts.dryRun = true;
    else throw new Error(`unknown argument ${a}`);
  }
  if (!opts.mapPath) throw new Error("--map is required");
  return opts;
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  try {
    const opts = parseArgs(process.argv.slice(2));
    const report = await mergeBanks({ ...opts, map: JSON.parse(readFileSync(opts.mapPath, "utf8")) });
    console.log(JSON.stringify(report, null, 2));
  } catch (err) {
    console.error(err.message);
    process.exit(1);
  }
}
