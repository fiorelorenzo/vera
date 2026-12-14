// everything dispatch does with GitHub for a run, in one place, against the Settings service's GitHub App routes (`src/tenant/github-settings.mjs`).
//
//   reservation   a run on a repository of `dispatch.repos` is refused, with the Settings service's own words, unless the app is installed on the repository AND the person's own
//                 GitHub says they can push to it. Nothing is reserved on a refusal. A repository that is not in `dispatch.repos` is not checked and gets no token, as before.
//   start         the run's channel and key for `startWorker`, after a first WRITE token proved that the run can push (`runStart`).
//   the route     `GET /worker/<id>/github-token`: a READ-ONLY installation token for the run's person and repository (contents and pull requests read), asked of Settings again once the held one
//                 is within ten minutes of its expiry. It is what the agent's `gh` and a script holding the run's key can reach, so it can push and merge nothing. Refused for a wrong key,
//                 a finished run or a run with no covered repository: `runToken`.
//   the bridge    the WRITE token (contents and pull requests write) never leaves the dispatch service: the agent's git reaches GitHub through `git-bridge.mjs`, which checks every ref a push
//                 names against the run's own branch before it forwards the push with this token: `tokenFor`, `authorize`.
//   the tool      `open_pull_request` on the run's own channel. Repository and branch come from the run's RECORD, the person from the record's stamp: whatever the agent passes for them is
//                 not read. The pull request is opened with the PERSON's own GitHub token by the Settings service, so the author is the person; the agent never holds a token that can do
//                 that, and never sees any token of it: `openPullRequest`.
//   list_repos    which of the repositories a person is offered they could start a run on right now (`useOf`), so `chat` says "connect GitHub" instead of failing at reservation.
//
// No app secret and no user token ever reaches this process: Settings answers with an installation token narrowed to one repository, or with words.
import { coveredRepo } from "../../tenant/repo-url.mjs";
import { createTokenCache } from "../../tenant/github-settings.mjs";
import { remoteUrlsOf } from "../../agents/agent-stage.mjs";
import { join } from "node:path";
import { withCardLine } from "./repo-card.mjs";
import { emailOfUser } from "./run-artifacts.mjs";
import { egressKeyFor, runKeyFor, runKeyMatches } from "./run-key.mjs";

/** A run is live while its agent can still push: the states `isLive` of the reservation counts. After them the route and the tool refuse. */
const LIVE = new Set(["starting", "running"]);

const TITLE_MAX = 256;
const BODY_MAX = 60_000;
const BRANCH_NAME = /^[A-Za-z0-9._\/-]{1,200}$/;

export const OPEN_PULL_REQUEST_TOOL = {
  name: "open_pull_request",
  description:
    "Open the pull request for this assignment's branch, once you have pushed it with `git push -u origin <branch>`. The repository and the branch are this assignment's own and cannot be changed; the pull request is opened as the person who gave you the assignment. Returns its number and address, or one sentence saying why GitHub did not open it (read it, it says what to do). Never use `gh pr create`: it is not given the right to open one. It is listed only on an assignment that works on a repository the installation's GitHub App covers.",
  inputSchema: {
    type: "object",
    properties: {
      title: { type: "string", description: "The pull request's title, one line" },
      body: { type: "string", description: "The pull request's description, in markdown: what changed, why, how you checked it" },
      draft: { type: "boolean", description: "Open it as a draft. Default false" },
      base: { type: "string", description: "The branch to merge into. Default: the repository's own default branch" },
    },
    required: ["title"],
    additionalProperties: false,
  },
};

/**
 * @param {{
 *   settings: ReturnType<typeof import("../../tenant/github-settings.mjs").createGithubSettings>,
 *   tenant: () => object,
 *   bearer: () => string,
 *   readRun: (identifier: string) => any,
 *   noteRun: (identifier: string, patch: object) => void,
 *   now?: () => number,
 *   useTtlMs?: number,
 *   concurrency?: number,
 *   renewMarginMs?: number,
 * }} deps `renewMarginMs` is how long before a token expires it is made again (ten minutes; the proof's tokens live seconds). `bearer` is the dispatch bearer the run keys derive from; `readRun`/`noteRun` read a run's record and merge a patch into it.
 */
