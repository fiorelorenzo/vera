// Whether a release is up (docs/develop/servers/code.md, "Verification"): first the end of what the trigger started on GitHub, then the project's
// address. The address is read by the web reader's own fetch, so it is held to the same policy as `web_fetch` and a watch: public addresses
// only, judged on the one the socket connects to, every redirect judged again, time and size bounded. Nothing of what the page says is kept:
// a sentence here carries the address, a status and fixed words.
import { fetchPage } from "../websearch/web-fetch.mjs";
import { BlockedTargetError } from "../websearch/url-guard.mjs";
import { classifyFailure } from "../watch/failure.mjs";

/** How often the runs and the address are asked again. */
export const POLL_MS = 30_000;
/** A release that started no run by now has none to wait for. */
export const RUN_APPEAR_MS = 2 * 60_000;
export const RUN_MAX_MS = 60 * 60_000;
const ATTEMPT_MS = 10_000;
const MAX_BYTES = 256 * 1024;

const PASSED = new Set(["success", "neutral", "skipped"]);

/**
 * What the trigger's own runs say: the workflow that was dispatched, or those the tag's or the branch's push started on the merged commit.
 *
 * @returns {Promise<{ pending: true } | { failed: (words: object) => string } | { released: string }>} `released` is the commit that went out;
 * a failure is put in words by whoever reads it, in their language (`strings.verify`).
 */
export async function triggerEnd({ api, delivery, kind, target, at }) {
  const waited = at - delivery.verify.startedAt;
  const branch = kind === "tag" ? delivery.tag : kind === "branch" ? target : delivery.base;
  const dispatched = kind === "workflow" ? await api.runs(delivery.repo, { workflow: target, event: "workflow_dispatch", branch: delivery.base, since: delivery.since }) : null;
  // The oldest since the dispatch is ours; one dispatched by somebody else after it is theirs.
  let runs = dispatched ? dispatched.slice(-1) : await api.runs(delivery.repo, { event: "push", branch, sha: delivery.merged });
  // A run cancelled because a newer one took its place (`cancel-in-progress`) did not fail: that one is followed, and what it releases holds ours.
  let newer = null;
  if (runs.some((run) => run.conclusion === "cancelled")) {
    const latest = dispatched ?? (await api.runs(delivery.repo, { event: "push", branch }));
    runs = runs.map((run) => {
      if (run.conclusion !== "cancelled") return run;
      const last = latest.find((each) => each.path === run.path) ?? run;
      if (last.sha !== run.sha) newer = last.sha;
      return last;
    });
  }
  if (!runs.length) {
    if (waited < RUN_APPEAR_MS) return { pending: true };
    return kind === "workflow" ? { failed: (words) => words.noRun(target) } : { released: delivery.merged };
  }
  const broken = runs.find((run) => run.status === "completed" && !PASSED.has(run.conclusion));
  if (broken) return { failed: (words) => words.workflow(broken.path, broken.conclusion) };
  const running = runs.find((run) => run.status !== "completed");
  if (running) return waited < RUN_MAX_MS ? { pending: true } : { failed: (words) => words.stillRunning(running.path) };
  return { released: newer ?? (dispatched ? runs[0].sha : delivery.merged) };
}

/**
 * One request of the project's address.
 *
 * @param {{ check: string, status: number }} rules
 * @param {string | null} version - what the answer must contain, when the project asks for the released version.
 * @param {object} [options] - test hooks of the web reader (`transport`, `resolver`).
 * @returns {Promise<{ ok: boolean, say: (words: object) => string }>}
 */
export async function askAddress({ check, status }, version, options) {
  let page;
  try {
    page = await fetchPage(check, { ...options, anyType: true, maxBytes: MAX_BYTES, timeoutMs: ATTEMPT_MS });
  } catch (error) {
    const { kind } = classifyFailure(error, { isBlocked: (e) => e instanceof BlockedTargetError });
    return { ok: false, say: (words) => words.unreachable(check, words.why[kind] ?? words.why.network) };
  }
  if (page.status !== status) return { ok: false, say: (words) => words.answered(check, page.status) };
  if (version && !page.body.includes(version)) return { ok: false, say: (words) => words.noVersion(check, page.status, version) };
  return { ok: true, say: (words) => (version ? words.answeredVersion(check, page.status, version) : words.answered(check, page.status)) };
}
