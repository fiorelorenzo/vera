// LOR-1161: fetches, once, while the head's image is built, the packages a tenant's `npx` servers run (`packages/core/stdio-pin.mjs`'s `npxPackageSets`, written by `stage.mjs` as
// `build/npx-packages.json`). `npx -y name@1.2.3` looks for the package in `~/.npm/_npx/<hash of the specs>` and installs it there when it is missing; with it in the image, a head
// (the running one, the next one an update starts beside it, a restart) finds it and starts the server with no download or install (npm still reads the package's metadata, a read), so two starts never write into one cache.
// `npm exec --package=<spec> -- <command>` names the same directory `npx -y <spec>` does (measured with npm 10: the same hash), which is what makes the copy the one the server finds.
// One set at a time, so even this build never installs two at once.
//
//   node warm-npx.mjs <npx-packages.json>
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";

/**
 * The `npm` argv that installs one set of specs into npx's cache and runs nothing of them.
 *
 * @param {string[]} specs
 * @returns {string[]}
 */
export function warmArgs(specs) {
  return ["exec", "--yes", ...specs.map((spec) => `--package=${spec}`), "--", "node", "-e", "0"];
}

/** @param {string} file a JSON array of arrays of specs */
export function warm(file, { run = spawnSync } = {}) {
  const sets = JSON.parse(readFileSync(file, "utf8"));
  for (const specs of sets) {
    const result = run("npm", warmArgs(specs), { stdio: "inherit" });
    if (result.status !== 0) throw new Error(`fetching ${specs.join(", ")} for the head's image failed (npm exit ${result.status})`);
  }
  return sets.length;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    console.log(`fetched ${warm(process.argv[2])} npx package set(s)`);
  } catch (err) {
    console.error(err.message ?? String(err));
    process.exitCode = 1;
  }
}
