// What the code service reads of GitHub, with the project's own token (`code.projects[].credential`), read from its file on every request.

export const GITHUB_URL = "https://api.github.com";
const TIMEOUT_MS = 15_000;

export class GitHubError extends Error {
  constructor(status, message) {
    super(message);
    this.name = "GitHubError";
    this.status = status;
  }
}

const FACTS = `query($owner: String!, $name: String!, $ref: String!, $branch: String!, $base: String!, $threads: String, $checks: String) {
  repository(owner: $owner, name: $name) {
    ref(qualifiedName: $ref) { target { oid } }
    pullRequests(headRefName: $branch, baseRefName: $base, states: OPEN, first: 10) { nodes {
      number url isDraft isCrossRepository reviewDecision headRefOid additions deletions changedFiles
      reviewThreads(first: 100, after: $threads) { nodes { isResolved } pageInfo { hasNextPage endCursor } }
      commits(last: 1) { nodes { commit { oid statusCheckRollup { contexts(first: 100, after: $checks) { nodes {
        ... on CheckRun { name status conclusion }
        ... on StatusContext { context state }
      } pageInfo { hasNextPage endCursor } } } } } }
    } }
  }
}`;

const WATCH = `query($owner: String!, $name: String!, $number: Int!) {
  repository(owner: $owner, name: $name) { pullRequest(number: $number) {
    state headRefOid
    latestReviews(first: 30) { nodes { id state body authorAssociation author { login __typename } } }
    reviewThreads(last: 100) { nodes { isResolved comments(last: 20) { nodes { id body path line authorAssociation author { login __typename } } } } }
    commits(last: 1) { nodes { commit { statusCheckRollup { contexts(first: 100) { nodes {
      ... on CheckRun { name status conclusion databaseId summary }
      ... on StatusContext { context state description }
    } } } } } }
  } }
}`;

/** The files a run could rewrite to make its own checks pass, or to run something with the repository's secrets. */
const AUTOMATION = /^\.github\/(workflows|actions)\//;
/** GitHub lists no more files than this for a pull request. */
const MAX_FILES = 3000;
/** The branches the service makes to redo a merge and compare it, and removes at once. */
const SCRATCH = "vera-check";

const PASSED = new Set(["SUCCESS", "NEUTRAL", "SKIPPED"]);
/** A check run or a commit status, as passed, failed or still running. */
const checkOf = (node) => {
  if (node.context !== undefined) return { name: node.context, state: node.state === "SUCCESS" ? "success" : node.state === "PENDING" || node.state === "EXPECTED" ? "pending" : "failure" };
  if (node.status !== "COMPLETED") return { name: node.name, state: "pending" };
  return { name: node.name, state: PASSED.has(node.conclusion) ? "success" : "failure" };
};

