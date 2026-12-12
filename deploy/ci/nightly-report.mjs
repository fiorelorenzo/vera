#!/usr/bin/env node
// The last job of `.github/workflows/nightly.yml`: reads what the night's lanes wrote, and when the night failed opens a GitHub issue that names the tests.
//
//   node deploy/ci/nightly-report.mjs --results <dir> --out <dir>
//
// Reads `NEEDS` (the lanes' results, `toJSON(needs)`), `GITHUB_REPOSITORY`, `GITHUB_RUN_ID` and `GITHUB_SERVER_URL`, and talks to GitHub through `gh` (`GH_TOKEN`).
//
// A night fails when a lane failed, a test failed, or a test is chronically flaky. Flaky: the mock e2e suite retries a failing test twice, and the nightly lets a test that passed
// only on a retry stay green for that night (`E2E_ALLOW_RETRIED_PASS`); this script writes the night's retried passes to `<out>/retried.json`, the workflow uploads it as the artifact
// `nightly-retried`, and a test that appears in THRESHOLD of the last WINDOW nights (this one and the earlier scheduled runs' artifacts) fails the night.
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

export const WINDOW = 14;
export const THRESHOLD = 3;
const LISTED = 40;

/** The tests of a Playwright JSON report, as `{ failed, retried }` lists of `file › titles`. */
export function collectPlaywright(report) {
  const out = { failed: [], retried: [] };
  const walk = (suite, titles) => {
    // A file's own suite carries the file name as its title: the spec's `file` says it already.
    const here = suite.file && suite.title === suite.file ? titles : [...titles, suite.title].filter(Boolean);
    for (const spec of suite.specs ?? []) {
      const name = [spec.file, ...here, spec.title].join(" › ");
      const statuses = (spec.tests ?? []).map((t) => t.status);
      if (statuses.includes("unexpected")) out.failed.push(name);
      else if (statuses.includes("flaky")) out.retried.push(name);
    }
    for (const child of suite.suites ?? []) walk(child, here);
  };
  for (const suite of report.suites ?? []) walk(suite, []);
  return out;
}

/** The failed tests of a jest JSON report; `root` is the checkout's path, cut off the file names. */
export function collectJest(report, root = "") {
  const failed = [];
  for (const file of report.testResults ?? []) {
    if (file.status !== "failed") continue;
    const name = file.name.startsWith(root) ? file.name.slice(root.length).replace(/^\/+/, "") : file.name;
    const cases = (file.assertionResults ?? []).filter((a) => a.status === "failed");
    // A suite that did not run at all (an import that throws) has no failed case: the file is what failed.
    if (cases.length === 0) failed.push(`${name} › suite failed to run`);
    for (const a of cases) failed.push(`${name} › ${a.fullName}`);
  }
  return { failed, retried: [] };
}

/** Every JSON report under `dir`: Playwright's `results.json` and jest's `--json` files, told apart by their shape. */
export function collectDir(dir, root) {
  const out = { failed: [], retried: [] };
  const visit = (path) => {
    for (const entry of readdirSync(path, { withFileTypes: true })) {
      const full = join(path, entry.name);
      if (entry.isDirectory()) visit(full);
      else if (entry.name.endsWith(".json")) {
        let report;
        try {
          report = JSON.parse(readFileSync(full, "utf8"));
        } catch {
          continue;
        }
        const found = Array.isArray(report.testResults) ? collectJest(report, root) : Array.isArray(report.suites) ? collectPlaywright(report) : null;
        if (!found) continue;
        out.failed.push(...found.failed);
        out.retried.push(...found.retried);
      }
    }
  };
  visit(dir);
  return out;
}

/** The retried passes of tonight that reach THRESHOLD nights in the window; `history` is one list of names per earlier night (at most WINDOW - 1 of them). */
export function chronic(tonight, history, { window = WINDOW, threshold = THRESHOLD } = {}) {
  const earlier = history.slice(0, window - 1);
  const result = [];
  for (const name of new Set(tonight)) {
    const nights = 1 + earlier.filter((names) => names.includes(name)).length;
    if (nights >= threshold) result.push({ name, nights });
  }
  return result.sort((a, b) => b.nights - a.nights || a.name.localeCompare(b.name));
}

