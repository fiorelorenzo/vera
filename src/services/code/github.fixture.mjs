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

/**
 * GitHub as a GitHub App and the people who sign in to it see it: repositories, who reads each, the App's installations, the tokens
 * it gives and what each reaches, sign-in with PKCE, and the manifest's conversion. For the tests of reading a project's code
 * (`src/services/settings/repositories.test.mjs`). It answers only what a token may reach, as GitHub does.
 *
 * `world` is changed by a test as GitHub's own state would change: `readers` of a repository, `repos` of an installation, a `login`.
 * `down` answers every request with that status.
 */
export function fakeGitHub() {
  const world = {
    /** id to login. */
    users: { 1: "ada", 2: "bo", 3: "cy" },
    repos: {
      10: { fullName: "acme/app", private: true, archived: false, branches: ["main", "dev"], folders: ["server"], readers: [1], committed: "2026-12-20T10:00:00Z" },
      11: { fullName: "acme/api", private: true, archived: false, branches: ["main"], folders: [], readers: [1, 2], committed: "2026-12-01T08:00:00Z" },
    },
    installations: { 100: { account: { login: "acme", type: "Organization" }, repos: [10, 11], permissions: { contents: "write", metadata: "read", issues: "write", pull_requests: "write" }, suspended_at: null } },
    issues: { 10: [{ number: 7, title: "Login fails on a phone", assignees: [{ login: "ada" }] }, { number: 8, title: "A change", pull_request: {} }] },
    boards: [{ id: "PVT_kwDOABCDEF", title: "Roadmap", closed: false, items: [{ number: 3, title: "Ship it", state: "OPEN", status: "In progress" }, { number: 2, title: "Done already", state: "CLOSED", status: "Done" }] }],
    down: null,
    /** A status GitHub answers the App's own token with: a bad or rotated key. */
    appRefused: null,
    /** A status GitHub answers a revocation with, taking nothing back. */
    revokeStatus: null,
  };
  /** What was asked, for a test that looks at what a token was asked to hold. */
  const asked = [];
  const tokens = new Map();
  const codes = new Map();
  const manifests = new Map();
  let made = 0;
  const issue = (kind, more) => {
    made += 1;
    const value = `${kind}_${made}`;
    tokens.set(value, { kind, ...more });
    return value;
  };
  const repoByName = (fullName) => Object.entries(world.repos).find(([, repo]) => repo.fullName === fullName);
  const installationWith = (id) => Object.entries(world.installations).find(([, installation]) => installation.repos.includes(Number(id)));
  /** What a token sees of a repository: the installation's own, or what both the person and an installation reach. */
  const sees = (token, id) => {
    if (token.kind === "installation") return token.repositoryIds.includes(Number(id)) && Boolean(world.repos[id]);
    return Boolean(world.repos[id]) && (!world.repos[id].private || (world.repos[id].readers.includes(token.userId) && Boolean(installationWith(id))));
  };
  const shown = (id) => {
    const repo = world.repos[id];
    return { id: Number(id), full_name: repo.fullName, private: repo.private, archived: repo.archived, default_branch: repo.branches[0], pushed_at: repo.committed, html_url: `https://github.com/${repo.fullName}` };
  };

  /** A person's answer on GitHub's page for `url`: the code it redirects back with. */
  const authorize = (url, userId) => {
    const query = new URL(url).searchParams;
    made += 1;
    codes.set(`code_${made}`, { userId, challenge: query.get("code_challenge"), redirectUri: query.get("redirect_uri"), clientId: query.get("client_id") });
    return `code_${made}`;
  };
  /** A person creating the App from a manifest: the code GitHub's page redirects with. */
  const create = (manifest, app) => {
    made += 1;
    manifests.set(`manifest_${made}`, { ...app, manifest: JSON.parse(manifest) });
    return `manifest_${made}`;
  };

  function grant(userId, userTokenSeconds = 28_800) {
    const access = issue("user", { userId });
    const refresh = issue("refresh", { userId });
    return [200, { access_token: access, expires_in: userTokenSeconds, refresh_token: refresh, refresh_token_expires_in: 15_897_600, token_type: "bearer" }];
  }

  function answer(method, url, headers, body) {
    const { hostname, pathname, searchParams } = new URL(url);
    if (world.down) return [world.down, { message: world.down === 403 ? "API rate limit exceeded" : "Server Error" }];
    if (hostname === "github.com" && pathname === "/login/oauth/access_token") {
      if (body.grant_type === "refresh_token") {
        const held = tokens.get(body.refresh_token);
        if (held?.kind !== "refresh") return [200, { error: "bad_refresh_token" }];
        tokens.delete(body.refresh_token);
        return grant(held.userId);
      }
      const code = codes.get(body.code);
      codes.delete(body.code);
      if (!code || code.challenge !== createHash("sha256").update(body.code_verifier).digest("base64url") || code.redirectUri !== body.redirect_uri) return [200, { error: "bad_verification_code" }];
      return grant(code.userId, world.tokenSeconds);
    }
    let match;
    if (method === "POST" && (match = /^\/app-manifests\/(\w+)\/conversions$/.exec(pathname))) {
      const app = manifests.get(match[1]);
      manifests.delete(match[1]);
      return app ? [201, { id: app.id, slug: app.slug, pem: app.pem, client_id: app.clientId, client_secret: app.clientSecret }] : [404, { message: "Not Found" }];
    }
    const bearer = (headers.authorization ?? "").replace(/^(Bearer|Basic) /, "");
    if (bearer.split(".").length === 3) {
      // The App's own token.
      if (world.appRefused) return [world.appRefused, { message: "A JSON web token could not be decoded" }];
      if (pathname === "/app") return [200, { id: 1, slug: "vera-test" }];
      if ((match = /^\/repos\/([^/]+\/[^/]+)\/installation$/.exec(pathname))) {
        const repo = repoByName(match[1]);
        const installation = repo && installationWith(repo[0]);
        return installation ? [200, { id: Number(installation[0]), permissions: installation[1].permissions, suspended_at: installation[1].suspended_at }] : [404, { message: "Not Found" }];
      }
      if ((match = /^\/app\/installations\/(\d+)\/access_tokens$/.exec(pathname))) {
        const installation = world.installations[match[1]];
        if (!body.repository_ids.every((id) => installation?.repos.includes(id))) return [422, { message: "There is at least one repository that does not exist or is not accessible to the parent installation." }];
        const token = issue("installation", { repositoryIds: body.repository_ids, permissions: body.permissions });
        return [201, { token, expires_at: "2027-01-01T00:00:00Z" }];
      }
      return [404, { message: "Not Found" }];
    }
    if (method === "DELETE" && /^\/applications\/[^/]+\/grant$/.test(pathname)) {
      if (world.revokeStatus) return [world.revokeStatus, { message: "no" }];
      const held = tokens.get(body.access_token);
      for (const [value, token] of tokens) if (token.userId === held?.userId && token.kind !== "installation") tokens.delete(value);
      return [204, null];
    }
    const token = tokens.get(bearer);
    if (!token || token.kind === "refresh") return [401, { message: "Bad credentials" }];
    if (pathname === "/user") return [200, { id: token.userId, login: world.users[token.userId] }];
    if ((match = /^\/user\/(\d+)$/.exec(pathname))) return world.users[match[1]] ? [200, { id: Number(match[1]), login: world.users[match[1]] }] : [404, { message: "Not Found" }];
    if (pathname === "/user/installations") return [200, { installations: Object.entries(world.installations).map(([id, { account }]) => ({ id: Number(id), account })) }];
    if ((match = /^\/user\/installations\/(\d+)\/repositories$/.exec(pathname))) {
      const repositories = world.installations[match[1]].repos.filter((id) => sees(token, id)).map(shown);
      return [200, { total_count: repositories.length, repositories }];
    }
    if (pathname === "/graphql") {
      if (body.variables.login) return [200, { data: { organization: { projectsV2: { nodes: world.boards.map(({ id, title, closed }) => ({ id, title, closed, url: `https://github.com/orgs/acme/projects/1` })) } } } }];
      const board = world.boards.find((each) => each.id === body.variables.id);
      if (!board || token.userId !== 1) return [200, { data: { node: null } }];
      const nodes = board.items.map(({ number, title, state, status }) => ({ status: { name: status }, content: { number, title, state, url: `https://github.com/acme/app/issues/${number}`, assignees: { nodes: [] } } }));
      return [200, { data: { node: { title: board.title, url: "https://github.com/orgs/acme/projects/1", items: { pageInfo: { hasNextPage: false }, nodes } } } }];
    }
    if ((match = /^\/repositories\/(\d+)$/.exec(pathname))) return sees(token, match[1]) ? [200, shown(match[1])] : [404, { message: "Not Found" }];
    if ((match = /^\/repos\/([^/]+\/[^/]+)(\/.*)$/.exec(pathname))) {
      const found = repoByName(match[1]);
      if (!found || !sees(token, found[0])) return [404, { message: "Not Found" }];
      const [id, repo] = found;
      const rest = match[2];
      let part;
      if ((part = /^\/collaborators\/([^/]+)\/permission$/.exec(rest))) {
        const user = Object.entries(world.users).find(([, login]) => login === part[1]);
        if (!user) return [404, { message: "Not Found" }];
        const reads = repo.readers.includes(Number(user[0])) || !repo.private;
        return [200, { permission: reads ? "read" : "none", user: { id: Number(user[0]), login: part[1] } }];
      }
      if ((part = /^\/branches\/(.+)$/.exec(rest))) return repo.branches.includes(decodeURIComponent(part[1])) ? [200, {}] : [404, { message: "Branch not found" }];
      if ((part = /^\/contents\/(.+)$/.exec(rest))) return repo.folders.includes(decodeURIComponent(part[1])) ? [200, []] : [404, { message: "Not Found" }];
      if (rest === "/commits") return [200, [{ sha: createHash("sha1").update(`${id}:${searchParams.get("sha")}`).digest("hex"), commit: { committer: { date: repo.committed } } }]];
      if (rest === "/issues") return [200, (world.issues[id] ?? []).map((each) => ({ ...each, html_url: `https://github.com/${repo.fullName}/issues/${each.number}`, updated_at: repo.committed }))];
    }
    return [404, { message: "Not Found" }];
  }

  return {
    world,
    asked,
    tokens,
    authorize,
    create,
    /** What a token may reach: `{ kind, repositoryIds?, permissions?, userId? }`, or undefined for none this GitHub gave. */
    token: (value) => tokens.get(value),
    fetch: async (url, init = {}) => {
      const body = init.body ? JSON.parse(init.body) : null;
      asked.push({ method: init.method ?? "GET", path: new URL(url).pathname, body });
      const [status, data] = answer(init.method ?? "GET", url, init.headers ?? {}, body);
      return new Response(status === 204 ? null : JSON.stringify(data), { status });
    },
  };
}