export function createRunGithub({ settings, tenant, bearer, readRun, noteRun, now = Date.now, useTtlMs = 20_000, concurrency = 4, renewMarginMs }) {
  const held = createTokenCache({ now, ...(renewMarginMs === undefined ? {} : { marginMs: renewMarginMs }) });
  const uses = new Map();
  /** The run's installation token of `access` (`read` or `write`), narrowed to its repository, held until ten minutes before it expires, so a run longer than the hour it lives keeps working. */
  const tokenFor = (record, access) => held(`${record.identifier}\n${record.runId}\n${access}`, () => settings.runToken(personOf(record), refer(record.github), access));
  /** The record of the live run that `presentedKey` is the key of and that works on a covered repository, or the status and words of why not: the same answer for a key that is not the run's and a run that does not exist. */
  const authorize = (identifier, presentedKey) => {
    const record = readRun(identifier);
    if (!record || !runKeyMatches(bearer(), record, presentedKey)) return { status: 401, error: "unauthorized" };
    if (!LIVE.has(record.state)) return { status: 410, error: "this assignment has ended: it is given no more GitHub tokens" };
    if (!record.github) return { status: 404, error: "this assignment works on no repository the GitHub App covers" };
    return { record };
  };

  /** The person a call is for, in the shape Settings' identity needs, or null for "the owner" (a run with no stamp, the command line). */
  const personOf = (stamp) => (stamp?.userId ? { userId: stamp.userId, email: stamp.userEmail ?? stamp.email ?? emailOfUser(tenant(), stamp.userId) ?? undefined } : null);
  const refer = (cover) => ({ host: cover.host, repo: cover.repo });

  return {
    tokenFor,
    authorize,

    /** The repository of `dispatch.repos` a checkout is, as `{ host, repo: "owner/name" }`, or null. Judged by the checkout's own remotes, never by its folder's name. */
    coverOf(dispatch, repoPath) {
      let remotes = [];
      try {
        remotes = remoteUrlsOf(join(repoPath, ".git"));
      } catch {
        /* a checkout whose remotes cannot be read is not covered */
      }
      const found = coveredRepo(dispatch, remotes);
      return found ? { host: found.host, repo: `${found.owner}/${found.repo}` } : null;
    },

    /** Throws the Settings service's own sentence when `caller` may not start a run on `cover`; returns quietly when they may. Called before anything is reserved. */
    async reserve(caller, cover) {
      const answer = await settings.access(personOf(caller), refer(cover));
      if (!answer.known) throw new Error(answer.message);
      // A public repository the app does not cover (Settings saw GitHub serve it to anyone): the run is allowed, read only. It is given no token and no channel key, and says so.
      if (!answer.allowed && answer.code === "read_only") return { readOnly: { host: cover.host, repo: cover.repo, message: answer.message } };
      if (!answer.allowed) throw new Error(answer.message);
      return { readOnly: null };
    },

    /**
     * What `startWorker` is given for a run on a covered repository: the run's channel, its key, and the host and repository its git is pointed at (`github-run-env.mjs`). Throws the Settings
     * service's sentence when the run's write token cannot be made, so the run is marked failed with the reason and not started to find out at its first push.
     */
    async runStart(record, { channel }) {
      const cover = record.github;
      const made = await tokenFor(record, "write");
      if (!made.ok) throw new Error(made.message);
      return { channel, key: runKeyFor(bearer(), record), egressKey: egressKeyFor(bearer(), record), host: cover.host, repo: cover.repo };
    },

    /**
     * The answer of `GET /worker/<id>/github-token` for the key presented: `{ status, token }` or `{ status, error }`. The token is the READ-ONLY one: this route is what a script that
     * holds the run's key reaches, and a token that can push is held by the push bridge alone. A wrong key, an unknown run and a finished run all answer the same 401 to a key that is not the run's
     * (no run is confirmed to exist); a right key on a run that has ended is told so.
     */
    async runToken(identifier, presentedKey) {
      const allowed = authorize(identifier, presentedKey);
      if (!allowed.record) return allowed;
      const made = await tokenFor(allowed.record, "read");
      if (!made.ok) return { status: made.code === "unreachable" ? 502 : 403, error: made.message };
      return { status: 200, token: made.token };
    },

    /** The words a run on a public repository the app does not cover is given instead of a token (`record.githubReadOnly`), or null. */
    readOnlyOf(identifier) {
      const record = readRun(identifier);
      return record && LIVE.has(record.state) && record.githubReadOnly ? record.githubReadOnly.message : null;
    },

    /** Whether `identifier` is a live run on a covered repository: the one condition for `open_pull_request` to be listed and callable. */
    hasRepository(identifier) {
      const record = readRun(identifier);
      return Boolean(record && LIVE.has(record.state) && record.github);
    },

    /** The tool: `{ isError, text }`. `args` is the agent's; only `title`, `body`, `draft` and `base` are read of it. */
    async openPullRequest(identifier, args) {
      const record = readRun(identifier);
      if (record && LIVE.has(record.state) && record.githubReadOnly && !record.github) return { isError: true, text: record.githubReadOnly.message };
      if (!record || !LIVE.has(record.state) || !record.github) return { isError: true, text: "this assignment works on no repository the GitHub App covers, so it has no pull request to open here" };
      const title = typeof args?.title === "string" ? args.title.replace(/\s+/g, " ").trim() : "";
      if (!title) return { isError: true, text: "a pull request needs a title" };
      if (title.length > TITLE_MAX) return { isError: true, text: `the title is longer than ${TITLE_MAX} characters: shorten it` };
      if (args.body !== undefined && typeof args.body !== "string") return { isError: true, text: "body is markdown text" };
      if (typeof args.body === "string" && args.body.length > BODY_MAX) return { isError: true, text: `the description is longer than ${BODY_MAX} characters: shorten it` };
      if (args.base !== undefined && (typeof args.base !== "string" || !BRANCH_NAME.test(args.base))) return { isError: true, text: "base is a branch name" };
      if (!record.branch) return { isError: true, text: "this assignment has no branch to open a pull request from" };
      const opened = await settings.pullRequest(personOf(record), {
        host: record.github.host,
        repo: record.github.repo,
        head: record.branch,
        ...(args.base ? { base: args.base } : {}),
        title,
        // A task given a card ends its body with the card line the repository's lint asks for, whatever the agent wrote.
        ...(record.card ? { body: withCardLine(args.body, record.card) } : args.body ? { body: args.body } : {}),
        ...(args.draft === true ? { draft: true } : {}),
      });
      if (!opened.ok) return { isError: true, text: opened.message };
      noteRun(identifier, { pullRequest: { number: opened.number, url: opened.url, openedAt: new Date(now()).toISOString() } });
      return { isError: false, text: JSON.stringify({ number: opened.number, url: opened.url }) };
    },

    /**
     * Whether `caller` could start a run on `cover` right now, for `list_repos`: `{ state: "ready" }`, `{ state: "blocked", code, message }` with Settings' own words, or
     * `{ state: "unknown" }` when Settings could not be asked (never a refusal: this only informs). Held for a short while per person and repository.
     */
    async useOf(caller, cover) {
      const key = `${caller?.userId ?? "owner"}|${cover.host}/${cover.repo}`.toLowerCase();
      const have = uses.get(key);
      if (have && now() - have.at < useTtlMs) return have.value;
      const answer = await settings.access(personOf(caller), refer(cover));
      const value = !answer.known ? { state: "unknown" } : answer.allowed ? { state: "ready" } : answer.code === "read_only" ? { state: "readonly", message: answer.message } : { state: "blocked", code: answer.code, message: answer.message };
      if (answer.known) uses.set(key, { at: now(), value });
      return value;
    },

    /** `useOf` for each of `covers` (an array of `{ cover }` or null), at most `concurrency` calls at a time: the answers in the same order. */
    async usesOf(caller, covers) {
      const out = new Array(covers.length);
      let next = 0;
      const worker = async () => {
        while (next < covers.length) {
          const at = next++;
          out[at] = covers[at] ? await this.useOf(caller, covers[at]) : null;
        }
      };
      await Promise.all(Array.from({ length: Math.min(concurrency, covers.length) }, worker));
      return out;
    },
  };
}
