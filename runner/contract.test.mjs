// The contract lane: every case of `contract/scenarios.mjs` against the pinned omp, and its transcript held to the recorded one. It needs the binary, so it is chosen and not
// part of the suite: CI runs it when the runner or the pin changed, and every night, through `contract/lane.sh "$(node runner/fetch-omp.mjs <dir>)"`, in a network
// namespace with loopback alone. No model or account is used: the model is a stub on loopback, and whatever else omp asks for goes to a proxy that records and refuses it.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { networkInterfaces, tmpdir } from "node:os";
import { join } from "node:path";
import { after, describe, test } from "node:test";
import { optIn } from "../deploy/test-sandbox/prerequisites.mjs";
import { goldenPath, runScenario } from "./contract/harness.mjs";
import { SCENARIOS } from "./contract/scenarios.mjs";
import { compare, readTranscript } from "./contract/transcript.mjs";
import { PIN, platformKey, sha256OfFile } from "./fetch-omp.mjs";

const binary = process.env.VERA_REAL_OMP;

describe("the pinned omp keeps its contract", { skip: optIn("VERA_REAL_OMP", "the path of the pinned omp (runner/fetch-omp.mjs)"), timeout: 900_000 }, () => {
  const nativesDir = mkdtempSync(join(tmpdir(), "vera-omp-natives-"));
  after(() => rmSync(nativesDir, { recursive: true, force: true }));

  test("there is no network to reach: loopback is the only interface", () => {
    assert.deepEqual(Object.keys(networkInterfaces()).filter((name) => name !== "lo"), [], "run the lane through runner/contract/lane.sh");
  });

  test("it is the pinned release, byte for byte", async () => {
    assert.equal(await sha256OfFile(binary), PIN.sha256[platformKey()]);
    assert.equal(execFileSync(binary, ["--version"], { encoding: "utf8", env: { PATH: "/usr/bin:/bin", HOME: nativesDir, PI_NATIVES_DIR: nativesDir } }).trim(), `omp/${PIN.version}`);
  });

  for (const name of Object.keys(SCENARIOS)) {
    test(name, { timeout: 300_000 }, async () => {
      const entries = await runScenario(name, { binary, nativesDir });
      const { problems, additions } = compare(readTranscript(goldenPath(name)), entries);
      assert.deepEqual(problems, [], "omp no longer says what the recorded transcript holds: read the changelog, then `node runner/contract/record.mjs`");
      if (additions.length) console.log(`${name}: ${additions.length} additions, e.g. ${additions.slice(0, 5).join("; ")}`);
    });
  }
});
