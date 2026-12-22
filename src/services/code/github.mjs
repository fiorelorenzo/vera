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
      number url isDraft isCrossRepository reviewDecision headRefOid
      reviewThreads(first: 100, after: $threads) { nodes { isResolved } pageInfo { hasNextPage endCursor } }
      commits(last: 1) { nodes { commit { oid statusCheckRollup { contexts(first: 100, after: $checks) { nodes {
        ... on CheckRun { name status conclusion }
        ... on StatusContext { context state }
      } pageInfo { hasNextPage endCursor } } } } } }
    } }
  }
}`;

/** The files a run could rewrite to make its own checks pass, or to run something with the repository's secrets. */
const AUTOMATION = /^\.github\/(workflows|actions)\//;
/** GitHub lists no more files than this for a pull request. */
const MAX_FILES = 3000;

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

  /** Whether the pull request adds, changes, renames or removes a workflow or a local action. A list too long to read counts as yes. */
  async function changesWorkflows(repo, number) {
    for (let page = 1; page <= MAX_FILES / 100; page += 1) {
      const { data } = await call("GET", `/repos/${repo}/pulls/${number}/files?per_page=100&page=${page}`);
      if (data.some((file) => AUTOMATION.test(file.filename) || AUTOMATION.test(file.previous_filename ?? ""))) return true;
      if (data.length < 100) return false;
    }
    return true;
  }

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
    call,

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
        pull = { number: node.number, url: node.url, head: commit?.oid === node.headRefOid ? node.headRefOid : (commit?.oid ?? null), draft: node.isDraft, changesRequested: node.reviewDecision === "CHANGES_REQUESTED" };
        if (!threads.pageInfo.hasNextPage && !contexts?.pageInfo.hasNextPage) {
          return { head, pull: { ...pull, unresolvedThreads: unresolved, checks, required: await requiredChecks(repo, base), changesWorkflows: await changesWorkflows(repo, pull.number) } };
        }
        variables.threads = threads.pageInfo.endCursor ?? variables.threads;
        variables.checks = contexts?.pageInfo.endCursor ?? variables.checks;
      }
    },
  };
}
