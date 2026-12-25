// One repository of GitHub, in memory or kept in a file, behind the requests `github.mjs` makes: commits with their files, branches, pull
// requests, the merges GitHub makes itself (refused where two sides changed one file), and the checks each commit is given. For the tests of
// what the service does with a branch whose base moved.
import { createHash } from "node:crypto";
import { existsSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { createGitHub } from "./github.mjs";

const hash = (value) => createHash("sha1").update(value).digest("hex");
const treeOf = (files) => hash(JSON.stringify(Object.entries(files).sort()));

/**
 * @param {object} [args]
 * @param {string} [args.file] - where the repository is kept, so that it outlives the process.
 * @param {(files: Record<string, string>) => { name: string, conclusion: string | null }[]} [args.ci] - the checks of a commit with these files;
 *   a `conclusion` of null is one still running, and "queued" one nobody has started.
 * @param {() => void} [args.boundary] - called before each writing request and after it is done and kept, for a test that kills the process there.
 */
export function fakeRepository({ file, ci = () => [{ name: "test", conclusion: "success" }], files = { "a.txt": "a", "b.txt": "b" }, boundary = () => {} } = {}) {
  const repo = file && existsSync(file) ? JSON.parse(readFileSync(file, "utf8")) : { commits: {}, refs: {}, pulls: {}, made: 0, merged: [], asked: [] };
  const save = () => {
    if (!file) return;
    writeFileSync(`${file}.tmp`, JSON.stringify(repo));
    renameSync(`${file}.tmp`, file);
  };

  const commit = (parents, contents) => {
    repo.made += 1;
    const sha = hash(`${repo.made}:${parents.join()}:${treeOf(contents)}`);
    repo.commits[sha] = { parents, files: contents };
    return sha;
  };
  const resolve = (ref) => repo.refs[ref] ?? (repo.commits[ref] ? ref : null);
  const ancestors = (sha) => {
    const seen = [sha];
    for (const each of seen) for (const parent of repo.commits[each].parents) if (!seen.includes(parent)) seen.push(parent);
    return seen;
  };
  /** The nearest commit both have. */
  const parted = (a, b) => {
    const of = new Set(ancestors(a));
    return ancestors(b).find((sha) => of.has(sha));
  };
  const changed = (from, to) => [...new Set([...Object.keys(repo.commits[from].files), ...Object.keys(repo.commits[to].files)])].filter((path) => repo.commits[from].files[path] !== repo.commits[to].files[path]);
  /** The files of `head` merged into `into`, or null where both changed one file differently. */
  const merge = (into, head) => {
    const fork = parted(into, head);
    const ours = new Set(changed(fork, into));
    const contents = { ...repo.commits[into].files };
    for (const path of changed(fork, head)) {
      if (ours.has(path) && repo.commits[into].files[path] !== repo.commits[head].files[path]) return null;
      contents[path] = repo.commits[head].files[path];
    }
    return contents;
  };
  const compare = (base, head) => {
    const [b, h] = [resolve(base), resolve(head)];
    const [of, own] = [new Set(ancestors(b)), new Set(ancestors(h))];
    const behind = [...of].filter((sha) => !own.has(sha)).length;
    const ahead = [...own].filter((sha) => !of.has(sha)).length;
    return { status: behind && ahead ? "diverged" : behind ? "behind" : ahead ? "ahead" : "identical", behind_by: behind, ahead_by: ahead, base_commit: { sha: b }, merge_base_commit: { sha: parted(b, h) }, files: changed(parted(b, h), h).map((filename) => ({ filename })) };
  };
  const checksOf = (sha) => ci(repo.commits[sha].files).map(({ name, conclusion }) => ({ name, status: conclusion === null ? "IN_PROGRESS" : conclusion === "queued" ? "QUEUED" : "COMPLETED", conclusion: conclusion === null || conclusion === "queued" ? null : conclusion.toUpperCase(), databaseId: null, summary: "" }));

  if (!repo.refs["heads/main"]) repo.refs["heads/main"] = commit([], files);

  /** A commit on `branch` (made from main where it is not there) that writes these files. */
  const push = (branch, contents) => {
    const at = repo.refs[`heads/${branch}`] ?? repo.refs["heads/main"];
    const sha = commit([at], { ...repo.commits[at].files, ...contents });
    repo.refs[`heads/${branch}`] = sha;
    save();
    return sha;
  };
  const open = (branch) => {
    const number = Object.keys(repo.pulls).length + 1;
    repo.pulls[number] = { branch, base: "main", state: "open", merged: false, mergeSha: null };
    save();
    return number;
  };
  /** What the pull request shows as its head: a test may leave it on an earlier commit, as GitHub does for a moment after a push. */
  const headOf = (pull) => (pull.merged ? pull.head : (pull.shows ?? repo.refs[`heads/${pull.branch}`]));
  const pullOf = (branch) => Object.entries(repo.pulls).find(([, pull]) => pull.branch === branch && pull.state === "open");

  function answer(method, path, query, body) {
    const ok = (data, status = 200) => [status, data];
    const route = path.replace(/^\/repos\/acme\/app/, "");
    let match;
    if (path === "/graphql") {
      const { variables } = body;
      if (variables.number !== undefined) {
        const pull = repo.pulls[variables.number];
        const nodes = checksOf(headOf(pull));
        const latestReviews = { nodes: pull.reviews ?? [] };
        // A thread is its id, the owner's, or `{ id, by }` with who wrote it.
        const owner = { authorAssociation: "OWNER", author: { login: "ada", __typename: "User" } };
        const said = (id, by) => ({ id: `${id}-1`, body: "why this?", path: "a.txt", line: 1, ...by });
        const reviewThreads = { nodes: (pull.threads ?? []).map((each) => (typeof each === "string" ? { id: each, by: owner } : each)).map(({ id, by }) => ({ id, isResolved: false, comments: { nodes: [said(id, by)] } })) };
        return ok({ data: { repository: { pullRequest: { state: pull.merged ? "MERGED" : pull.state.toUpperCase(), headRefOid: headOf(pull), latestReviews, reviewThreads, commits: { nodes: [{ commit: { statusCheckRollup: { contexts: { nodes } } } }] } } } } });
      }
      const found = pullOf(variables.branch);
      const head = found && headOf(found[1]);
      const page = { pageInfo: { hasNextPage: false, endCursor: null } };
      const nodes = found
        ? [{ number: Number(found[0]), url: `https://github.com/acme/app/pull/${found[0]}`, isDraft: false, isCrossRepository: false, reviewDecision: found[1].reviews?.some((review) => review.state === "CHANGES_REQUESTED") ? "CHANGES_REQUESTED" : null, headRefOid: head, additions: 1, deletions: 0, changedFiles: 1, reviewThreads: { nodes: (found[1].threads ?? []).map(() => ({ isResolved: false })), ...page }, commits: { nodes: [{ commit: { oid: head, statusCheckRollup: { contexts: { nodes: checksOf(head), ...page } } } }] } }]
        : [];
      return ok({ data: { repository: { ref: repo.refs[`heads/${variables.branch}`] ? { target: { oid: repo.refs[`heads/${variables.branch}`] } } : null, pullRequests: { nodes } } } });
    }
    if ((match = /^\/compare\/(.+)\.\.\.(.+)$/.exec(route))) {
      const [base, head] = [match[1], match[2]].map((ref) => (repo.commits[ref] ? ref : `heads/${decodeURIComponent(ref)}`));
      return ok(compare(base, head));
    }
    if ((match = /^\/git\/commits\/(\w+)$/.exec(route))) {
      const found = repo.commits[match[1]];
      return ok({ sha: match[1], parents: found.parents.map((sha) => ({ sha })), tree: { sha: treeOf(found.files) } });
    }
    if (route === "/git/refs" && method === "POST") {
      repo.refs[body.ref.replace(/^refs\//, "")] = body.sha;
      return ok({}, 201);
    }
    if ((match = /^\/git\/refs\/(heads\/.+)$/.exec(route)) && method === "DELETE") {
      if (!repo.refs[match[1]]) return ok({ message: "Reference does not exist" }, 422);
      delete repo.refs[match[1]];
      return ok(null, 204);
    }
    if (route === "/merges") {
      if (repo.refuses) return ok({ message: repo.refuses.message }, repo.refuses.status);
      const [into, head] = [repo.refs[`heads/${body.base}`], resolve(body.head)];
      if (ancestors(into).includes(head)) return ok(null, 204);
      const contents = merge(into, head);
      if (!contents) return ok({ message: "Merge conflict" }, 409);
      const sha = commit([into, head], contents);
      repo.refs[`heads/${body.base}`] = sha;
      return ok({ sha, parents: [{ sha: into }, { sha: head }], commit: { tree: { sha: treeOf(contents) } } }, 201);
    }
    if ((match = /^\/pulls\/(\d+)$/.exec(route))) {
      const pull = repo.pulls[match[1]];
      return ok({ merged: pull.merged, state: pull.state, merge_commit_sha: pull.mergeSha, head: { sha: headOf(pull), ref: pull.branch }, base: { ref: pull.base } });
    }
    if ((match = /^\/pulls\/(\d+)\/files$/.exec(route))) {
      const pull = repo.pulls[match[1]];
      const all = changed(parted(repo.refs[`heads/${pull.base}`], headOf(pull)), headOf(pull)).map((filename) => ({ filename }));
      return ok(all.slice((query.get("page") - 1) * 100 || 0, query.get("page") * 100 || 100));
    }
    if ((match = /^\/pulls\/(\d+)\/merge$/.exec(route))) {
      const pull = repo.pulls[match[1]];
      // Somebody else's merge landing between the service's look and its own.
      if (repo.lands) {
        push("main", repo.lands);
        delete repo.lands;
        return ok({ message: "Pull Request is not mergeable" }, 405);
      }
      if (body.sha !== headOf(pull)) return ok({ message: "Head branch was modified. Review and try the merge again." }, 409);
      const base = repo.refs[`heads/${pull.base}`];
      const contents = merge(base, body.sha);
      if (!contents) return ok({ message: "Pull Request is not mergeable" }, 405);
      pull.head = body.sha;
      pull.mergeSha = commit([base, body.sha], contents);
      repo.refs[`heads/${pull.base}`] = pull.mergeSha;
      Object.assign(pull, { merged: true, state: "closed" });
      repo.merged.push({ number: Number(match[1]), sha: body.sha });
      return ok({ sha: pull.mergeSha });
    }
    if (route === "/actions/runs") return ok({ workflow_runs: [] });
    if (/^\/branches\//.test(route)) return ok({ protection: { required_status_checks: { contexts: repo.required ?? [] } } });
    if (/^\/rules\/branches\//.test(route)) return ok([]);
    return ok({ message: "Not Found" }, 404);
  }

  const github = createGitHub({
    token: () => "t",
    fetch: async (url, init) => {
      const { pathname, searchParams } = new URL(url);
      const writes = init.method !== "GET" && pathname !== "/graphql";
      if (writes) boundary();
      const [status, data] = answer(init.method, pathname, searchParams, init.body ? JSON.parse(init.body) : null);
      if (writes) {
        repo.asked.push(`${init.method} ${pathname.replace(/^\/repos\/acme\/app/, "")}`);
        save();
        boundary();
      }
      return new Response(status === 204 ? null : JSON.stringify(data), { status });
    },
  });

  return {
    repo,
    github,
    push,
    open,
    commit: (parents, contents) => commit(parents, contents),
    sha: (branch) => repo.refs[`heads/${branch}`],
    files: (ref) => repo.commits[resolve(ref) ?? repo.refs[`heads/${ref}`]].files,
    holds: (sha, other) => ancestors(sha).includes(other),
    save,
  };
}