export function createGitHub({ token, fetch: send = fetch, url = GITHUB_URL }) {
  /** One request; `ok` lists the other statuses the caller reads as an answer. */
  async function call(method, path, body, ok = []) {
    const res = await send(`${url}${path}`, {
      method,
      headers: { accept: "application/vnd.github+json", authorization: `Bearer ${token()}`, "x-github-api-version": "2022-11-28", ...(body ? { "content-type": "application/json" } : {}) },
      ...(body ? { body: JSON.stringify(body) } : {}),
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    const data = res.status === 204 ? {} : await res.json().catch(() => ({}));
    if (!res.ok && !ok.includes(res.status)) throw new GitHubError(res.status, `GitHub answered ${res.status}: ${data.message ?? "no reason"}`);
    return { status: res.status, data };
  }

  async function graphql(query, variables) {
    const { data } = await call("POST", "/graphql", { query, variables });
    if (data.errors?.length) throw new GitHubError(200, data.errors[0].message);
    return data.data;
  }

  const ref = async (repo, path) => {
    const { status, data } = await call("GET", `/repos/${repo}/git/ref/${path}`, undefined, [404]);
    return status === 404 ? null : data.object.sha;
  };

  /** Whether the pull request adds, changes, renames or removes a workflow or a local action. A list too long to read counts as yes. */
  async function changesWorkflows(repo, number) {
    for (let page = 1; page <= MAX_FILES / 100; page += 1) {
      const { data } = await call("GET", `/repos/${repo}/pulls/${number}/files?per_page=100&page=${page}`);
      if (data.some((file) => AUTOMATION.test(file.filename) || AUTOMATION.test(file.previous_filename ?? ""))) return true;
      if (data.length < 100) return false;
    }
    return true;
  }

  /**
   * Merges `head` (a commit) into `branch`: the merge commit as `{ sha, parents, tree }`, `{ conflict: true }` where GitHub cannot, or null
   * where the branch holds it already.
   */
  async function mergeInto(repo, branch, head, message) {
    const { status, data } = await call("POST", `/repos/${repo}/merges`, { base: branch, head, commit_message: message }, [409]);
    if (status === 409) return { conflict: true };
    return status === 204 ? null : { sha: data.sha, parents: data.parents.map((parent) => parent.sha), tree: data.commit.tree.sha };
  }

  /** Removes a branch that may not be there. */
  const unbranch = (repo, branch) => call("DELETE", `/repos/${repo}/git/refs/heads/${branch}`, undefined, [404, 422]);

  /** The checks the base branch requires, from its protection and from the rulesets that reach it. */
  async function requiredChecks(repo, branch) {
    const name = encodeURIComponent(branch);
    const { data: protection } = await call("GET", `/repos/${repo}/branches/${name}`);
    const required = new Set(protection.protection?.required_status_checks?.contexts ?? []);
    const { status, data } = await call("GET", `/repos/${repo}/rules/branches/${name}?per_page=100`, undefined, [403, 404]);
    // A plan without rulesets says so with a 403; any other 403 is not an answer to read as "nothing required".
    if (status === 403 && !/upgrade/i.test(data.message ?? "")) throw new GitHubError(403, `GitHub answered 403: ${data.message ?? "no reason"}`);
    for (const rule of status === 200 ? data : []) {
      if (rule.type === "required_status_checks") for (const check of rule.parameters.required_status_checks) required.add(check.context);
    }
    return [...required];
  }

  return {
    /** What may bring a card back to its pull request, in one request (`rounds.mjs`): whether it is open, its checks, reviews and threads. */
    async watch(repo, number) {
      const [owner, name] = repo.split("/");
      const { repository } = await graphql(WATCH, { owner, name, number });
      const pull = repository.pullRequest;
      const contexts = pull.commits.nodes[0]?.commit.statusCheckRollup?.contexts.nodes ?? [];
      return {
        open: pull.state === "OPEN",
        merged: pull.state === "MERGED",
        head: pull.headRefOid,
        checks: contexts.map((node) => {
          const { name: check, state } = checkOf(node);
          return { name: check, failed: state === "failure", pending: state === "pending", job: node.databaseId, summary: node.summary ?? node.description ?? "" };
        }),
        reviews: pull.latestReviews.nodes,
        threads: pull.reviewThreads.nodes.map(({ isResolved, comments }) => ({ resolved: isResolved, comments: comments.nodes })),
      };
    },

    mergeInto,

    /** How far `sha` is from the branch `base`: the commits it lacks (`behind`), the base's last (`tip`) and where the two parted (`fork`). */
    async drift(repo, base, sha) {
      const { data } = await call("GET", `/repos/${repo}/compare/${encodeURIComponent(base)}...${sha}`);
      return { behind: data.behind_by, tip: data.base_commit.sha, fork: data.merge_base_commit.sha };
    },

    /**
     * Whether `sha` is `from` with nothing but the base branch merged into it: a commit of two parents, `from` and one the base holds, whose
     * tree is the one GitHub itself makes of those two, merged again on a branch made for it. Who made the commit and what it says of itself
     * count for nothing.
     */
    async isUpdate(repo, sha, from, base) {
      const { data: commit } = await call("GET", `/repos/${repo}/git/commits/${sha}`);
      if (commit.parents.length !== 2 || commit.parents[0].sha !== from) return false;
      const onto = commit.parents[1].sha;
      const { data: held } = await call("GET", `/repos/${repo}/compare/${onto}...${encodeURIComponent(base)}`);
      if (held.status !== "ahead" && held.status !== "identical") return false;
      const scratch = `${SCRATCH}/${sha.slice(0, 12)}`;
      // One left by a life cut short is made again.
      await unbranch(repo, scratch);
      await call("POST", `/repos/${repo}/git/refs`, { ref: `refs/heads/${scratch}`, sha: from });
      try {
        const made = await mergeInto(repo, scratch, onto, "Merge to compare");
        // The parents are checked too: somebody else may have written the branch meanwhile.
        return Boolean(made && !made.conflict && made.parents[0] === from && made.parents[1] === onto && made.tree === commit.tree.sha);
      } finally {
        await unbranch(repo, scratch);
      }
    },

    /** The files the pull request changes that the base changed too since the two parted (`fork` to `tip`): where a conflict is. */
    async changedByBoth(repo, number, fork, tip) {
      const { data } = await call("GET", `/repos/${repo}/compare/${fork}...${tip}`);
      const theirs = new Set((data.files ?? []).map((file) => file.filename));
      const both = [];
      for (let page = 1; page <= 3; page += 1) {
        const { data: files } = await call("GET", `/repos/${repo}/pulls/${number}/files?per_page=100&page=${page}`);
        both.push(...files.flatMap(({ filename }) => (theirs.has(filename) ? [filename] : [])));
        if (files.length < 100) break;
      }
      return both;
    },

    async comment(repo, number, body) {
      await call("POST", `/repos/${repo}/issues/${number}/comments`, { body });
    },

    /** Closes an open pull request, saying why first. False where it was merged or closed already, and nothing is said. */
    async close(repo, number, body) {
      const { data } = await call("GET", `/repos/${repo}/pulls/${number}`);
      if (data.state !== "open") return false;
      await this.comment(repo, number, body);
      await call("PATCH", `/repos/${repo}/pulls/${number}`, { state: "closed" });
      return true;
    },

    /** The log of a job of Actions, by the id of its check run; a token that may not read it is refused. */
    async jobLog(repo, job) {
      const res = await send(`${url}/repos/${repo}/actions/jobs/${job}/logs`, { headers: { accept: "application/vnd.github+json", authorization: `Bearer ${token()}`, "x-github-api-version": "2022-11-28" }, signal: AbortSignal.timeout(TIMEOUT_MS) });
      if (!res.ok) throw new GitHubError(res.status, `GitHub answered ${res.status} to a job's log`);
      return res.text();
    },

    async pull(repo, number) {
      const { data } = await call("GET", `/repos/${repo}/pulls/${number}`);
      return { merged: data.merged, closed: data.state === "closed", mergeSha: data.merge_commit_sha, head: data.head.sha, base: data.base.ref };
    },

    /** Merges the pull request only while its head is `sha`, the commit that was checked. */
    async merge(repo, number, sha, method) {
      const { data } = await call("PUT", `/repos/${repo}/pulls/${number}/merge`, { sha, merge_method: method });
      return data.sha;
    },

    /** Puts `branch` at `sha`, fast-forward only; a branch that is not there is made. */
    async setBranch(repo, branch, sha) {
      const current = await ref(repo, `heads/${branch}`);
      if (current === null) await call("POST", `/repos/${repo}/git/refs`, { ref: `refs/heads/${branch}`, sha });
      else if (current !== sha) {
        const { status, data } = await call("PATCH", `/repos/${repo}/git/refs/heads/${branch}`, { sha, force: false }, [422]);
        if (status !== 422) return;
        // A later commit already there holds this one: released, by a step approved before this.
        const { data: compared } = await call("GET", `/repos/${repo}/compare/${sha}...${current}`);
        if (compared.status !== "ahead") throw new GitHubError(422, `GitHub answered 422: ${data.message ?? "not a fast forward"}`);
      }
    },

    async tag(repo, name, sha) {
      const current = await ref(repo, `tags/${name}`);
      if (current === null) await call("POST", `/repos/${repo}/git/refs`, { ref: `refs/tags/${name}`, sha });
      else if (current !== sha) throw new GitHubError(422, `the tag ${name} is already on another commit`);
    },

    /** Whether `workflow` was dispatched on `branch` since `since` (ISO 8601). */
    async dispatched(repo, workflow, branch, since) {
      const { data } = await call("GET", `/repos/${repo}/actions/workflows/${workflow}/runs?event=workflow_dispatch&branch=${encodeURIComponent(branch)}&created=${encodeURIComponent(`>=${since}`)}&per_page=1`);
      return data.total_count > 0;
    },

    async dispatch(repo, workflow, branch) {
      await call("POST", `/repos/${repo}/actions/workflows/${workflow}/dispatches`, { ref: branch });
    },

    /** The workflow runs of `event` on `branch`, newest first: of one `workflow` since `since`, or of every one on the commit `sha`. */
    async runs(repo, { workflow, event, branch, sha, since }) {
      const query = new URLSearchParams({ event, branch, per_page: "100", ...(sha ? { head_sha: sha } : {}), ...(since ? { created: `>=${since}` } : {}) });
      const { data } = await call("GET", `/repos/${repo}/actions/${workflow ? `workflows/${workflow}/` : ""}runs?${query}`);
      return data.workflow_runs.map((run) => ({ path: run.path, status: run.status, conclusion: run.conclusion, sha: run.head_sha }));
    },

    /** Opens the revert of a merged pull request, as GitHub's own button does, or finds the one opened before. */
    async revert(repo, number) {
      const { data: merged } = await call("GET", `/repos/${repo}/pulls/${number}`);
      // The name GitHub gives the branch of a revert.
      const head = `${repo.split("/")[0]}:revert-${number}-${merged.head.ref}`;
      const { data: open } = await call("GET", `/repos/${repo}/pulls?state=all&base=${encodeURIComponent(merged.base.ref)}&head=${encodeURIComponent(head)}`);
      if (open[0]) return { number: open[0].number, url: open[0].html_url, sha: open[0].head.sha };
      try {
        const made = (await graphql("mutation($id: ID!) { revertPullRequest(input: { pullRequestId: $id }) { revertPullRequest { number url headRefOid } } }", { id: merged.node_id })).revertPullRequest.revertPullRequest;
        return { number: made.number, url: made.url, sha: made.headRefOid };
      } catch (error) {
        // A revert that does not apply is refused for good, though GraphQL answers 200.
        throw error.status === 200 ? new GitHubError(422, error.message) : error;
      }
    },

    /** The branch's commit and the open pull request from it to `base`, one from a fork never counted. */
    async facts(repo, branch, base) {
      const [owner, name] = repo.split("/");
      const variables = { owner, name, branch, base, ref: `refs/heads/${branch}`, threads: null, checks: null };
      let pull = null;
      let head = null;
      let unresolved = 0;
      const checks = [];
      // Each list is paged on its own; a list already read to its end is asked from its last cursor, which answers nothing more.
      for (;;) {
        const { repository } = await graphql(FACTS, variables);
        head = repository.ref?.target.oid ?? null;
        const node = repository.pullRequests.nodes.find((candidate) => !candidate.isCrossRepository);
        if (!node) return { head, pull: null };
        const threads = node.reviewThreads;
        const commit = node.commits.nodes[0]?.commit;
        const contexts = commit?.statusCheckRollup?.contexts;
        unresolved += threads.nodes.filter((thread) => !thread.isResolved).length;
        checks.push(...(contexts?.nodes ?? []).map(checkOf));
        pull = { number: node.number, url: node.url, head: commit?.oid === node.headRefOid ? node.headRefOid : (commit?.oid ?? null), draft: node.isDraft, changesRequested: node.reviewDecision === "CHANGES_REQUESTED", files: node.changedFiles, additions: node.additions, deletions: node.deletions };
        if (!threads.pageInfo.hasNextPage && !contexts?.pageInfo.hasNextPage) {
          return { head, pull: { ...pull, unresolvedThreads: unresolved, checks, required: await requiredChecks(repo, base), changesWorkflows: await changesWorkflows(repo, pull.number) } };
        }
        variables.threads = threads.pageInfo.endCursor ?? variables.threads;
        variables.checks = contexts?.pageInfo.endCursor ?? variables.checks;
      }
    },
  };
}
