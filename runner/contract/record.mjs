#!/usr/bin/env node
// Records the golden transcripts from a real omp, after a pin bump changed what the lane saw: `node runner/contract/record.mjs <omp binary> [case...]`. Read the diff: it is
// what changed in omp's protocol.
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { goldenPath, runScenario } from "./harness.mjs";
import { SCENARIOS } from "./scenarios.mjs";
import { writeTranscript } from "./transcript.mjs";

const [binary, ...only] = process.argv.slice(2);
if (!binary) {
  console.error("usage: node runner/contract/record.mjs <omp binary> [case...]");
  process.exit(2);
}
const nativesDir = mkdtempSync(join(tmpdir(), "vera-omp-natives-"));
try {
  for (const name of only.length ? only : Object.keys(SCENARIOS)) {
    const entries = await runScenario(name, { binary: resolve(binary), nativesDir });
    mkdirSync(dirname(goldenPath(name)), { recursive: true });
    writeTranscript(goldenPath(name), entries);
    console.log(`${name}: ${entries.length} entries`);
  }
} finally {
  rmSync(nativesDir, { recursive: true, force: true });
}
