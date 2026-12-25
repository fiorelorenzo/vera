// `web_research`: the websearch service's multi-round research, run as the person who asked (`research.mjs` is the loop; this is what it runs on).
//
// What it runs on, and whose it is:
//   model + search  the research job's model for the person who asked, on their own account or key (`providers/person-jobs.mjs`, the same
//                   session `web_search` takes): a research run spends the plan of the person who started it.
//   pages           `readPageText` (web-fetch.mjs): the same reader and the same address policy as `web_fetch`. A run cannot open an address the policy refuses.
//   who             the identity header of the call (`x-vera-identity`, audience `websearch`, which the head signs into the mount: `identityServers`), never an
//                   argument. The header is checked here and forwarded UNCHANGED to the Settings service, under this service's own bearer. A header the head
//                   did not sign, or signed for another audience, is refused; a call with no header at all is refused. An identity lives a minute, so the
//                   model and the accounts are asked once, when the run starts, and kept for it (a run is not served by an account taken away during it).
//
// A run is bounded (rounds, pages, tokens, seconds: `models.services.research.limits`, defaults in `research.mjs`) and answers with its report or, when
// a cap cut it short, the partial report. The MCP framing of this server is a single JSON answer per call, so there is no progress to stream: the wall-time
// cap is what makes a long run end with something instead of the client's timeout ending it with nothing (the server entry's `timeout` must stay above it).
import { randomBytes } from "node:crypto";
import { searchSources, searchTarget, unnamedCall } from "./provider-search.mjs";
import { runResearch } from "./research.mjs";
import { readPageText } from "./web-fetch.mjs";

/** The runs a service takes at once: each one is up to a dozen page reads and a few dozen model calls of a person's plan. */
export const MAX_CONCURRENT_RUNS = 3;
export const MAX_QUESTION_CHARS = 4_000;
export const MAX_CONTEXT_CHARS = 8_000;

const fail = (text) => ({ isError: true, text });

/**
 * @param {object} deps
 * @param {() => import("../../tenant/tenant.mjs").Tenant} deps.tenant - the tenant, read at each call (a limit changed in Settings applies to the next run).
 * @param {{ open: Function }} deps.jobs - `createPersonJobs`.
 * @param {object} [deps.pageOptions] - `readPageText`'s test options (`transport`, `resolver`).
 * @param {typeof readPageText} [deps.readPage]
 * @param {() => number} [deps.now]
 * @param {(line: string) => void} [deps.log]
 */
export function createWebResearch({ tenant: tenantNow, jobs, pageOptions = {}, readPage = readPageText, now = Date.now, log = (line) => process.stderr.write(`${line}\n`) }) {
  let active = 0;
  return {
    /** The tool body: `{ isError, text }`. */
    async webResearch(args, headers = {}) {
      const question = String(args?.question ?? "").trim();
      if (!question) return fail("question is required");
      if (question.length > MAX_QUESTION_CHARS) return fail(`the question is longer than ${MAX_QUESTION_CHARS} characters: state what to find out, and put what is already known in context`);
      const context = String(args?.context ?? "").trim();
      if (context.length > MAX_CONTEXT_CHARS) return fail(`context is longer than ${MAX_CONTEXT_CHARS} characters`);

      const unnamed = unnamedCall(headers, "web_research");
      if (unnamed) return unnamed;

      let tenant;
      try {
        tenant = tenantNow();
      } catch (err) {
        return fail(String(err?.message ?? err));
      }
      if (active >= MAX_CONCURRENT_RUNS) return fail(`${MAX_CONCURRENT_RUNS} research runs are already in progress: try again when one has finished`);
      active += 1;
      const id = randomBytes(3).toString("hex");
      try {
        const { target, error } = await searchTarget(jobs, headers, "web_research");
        if (error) return error;
        const result = await runResearch({
          question,
          context,
          limits: tenant.models.services.research?.limits,
          complete: (request) => target.client.call(request),
          search: ({ query, timeoutMs }) => searchSources(target, { query, timeoutMs }),
          readPage: (url, options) => readPage(url, { ...pageOptions, ...options }),
          now,
          log: (line) => log(`[websearch] research ${id} ${line}`),
        });
        log(`[websearch] research ${id} ended: ${result.stop}, ${result.rounds} rounds, ${result.sources.length} pages, ${result.tokens} tokens, ${Math.round(result.elapsedMs / 1000)} s`);
        return { isError: false, text: result.markdown };
      } catch (err) {
        // What reaches here is a run that could do nothing (a refused page is recorded in the report, never an error of the run).
        return fail(String(err?.message ?? err));
      } finally {
        active -= 1;
      }
    },
  };
}
