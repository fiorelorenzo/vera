#!/usr/bin/env node
// Removes the worktrees and research scratch directories of finished dispatch runs. Moved here from the corpus's
// pickup loop when Linear stopped being a place work starts from (LOR-586): the
// pickup half is gone, the cleanup half is unchanged and still has to run, because every
// `dispatch_issue` and `dispatch_repo_task` leaves a worktree behind.
//
// Dispatch mechanics (the lock, the cap, creating the worktree) stay in dispatch.mjs; this
// file only decides when a run's leftovers may go. Every worktree, repo and issue call goes through
// the tenant's worker runner (`workerRunner()` in dispatch.mjs); it owns only the runs this
// product's dispatch started, found by their records, so a worktree somebody made by hand is never
// a candidate.
//
// CLI:
//   reap.mjs [--dry-run]            one periodic pass (cron, via reap.sh)
//   reap.mjs --reap-now <identifier>  what dispatch.mjs's --internal-finish calls the instant a
//                                   run's own shell exits (LOR-325): waits for that shell to
//                                   leave the worktree, then runs the same pass. A worker
//                                   finishing never starts another one.

import { execFileSync } from "node:child_process";
import { appendFileSync, mkdirSync, existsSync, writeFileSync, readdirSync, readlinkSync, rmSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { worktreeGitSync } from "../../agents/safe-git.mjs";
import { finishRun, listRuns, workerRunner, readRunRecord, researchScratchRoot } from "../dispatch/dispatch.mjs";
import { supervisorAlive } from "../dispatch/supervisor-alive.mjs";

const HOME = homedir();
const LOG = process.env.DISPATCH_LOG_FILE ?? join(HOME, ".local/state/dispatch-reap.log");
// Written into a worktree this module deliberately keeps (see `preserve`), so it is also the
// one untracked file that must never itself count as a reason to keep one. The name is read
// by the corpus janitor's Phase 6 (`agent-session-janitor.sh`), so it does not change.
export const PRESERVE_MARKER = ".agent-pickup-preserve";

// Both kinds of run are found through their own record (an issue run by `reapFinished`, an
// ad-hoc one by `reapTasks`). Reading every worktree on the box would let this remove something a
// hand-run wave still needs.

mkdirSync(join(HOME, ".local/state"), { recursive: true });

// `dry` also prints, so `--dry-run` shows what it would do without reading the log file.
function log(m, { dry = false } = {}) {
  const line = `${new Date().toISOString()} ${m}\n`;
  appendFileSync(LOG, line);
  if (process.stdout.isTTY || dry) process.stdout.write(line);
}

// --- cleanup ---------------------------------------------------------------

// A finished run leaves a worktree behind. Only the ones whose issue actually reached a terminal
// state are removed: a run that escalated, crashed or is waiting on a gate keeps its worktree,
// because that is the only place its evidence lives. Anything genuinely abandoned is caught later
// by the janitor's Phase 6.
export async function reapFinished({ dry = false } = {}) {
  const runner = workerRunner();
  let n = 0;
  for (const run of listRuns()) {
    if (run.kind !== "issue" || !["running", "failed"].includes(run.state)) continue;
    const p = String(run.worktree || "");
    // A planned path whose worktree was never created (a dry run, a dispatch that failed before git
    // ran) has nothing to remove and nothing to protect.
    if (!p || !existsSync(p)) continue;
    // The worker is still working, or its supervisor is still finishing: not yet.
    if (supervisorAlive(readRunRecord(run.identifier)) || processInside(p)) continue;
    const identifier = run.identifier;
    const found = await runner.fetchIssue({ identifier, tolerate: true });
    const state = String(found?.issue?.state ?? "");
    if (!["Done", "Canceled"].includes(state)) {
      log(`KEEP ${p}: issue ${identifier} is ${state || "unknown"}, not finished`, { dry });
      preserve(p, `issue ${identifier} is ${state || "unknown"}, not finished`, { dry });
      continue;
    }
    // `Done` is the worker's own claim about its own work, and the worktree is
    // the only copy of the branch, so removing it on that claim alone would
    // destroy the evidence if the claim were wrong. Ask GitHub instead: the
    // branch must be merged. `Canceled` needs no PR by definition.
    if (state === "Done" && !mergedOnRemote(p)) {
      log(`KEEP ${p}: ${identifier} says Done but no merged PR for its branch`, { dry });
      preserve(p, `${identifier} says Done but no merged PR for its branch`, { dry });
      if (!dry) {
        await runner.addIssueComment({
          identifier,
          body: `This issue is \`Done\` but the reaper cannot find a merged pull request for the branch in \`${p}\`. The worktree is kept so the work is not lost. Either the PR is still open, or the run set the status without shipping.`,
        });
      }
      continue;
    }
    if (dry) { log(`would remove finished worktree ${p} (${identifier} ${state})`, { dry }); n++; continue; }
    await runner.removeWorktree({ path: p, repoPath: readRunRecord(identifier)?.repoPath });
    finishRun(identifier, { state: state === "Canceled" ? "removed" : "done" });
    log(`removed finished worktree ${p} (${identifier} ${state})`);
    n++;
  }
  return n;
}

// An ad-hoc run has no issue whose state could say "this is over", so its own record is the
// signal: the supervisor's finish writes `finished` or `failed` when the run ends. Without
// this, every `dispatch_repo_task` left a worktree behind forever, holding a checkout nothing
// would ever open again (seen 2026-09-12 with two of them after the first real runs).
//
// What decides removal is whether anything would be LOST, not whether the work succeeded: a
// failed run whose branch is pushed has its evidence on the remote, and a successful one that
// never committed has no evidence at all. So the worktree goes when the branch holds nothing
// that exists only here, and stays, with a preserve marker, whenever it does.
export async function reapTasks({ dry = false } = {}) {
  const runner = workerRunner();
  let n = 0;
  for (const run of listRuns()) {
    if (run.kind !== "task" || !["finished", "failed"].includes(run.state)) continue;
    const p = String(run.worktree || "");
    if (!p) continue;

    // The directory can be gone while the repo still lists the worktree: removing a directory by
    // hand leaves git's record behind. Pruning it is what clears it.
    if (!existsSync(p)) {
      if (dry) { log(`would clear orphaned worktree record ${p} (${run.identifier})`, { dry }); n++; continue; }
      await runner.removeWorktree({ path: p, repoPath: readRunRecord(run.identifier)?.repoPath });
      finishRun(run.identifier, { state: "done", note: "directory was already gone; the worktree record was cleared" });
      log(`cleared orphaned worktree record ${p} (${run.identifier})`);
      n++;
      continue;
    }
    // Liveness is a process holding the directory (or the run's supervisor still being there),
    // not a record: a record outlives the process that wrote it.
    if (supervisorAlive(readRunRecord(run.identifier)) || processInside(p)) { log(`KEEP ${p}: a process is still working there`, { dry }); continue; }

    const git = (...args) => {
      try { return worktreeGitSync(p, args, { encoding: "utf8", timeout: 60_000 }).trim(); }
      catch (e) { if (e?.code === "EPINMISMATCH") log(`KEEP ${p}: ${e.message}`, { dry }); return null; }
    };
    const status = git("status", "--porcelain");
    if (status === null) { log(`KEEP ${p}: not a readable git worktree`, { dry }); continue; }
    // The marker is this module's own output, so counting it as an uncommitted change made
    // every preservation permanent: whatever kept a worktree once, the marker kept it
    // forever afterwards. Measured 2026-09-18 on six brainstorm probe worktrees from
    // 09-14, held for four days by nothing but their own markers.
    const dirty = status.split("\n")
      .filter((l) => l.trim() && statusPath(l) !== PRESERVE_MARKER)
      .join("\n");
    if (dirty) { log(`KEEP ${p}: uncommitted changes`, { dry }); preserve(p, "uncommitted changes from an ad-hoc run", { dry }); continue; }
    // With an upstream, unpushed commits are the thing that exists only here. Without one,
    // any commit past origin/main is.
    const local = git("log", "--oneline", "@{u}..HEAD") ?? git("log", "--oneline", "origin/main..HEAD");
    if (local === null) { log(`KEEP ${p}: cannot tell what is unpushed`, { dry }); preserve(p, "cannot tell what is unpushed", { dry }); continue; }
    if (local) { log(`KEEP ${p}: ${local.split("\n").length} commit(s) exist only here`, { dry }); preserve(p, "commits that exist only in this worktree", { dry }); continue; }

    if (dry) { log(`would remove ad-hoc worktree ${p} (${run.identifier} ${run.state})`, { dry }); n++; continue; }
    await runner.removeWorktree({ path: p, repoPath: readRunRecord(run.identifier)?.repoPath });
    finishRun(run.identifier, { state: "done" });
    log(`removed ad-hoc worktree ${p} (${run.identifier} ${run.state})`);
    n++;
  }
  return n;
}

// A research run has no repository, so nothing can be lost by removing what it leaves: its report is the final message in
// the run's event log (written before the supervisor's finish command ran, which is what ended the run), and the scratch
// directory holds only the notes and pages it read. So it goes the moment the run has ended and nothing is working in it,
// and the record becomes `done`, as an ad-hoc run's does. Only a directory directly under the research root is ever removed,
// whatever a record says its worktree is.
export async function reapResearch({ dry = false } = {}) {
  const root = resolve(researchScratchRoot());
  let n = 0;
  for (const run of listRuns()) {
    if (run.kind !== "research" || !["finished", "failed"].includes(run.state)) continue;
    const p = resolve(String(run.worktree || ""));
    if (dirname(p) !== root) { log(`KEEP ${p}: not a directory under ${root}`, { dry }); continue; }
    if (supervisorAlive(readRunRecord(run.identifier)) || (existsSync(p) && processInside(p))) { log(`KEEP ${p}: a process is still working there`, { dry }); continue; }
    if (dry) { log(`would remove research scratch directory ${p} (${run.identifier} ${run.state})`, { dry }); n++; continue; }
    rmSync(p, { recursive: true, force: true });
    finishRun(run.identifier, { state: "done" });
    log(`removed research scratch directory ${p} (${run.identifier} ${run.state})`);
    n++;
  }
  return n;
}

// True when some process is actually WORKING inside this path. `/proc/<pid>/cwd` is a symlink
// the kernel keeps honest, so this answers about reality rather than about a record somebody
// forgot to update. Unreadable entries belong to other users or died mid-scan.
//
// The worker's supervisor is not inside the worktree (it runs from the home directory), and it
// ends the agent's whole process group when the run ends, so a finished run leaves nothing here.
export function processInside(path) {
  for (const pid of readdirSync("/proc")) {
    if (!/^\d+$/.test(pid)) continue;
    try {
      if (!readlinkSync(`/proc/${pid}/cwd`).startsWith(path)) continue;
      return true;
    } catch { /* gone or not ours */ }
  }
  return false;
}

// The path out of a `git status --porcelain` v1 line: two status columns, a space, then
// the path, quoted when it holds unusual characters and written `old -> new` for a
// rename, whose new name is the one that exists on disk.
export function statusPath(line) {
  let p = line.slice(3);
  const arrow = p.lastIndexOf(" -> ");
  if (arrow >= 0) p = p.slice(arrow + 4);
  return p.startsWith('"') && p.endsWith('"') ? p.slice(1, -1) : p;
}

// Explicit preservation marker for LOR-170: the janitor's Phase 6 (dead worktree
// directory sweep) checks for this file and skips anything that carries it, on top of
// its existing rule that a directory with a live `.git` is never a candidate at all.
// This is defense in depth for the case those two facts ever come apart (the git side
// is removed by something other than this module while the run is still meant to be kept).
export function preserve(worktreePath, reason, { dry = false } = {}) {
  if (dry) return;
  try {
    writeFileSync(join(worktreePath, PRESERVE_MARKER),
      `${new Date().toISOString()} kept by reap.mjs: ${reason}\n`);
  } catch (e) {
    log(`WARN could not write preserve marker in ${worktreePath}: ${String(e.message || e)}`);
  }
}

// True only when GitHub says a PR for this worktree's branch was merged. A
// squash merge leaves the local branch pointing at a commit that is NOT an
// ancestor of origin/main, so an ancestry test would answer "not merged" for
// every successful run: the PR state is the only honest signal.
export function mergedOnRemote(worktreePath) {
  const git = (args) => {
    try { return worktreeGitSync(worktreePath, args, { encoding: "utf8", timeout: 60_000 }).trim(); }
    catch { return ""; }
  };
  const branch = git(["rev-parse", "--abbrev-ref", "HEAD"]);
  if (!branch || branch === "HEAD") return false;
  const slug = git(["remote", "get-url", "origin"]).replace(/.*github\.com[:/]/, "").replace(/\.git$/, "");
  if (!slug) return false;
  try {
    const out = execFileSync("gh", ["pr", "list", "-R", slug, "--head", branch, "--state", "merged", "--json", "number", "--jq", "length"],
      { encoding: "utf8", timeout: 60_000 });
    return Number(out.trim()) > 0;
  } catch { return false; }
}

// --- on-demand reap ----------------------------------------------------------
// Called by dispatch.mjs's --internal-finish the instant a run's own shell is about to
// exit (LOR-325), instead of only from the hourly pass. The decision rule is not
// duplicated: this calls the exact reapFinished/reapTasks the periodic path calls, just
// sooner, so a run that is not actually eligible (unpushed commits, issue not yet Done, PR
// not yet merged) is left exactly as those two already leave it, for the next hourly pass
// to reconsider.
//
// The one thing this owns that the periodic path does not need: the shell that called this is
// itself a process sitting inside the worktree (this runs as its own synchronous tail), so
// reaping immediately would see that shell as "still busy" and do nothing. Polling for it
// to actually be gone, instead of a fixed delay, is what gets the worktree gone in seconds
// rather than racing the exit (too early) or overshooting a guessed delay (too slow): the
// exit is gated on a chat POST whose latency varies with the network.
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

export async function reapNow(identifier) {
  if (!identifier) return;
  const run = listRuns().find((r) => r.identifier === identifier);
  const p = String(run?.worktree || "");
  if (p && existsSync(p)) {
    const deadline = Date.now() + 15_000;
    while (processInside(p) && Date.now() < deadline) await sleep(300);
  }
  await reapFinished();
  await reapTasks();
  await reapResearch();
}

// --- CLI ----------------------------------------------------------------------

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const argv = process.argv.slice(2);
  const at = argv.indexOf("--reap-now");
  try {
    if (at >= 0) {
      await reapNow(argv[at + 1]);
    } else {
      const dry = argv.includes("--dry-run");
      const n = (await reapFinished({ dry })) + (await reapTasks({ dry })) + (await reapResearch({ dry }));
      log(`${dry ? "would reap" : "reaped"} ${n} worktree(s)`, { dry });
    }
  } catch (e) {
    log(`${at >= 0 ? "REAP-NOW " : ""}ERROR ${String(e.message || e).slice(0, 400)}`, { dry: true });
    process.exit(1);
  }
}