const list = (items) => {
  const shown = items.slice(0, LISTED).map((i) => `- \`${String(i).replaceAll("`", "'")}\``);
  return [...shown, ...(items.length > LISTED ? [`- and ${items.length - LISTED} more, in the run's artifacts`] : [])].join("\n");
};

/** The issue's title and body; null when the night is green. */
export function renderIssue({ date, runUrl, lanes, failed, chronicTests, window = WINDOW, threshold = THRESHOLD }) {
  const badLanes = Object.entries(lanes).filter(([, result]) => result === "failure" || result === "cancelled");
  if (badLanes.length === 0 && failed.length === 0 && chronicTests.length === 0) return null;
  const parts = [`The nightly run of ${date} failed: ${runUrl}`];
  if (failed.length > 0) parts.push(`### Failing tests (${failed.length})`, list(failed));
  if (chronicTests.length > 0) {
    parts.push(
      `### Passed only on a retry on ${threshold} of the last ${window} nights (${chronicTests.length})`,
      list(chronicTests.map((t) => `${t.name} (${t.nights} nights)`)),
    );
  }
  if (badLanes.length > 0) parts.push("### Lanes that did not succeed", badLanes.map(([lane, result]) => `- \`${lane}\`: ${result}`).join("\n"));
  const count = failed.length + chronicTests.length;
  return { title: `Nightly ${date}: ${count > 0 ? `${count} test${count === 1 ? "" : "s"}` : `${badLanes.length} lane${badLanes.length === 1 ? "" : "s"}`} failing`, body: parts.join("\n\n") };
}

const gh = (...args) => execFileSync("gh", args, { encoding: "utf8", stdio: ["ignore", "pipe", "inherit"] });

/** The retried-pass lists of the last scheduled nights before this run, newest first; a night with no artifact counts as none. */
function earlierNights(repo, runId) {
  const runs = JSON.parse(gh("api", `repos/${repo}/actions/workflows/nightly.yml/runs?event=schedule&status=completed&per_page=${WINDOW}`)).workflow_runs;
  const nights = [];
  for (const run of runs.filter((r) => String(r.id) !== String(runId)).slice(0, WINDOW - 1)) {
    const dir = mkdtempSync(join(tmpdir(), "night-"));
    try {
      gh("run", "download", String(run.id), "-R", repo, "-n", "nightly-retried", "-D", dir);
      nights.push(JSON.parse(readFileSync(join(dir, "retried.json"), "utf8")));
    } catch {
      nights.push([]); // expired, or the run never got to upload it
    }
  }
  return nights;
}

function arg(name) {
  const i = process.argv.indexOf(`--${name}`);
  if (i < 0 || !process.argv[i + 1]) throw new Error(`nightly-report: --${name} is required`);
  return process.argv[i + 1];
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const repo = process.env.GITHUB_REPOSITORY;
  const runId = process.env.GITHUB_RUN_ID;
  const lanes = Object.fromEntries(Object.entries(JSON.parse(process.env.NEEDS ?? "{}")).map(([lane, v]) => [lane, v.result]));
  const found = collectDir(arg("results"), `${process.env.GITHUB_WORKSPACE ?? ""}/`);
  const out = arg("out");
  mkdirSync(out, { recursive: true });
  writeFileSync(join(out, "retried.json"), JSON.stringify([...new Set(found.retried)]));

  const chronicTests = chronic(found.retried, earlierNights(repo, runId));
  const issue = renderIssue({
    date: new Date().toISOString().slice(0, 10),
    runUrl: `${process.env.GITHUB_SERVER_URL}/${repo}/actions/runs/${runId}`,
    lanes,
    failed: found.failed,
    chronicTests,
  });
  if (!issue) {
    console.log(`the night is green (${found.retried.length} test(s) passed on a retry, none often enough to fail it)`);
    process.exit(0);
  }
  console.log(`${issue.title}\n\n${issue.body}`);
  // One open issue at a time: a night that fails again while the last is open adds to it.
  const open = JSON.parse(gh("issue", "list", "-R", repo, "--label", "nightly", "--state", "open", "--json", "number", "--limit", "1"));
  if (open.length > 0) {
    gh("issue", "comment", String(open[0].number), "-R", repo, "--body", `${issue.title}\n\n${issue.body}`);
  } else {
    try {
      gh("label", "create", "nightly", "-R", repo, "--color", "D93F0B", "--description", "a nightly run failed");
    } catch {
      // it exists
    }
    gh("issue", "create", "-R", repo, "--title", issue.title, "--body", issue.body, "--label", "nightly");
  }
  process.exit(1);
}
