// The GitHub repositories a project links, who may link and read them, and the read token for one (docs/develop/servers/code-access.md). Linking
// opens a repository's code to the project: only who can read it on GitHub links it, and from then on every member's chats in that
// project read it, with or without a GitHub account of their own. The link pauses when who made it loses access on GitHub or leaves the
// installation, until somebody with access links it again. The person, the voice and the project of a chat come from the head's signed
// identity, never from an argument. This module is the only writer of a project record's `repositories`.
import { randomBytes } from "node:crypto";
import { ObjectId } from "mongodb";
import { createGitHubApp } from "../code/github-app.mjs";
import { createRecords } from "../projects/records.mjs";
import { reachesEveryProject } from "../../tenant/own-voice.mjs";
import { ChangeError } from "./changes.mjs";
import { ACCOUNTS, appOf } from "./github-accounts.mjs";

export const MAX_REPOSITORIES = 10;
/** How long a look at GitHub is good enough for showing a project's repositories. A token is never given on a kept look. */
const CHECK_KEPT_MS = 60_000;
const PAGE = 100;
const MAX_INSTALLATIONS = 20;
const MAX_REPOSITORY_PAGES = 5;
const WORK_PAGE = 50;
const OBJECT_ID = /^[0-9a-f]{24}$/;
const BOARD_ID = /^PVT_[A-Za-z0-9_-]{5,80}$/;
const ISSUES_ID = /^r([1-9][0-9]{0,15})$/;
/** GitHub's own rules for a ref name, loosely: what it refuses it answers 404 for. */
const BRANCH = /^(?!-)(?!.*\.\.)[^\s~^:?*[\\\x00-\x1f\x7f]{1,250}$/;

const fail = (message, code = "invalid", status = 422) => new ChangeError(message, { code, status });
const notFound = () => fail("not found", "not_found", 404);
const signInFirst = () => fail("Sign in to GitHub first.", "sign_in", 409);
const unreachable = () => fail("GitHub did not answer. Try again in a moment.", "unavailable", 502);
const paused = (reason) => Object.assign(fail("This repository is paused.", "paused", 409), { reason });
/** GitHub's "no": a definite answer, unlike a limit, an outage or a refused App key. */
const absent = (error) => error?.status === 404 || error?.status === 410 || error?.status === 451;

/** The person a user id is, or null for one who left the installation, whose access was ended, or who is a guest. */
export const personIn = (mongo) => async (userId) => {
  if (!OBJECT_ID.test(String(userId ?? ""))) return null;
  const user = await (await mongo.db()).collection("users").findOne({ _id: new ObjectId(userId) }, { projection: { email: 1, role: 1, accessEndedAt: 1 } });
  return user?.email && user.role !== "GUEST" && user.role !== "PERSON" && !user.accessEndedAt ? { userId: String(userId), email: user.email.toLowerCase() } : null;
};

/** A folder of a repository as it is kept: no leading or trailing slash, no way out of the tree; "" for the whole of it. */
export function folderOf(value) {
  const folder = String(value ?? "").trim().replace(/^\/+|\/+$/g, "");
  if (folder.length > 200 || /[\x00-\x1f\x7f\\]/.test(folder) || (folder && folder.split("/").some((part) => part === "" || part === "." || part === ".."))) throw fail("That folder is not a path inside the repository.", "bad_folder");
  return folder;
}

const encodedPath = (path) => path.split("/").map(encodeURIComponent).join("/");

/**
 * @param {object} deps
 * @param {() => Promise<object | null>} deps.tenantNow
 * @param {(tenant: object, ref: string) => string} deps.credential
 * @param {{ db: () => Promise<object> }} deps.mongo
 * @param {ReturnType<import("./github-accounts.mjs").createGitHubAccounts>} deps.accounts
 * @param {(userId: string) => Promise<{ userId: string, email: string } | null>} deps.person
 * @param {{ forget: (link: { project: string, repository: string }) => Promise<void> }} [deps.reader] - the code reader, told of a link taken away.
 * @param {{ record: (entry: object) => void }} deps.audit
 * @param {typeof fetch} [deps.fetch] - GitHub's, injected by tests.
 * @param {() => number} [deps.now]
 */
export function createRepositories({ tenantNow, credential, mongo, accounts, person, reader = { forget: async () => {} }, audit, fetch: send = fetch, now = Date.now }) {
  const records = createRecords({ mongo, teamsOn: async () => (await tenantNow())?.features.teams === true });
  const github = accounts.github;
  /** `<project>/<link>/<linked at>` to the last look that found it readable. */
  const looked = new Map();

  const projects = async () => (await mongo.db()).collection("chatprojects");

  async function githubApp() {
    const tenant = await tenantNow();
    const app = appOf(tenant);
    if (!app) throw fail("This installation has no GitHub App.", "not_configured", 404);
    return createGitHubApp({ appId: app.appId, privateKey: () => credential(tenant, app.privateKey), fetch: send });
  }

  /**
   * The project, for a member of it. A chat's call (it names a voice) reaches only the project the chat is in and, through a client
   * voice, only a project that voice reaches; a paired machine or an app outside Vera is no chat of the project.
   */
  async function open(caller, projectId) {
    if (!OBJECT_ID.test(String(projectId ?? "")) || caller.machine) throw notFound();
    if ((caller.voice && caller.project !== projectId) || (caller.project && caller.project !== projectId)) throw notFound();
    const member = await person(caller.userId);
    const project = member && (await records.list(member.userId)).find((each) => each.id === projectId);
    if (!project) throw notFound();
    if (caller.voice && project.voice && project.voice !== caller.voice && !reachesEveryProject(await tenantNow(), caller.voice)) throw notFound();
    return { member, project };
  }

  /** As `open`, for a change: the person's own doing on the project page, never a chat's, and not somebody who only reads. */
  async function openToChange(caller, projectId) {
    const opened = await open(caller, projectId);
    if (caller.voice || opened.project.access === "viewer") throw fail("Only who can edit this project changes its repositories.", "forbidden", 403);
    return opened;
  }

  /** Whether the GitHub account `githubId` still reads `fullName`; `login` is the name it had, which GitHub lets people change. */
  async function reads(token, fullName, githubId, login) {
    const ask = async (name) => {
      try {
        const answer = await github.get(token, `/repos/${fullName}/collaborators/${encodeURIComponent(name)}/permission`);
        // Another account may have taken a name this one gave up: it answers for nobody.
        return answer.user?.id === githubId ? { login: name, reads: answer.permission !== "none" } : null;
      } catch (error) {
        if (absent(error)) return null;
        throw error;
      }
    };
    const answer = await ask(login);
    if (answer) return answer;
    let current;
    try {
      current = await github.get(token, `/user/${githubId}`);
    } catch (error) {
      if (absent(error)) return { login, reads: false };
      throw error;
    }
    return (current.login !== login && (await ask(current.login))) || { login, reads: false };
  }

  /** What GitHub and the installation say of a link now: `{ state: "paused", reason }`, or `ok` with a token that reads it. */
  async function judge(link) {
    if (!(await person(link.linkedBy))) return { state: "paused", reason: "lost-access" };
    const app = await githubApp();
    const installation = await app.installationOf(link.fullName);
    if (!installation) return { state: "paused", reason: "not-installed" };
    let access;
    try {
      access = await app.readAccess(installation, [link.repositoryId]);
    } catch (error) {
      if (absent(error) || error.status === 422) return { state: "paused", reason: "not-installed" };
      throw error;
    }
    let repo;
    try {
      repo = await github.get(access.token, `/repositories/${link.repositoryId}`);
    } catch (error) {
      if (absent(error)) return { state: "paused", reason: "gone" };
      throw error;
    }
    if (repo.archived) return { state: "paused", reason: "archived" };
    const linker = await reads(access.token, repo.full_name, link.linkedByGithubId, link.linkedByLogin);
    if (!linker.reads) return { state: "paused", reason: "lost-access" };
    return { state: "ok", fullName: repo.full_name, private: repo.private, linkedByLogin: linker.login, ...access };
  }

  /**
   * The link as it stands, and written so when that changed. A paused link stays paused until somebody links it again. Throws
   * `unavailable` when GitHub gives no definite answer, which pauses nothing.
   */
  async function check(project, link, { fresh = false } = {}) {
    if (link.state === "paused") return { state: "paused", reason: link.reason };
    const key = `${project.id}/${link.id}/${new Date(link.linkedAt).getTime()}`;
    const kept = looked.get(key);
    if (!fresh && kept && now() - kept.at < CHECK_KEPT_MS) return { ...kept.result, checkedAt: new Date(kept.at) };
    let result;
    try {
      result = await judge(link);
    } catch (error) {
      if (error instanceof ChangeError) throw error;
      throw unreachable();
    }
    // Only the link that was judged: one made again meanwhile is another one, and is left as it is.
    const same = { _id: new ObjectId(project.id), repositories: { $elemMatch: { id: link.id, linkedAt: link.linkedAt } } };
    if (result.state === "paused") {
      looked.delete(key);
      await (await projects()).updateOne(same, { $set: { "repositories.$.state": "paused", "repositories.$.reason": result.reason } });
      audit.record({ actor: {}, action: "code.link_paused", target: link.fullName, outcome: "ok", detail: { reason: result.reason } });
      return result;
    }
    const checkedAt = new Date(now());
    await (await projects()).updateOne(same, { $set: { "repositories.$.fullName": result.fullName, "repositories.$.private": result.private, "repositories.$.linkedByLogin": result.linkedByLogin, "repositories.$.checkedAt": checkedAt } });
    looked.set(key, { at: checkedAt.getTime(), result });
    return { ...result, checkedAt };
  }

  async function lastCommit(token, fullName, branch, folder) {
    const query = new URLSearchParams({ sha: branch, per_page: "1", ...(folder ? { path: folder } : {}) });
    const [commit] = await github.get(token, `/repos/${fullName}/commits?${query}`);
    return commit ? { sha: commit.sha, at: commit.commit.committer.date } : null;
  }

  async function shown(project, link) {
    const base = { id: link.id, repositoryId: link.repositoryId, fullName: link.fullName, private: link.private, branch: link.branch, folder: link.folder ?? null, linkedByLogin: link.linkedByLogin ?? null, linkedAt: link.linkedAt };
    let checked;
    try {
      checked = await check(project, link);
    } catch (error) {
      if (error.code !== "unavailable") throw error;
      // Shown as it was, and said so: nothing is read through a link that could not be looked at.
      return { ...base, state: link.state, checked: false, checkedAt: link.checkedAt ?? null };
    }
    if (checked.state === "paused") return { ...base, state: "paused", reason: checked.reason };
    const latest = await lastCommit(checked.token, checked.fullName, link.branch, link.folder).catch(() => null);
    return { ...base, fullName: checked.fullName, private: checked.private, state: "ok", checkedAt: checked.checkedAt, lastCommit: latest };
  }

  /** The signed-in person's GitHub account, or `sign_in`. */
  async function accountOf(userId) {
    const account = await accounts.tokenFor(userId);
    if (!account) throw signInFirst();
    return account;
  }

  /** `run` with the person's token: a token GitHub refuses is forgotten and asked for again. */
  async function asPerson(caller, run) {
    const member = await person(caller.userId);
    if (!member) throw notFound();
    const account = await accountOf(member.userId);
    try {
      return await run(account);
    } catch (error) {
      if (error instanceof ChangeError) throw error;
      if (error.status === 401) {
        await accounts.refused(member.userId);
        throw signInFirst();
      }
      if (absent(error) || (error.status === 403 && !error.rateLimited)) throw notFound();
      throw unreachable();
    }
  }

  /** `run` as the App: a refusal or an outage there is said as GitHub not answering. */
  const asApp = (run) =>
    run().catch((error) => {
      throw error instanceof ChangeError ? error : unreachable();
    });

  const installationsOf = async (token) => (await github.get(token, `/user/installations?per_page=${MAX_INSTALLATIONS}`)).installations;

  const issueItem = (issue) => ({ key: `#${issue.number}`, title: issue.title, status: "", assignee: issue.assignees?.[0]?.login, url: issue.html_url, updatedAt: issue.updated_at });

  const BOARD = `query($id: ID!) { node(id: $id) { ... on ProjectV2 { title url items(first: ${PAGE}) { pageInfo { hasNextPage } nodes {
    status: fieldValueByName(name: "Status") { ... on ProjectV2ItemFieldSingleSelectValue { name } }
    content {
      ... on Issue { number title url state updatedAt assignees(first: 1) { nodes { login } } }
      ... on PullRequest { number title url state updatedAt assignees(first: 1) { nodes { login } } }
      ... on DraftIssue { title updatedAt }
    }
  } } } } }`;

  async function boardOf(token, id) {
    const { node } = await github.graphql(token, BOARD, { id });
    if (!node?.title) throw notFound();
    return node;
  }

  /**
   * For a person whose access was ended: their sign-in goes, and every link they made pauses. `erase` also takes their GitHub name off
   * those links and names them by `opaque`, which is what erasing them asks, and answers what became of the sign-in (`accounts.forget`).
   */
  async function forgetPerson(userId, { erase = false, opaque } = {}) {
    const links = await (await projects()).updateMany(
      { "repositories.linkedBy": userId },
      {
        ...(erase ? { $unset: { "repositories.$[mine].linkedByLogin": "", "repositories.$[mine].linkedByGithubId": "" } } : {}),
        $set: { "repositories.$[mine].state": "paused", "repositories.$[mine].reason": "lost-access", ...(erase ? { "repositories.$[mine].linkedBy": opaque } : {}) },
      },
      { arrayFilters: [{ "mine.linkedBy": userId }] },
    );
    if (!erase) return accounts.drop(userId);
    const account = await accounts.forget(userId);
    return { ...account, links: links.matchedCount };
  }

  /** How much of them is still here: their sign-in, and projects with a link in their name. */
  async function countPerson(userId) {
    const db = await mongo.db();
    return (await db.collection(ACCOUNTS).countDocuments({ _id: userId, unrevoked: { $ne: true } })) + (await (await projects()).countDocuments({ "repositories.linkedBy": userId }));
  }

  /** What a person's export says of their GitHub sign-in (`export.mjs`): their login and the repositories they linked, never a token. */
  async function exportPerson(userId) {
    const db = await mongo.db();
    const account = await db.collection(ACCOUNTS).findOne({ _id: userId }, { projection: { login: 1 } });
    const linked = await (await projects()).find({ "repositories.linkedBy": userId }, { projection: { repositories: 1 } }).toArray();
    return { login: account?.login ?? null, linked: linked.flatMap((project) => project.repositories.filter((link) => link.linkedBy === userId).map((link) => ({ repository: link.fullName, branch: link.branch }))) };
  }

  return {
    exportPerson,
    settle: accounts.settle,

    async list(caller, projectId) {
      const { project } = await open(caller, projectId);
      return { repositories: await Promise.all(project.repositories.map((link) => shown(project, link))), canLink: !caller.voice && project.access !== "viewer" };
    },

    /** A token that reads one linked repository, for the code reader, after a look at GitHub made now. */
    async token(caller, linkId, projectId) {
      const { project } = await open(caller, projectId);
      const link = project.repositories.find((each) => each.id === linkId);
      if (!link) throw notFound();
      const checked = await check(project, link, { fresh: true });
      if (checked.state !== "ok") throw paused(checked.reason);
      return { token: checked.token, expiresAt: checked.expiresAt, fullName: checked.fullName, repositoryId: link.repositoryId, branch: link.branch, folder: link.folder ?? null };
    },

    /** Links a repository, or links it again (another branch or folder, or after a pause), in the name of who asks. */
    async link(caller, projectId, { repositoryId, branch: wanted, folder: within } = {}) {
      const { member, project } = await openToChange(caller, projectId);
      if (!Number.isSafeInteger(repositoryId) || repositoryId <= 0) throw fail("Pick a repository.", "invalid", 400);
      const folder = folderOf(within);
      const existing = project.repositories.find((each) => each.repositoryId === repositoryId);
      if (!existing && project.repositories.length >= MAX_REPOSITORIES) throw fail(`A project links at most ${MAX_REPOSITORIES} repositories.`, "too_many");
      const app = await githubApp();
      // Read with the person's own token: who GitHub does not show it to is told it is not there.
      const { account, repo } = await asPerson(caller, async (own) => ({ account: own, repo: await github.get(own.token, `/repositories/${repositoryId}`) }));
      // Everything after is read as the App: what GitHub refuses there is the installation's to mend, and ends nobody's sign-in.
      const entry = await asApp(async () => {
        const notInstalled = () => fail(`The GitHub App is not installed on ${repo.full_name}. Add it on GitHub, then link again.`, "not_installed");
        const installation = await app.installationOf(repo.full_name);
        if (!installation) throw notInstalled();
        const access = await app.readAccess(installation, [repo.id]).catch((error) => {
          throw absent(error) || error.status === 422 ? notInstalled() : error;
        });
        const linker = await reads(access.token, repo.full_name, account.githubId, account.login);
        if (!linker.reads) throw fail(`Your GitHub account cannot read ${repo.full_name}.`, "forbidden", 403);
        if (repo.archived) throw fail(`${repo.full_name} is archived.`, "archived");
        const branch = String(wanted ?? "").trim() || repo.default_branch;
        const missing = () => fail(`${repo.full_name} has no branch ${branch}.`, "bad_branch");
        if (!BRANCH.test(branch)) throw missing();
        await github.get(access.token, `/repos/${repo.full_name}/branches/${encodeURIComponent(branch)}`).catch((error) => {
          throw absent(error) ? missing() : error;
        });
        if (folder) {
          const listed = await github.get(access.token, `/repos/${repo.full_name}/contents/${encodedPath(folder)}?ref=${encodeURIComponent(branch)}`).catch((error) => {
            if (absent(error)) return null;
            throw error;
          });
          if (!Array.isArray(listed)) throw fail(`${repo.full_name} has no folder ${folder} on ${branch}.`, "bad_folder");
        }
        return {
          id: existing?.id ?? randomBytes(9).toString("base64url"),
          host: "github",
          repositoryId: repo.id,
          fullName: repo.full_name,
          private: repo.private,
          branch,
          ...(folder ? { folder } : {}),
          linkedBy: member.userId,
          linkedByGithubId: account.githubId,
          linkedByLogin: linker.login,
          linkedAt: new Date(now()),
          checkedAt: new Date(now()),
          state: "ok",
        };
      });
      const collection = await projects();
      const _id = new ObjectId(project.id);
      const replace = (id) => collection.updateOne({ _id, "repositories.id": id }, { $set: { "repositories.$": { ...entry, id } } });
      if (existing) await replace(existing.id);
      else {
        const { matchedCount } = await collection.updateOne({ _id, "repositories.repositoryId": { $ne: entry.repositoryId }, [`repositories.${MAX_REPOSITORIES - 1}`]: { $exists: false } }, { $push: { repositories: entry } });
        if (matchedCount === 0) {
          // Linked by somebody else between the look and the write, or the last place was taken.
          const current = (await collection.findOne({ _id }, { projection: { repositories: 1 } }))?.repositories?.find((each) => each.repositoryId === entry.repositoryId);
          if (!current) throw fail(`A project links at most ${MAX_REPOSITORIES} repositories.`, "too_many");
          await replace(current.id);
        }
      }
      audit.record({ actor: caller, action: "code.link", target: entry.fullName, outcome: "ok", detail: { project: project.id, branch: entry.branch } });
      return { id: entry.id, fullName: entry.fullName };
    },

    async unlink(caller, projectId, linkId) {
      const { project } = await openToChange(caller, projectId);
      const link = project.repositories.find((each) => each.id === linkId);
      if (!link) return { unlinked: true };
      await (await projects()).updateOne({ _id: new ObjectId(project.id) }, { $pull: { repositories: { id: linkId } } });
      audit.record({ actor: caller, action: "code.unlink", target: link.fullName, outcome: "ok", detail: { project: project.id } });
      // Its copy is removed now when the reader answers; it drops what no link names on its own otherwise.
      await reader.forget({ project: project.id, repository: linkId }).catch(() => {});
      return { unlinked: true };
    },

    /** What the person may link: every repository both they and the App's installations reach. */
    choices: (caller) =>
      asPerson(caller, async ({ token }) => {
        const found = [];
        let more = false;
        for (const installation of await installationsOf(token)) {
          for (let page = 1; ; page += 1) {
            const { repositories, total_count: total } = await github.get(token, `/user/installations/${installation.id}/repositories?per_page=${PAGE}&page=${page}`);
            found.push(...repositories.filter((repo) => !repo.archived));
            if (page * PAGE >= total) break;
            if (page === MAX_REPOSITORY_PAGES) {
              more = true;
              break;
            }
          }
        }
        found.sort((a, b) => String(b.pushed_at ?? "").localeCompare(String(a.pushed_at ?? "")));
        return { repositories: found.map((repo) => ({ repositoryId: repo.id, fullName: repo.full_name, private: repo.private, defaultBranch: repo.default_branch })), more };
      }),

    /** The Projects boards of the organisations the App is installed in, as the person sees them. */
    boards: (caller) =>
      asPerson(caller, async ({ token }) => {
        const organisations = (await installationsOf(token)).filter((each) => each.account?.type === "Organization");
        const boards = await Promise.all(
          organisations.map(async ({ account }) => {
            // An organisation whose boards the App may not read offers none, and hides none of the others'.
            const data = await github.graphql(token, "query($login: String!) { organization(login: $login) { projectsV2(first: 30) { nodes { id title url closed } } } }", { login: account.login }).catch((error) => {
              if (error.status === 401) throw error;
              return null;
            });
            return (data?.organization?.projectsV2.nodes ?? []).filter((board) => board && !board.closed).map((board) => ({ id: board.id, name: `${account.login}: ${board.title}`, url: board.url }));
          }),
        );
        return { boards: boards.flat() };
      }),

    /** `{ id, name, url }` of a tracker link's id (`r<repository id>` for its issues, `PVT_…` for a board), if the person reads it. */
    tracker: (caller, id) =>
      asPerson(caller, async ({ token }) => {
        const issues = ISSUES_ID.exec(id ?? "");
        if (issues) {
          const repo = await github.get(token, `/repositories/${issues[1]}`);
          return { id, name: repo.full_name, url: `${repo.html_url}/issues` };
        }
        if (!BOARD_ID.test(id ?? "")) throw notFound();
        const board = await boardOf(token, id);
        return { id, name: board.title, url: board.url };
      }),

    /** The open work of a tracker link, read as the person now and kept nowhere. */
    async work(caller, id) {
      try {
        return await asPerson(caller, async ({ token }) => {
          const issues = ISSUES_ID.exec(id ?? "");
          if (issues) {
            const repo = await github.get(token, `/repositories/${issues[1]}`);
            const page = await github.get(token, `/repos/${repo.full_name}/issues?state=open&sort=updated&per_page=${WORK_PAGE}`);
            return { state: "ok", items: page.filter((issue) => !issue.pull_request).map(issueItem), more: page.length === WORK_PAGE };
          }
          if (!BOARD_ID.test(id ?? "")) throw notFound();
          const { items } = await boardOf(token, id);
          const open = items.nodes.filter((item) => item.content && item.content.state !== "CLOSED" && item.content.state !== "MERGED");
          return {
            state: "ok",
            items: open.slice(0, WORK_PAGE).map(({ content, status }) => ({ key: content.number ? `#${content.number}` : "", title: content.title, status: status?.name ?? "", assignee: content.assignees?.nodes[0]?.login, url: content.url, updatedAt: content.updatedAt })),
            more: open.length > WORK_PAGE || items.pageInfo.hasNextPage,
          };
        });
      } catch (error) {
        if (error.code === "sign_in") return { state: "needs_sign_in" };
        if (error.code === "not_found") return { state: "no_access" };
        throw error;
      }
    },

    forgetPerson,
    countPerson,

    /** A project that is no more: the reader drops what it kept for it. Nothing for a project that still exists. */
    async gone(projectId) {
      if (!OBJECT_ID.test(String(projectId ?? "")) || (await (await projects()).findOne({ _id: new ObjectId(projectId) }, { projection: { _id: 1 } }))) return { forgotten: false };
      await reader.forget({ project: projectId }).catch(() => {});
      return { forgotten: true };
    },

    /** For an address whose access was just ended (the head marks the account first). */
    async endPerson(email) {
      const user = await (await mongo.db()).collection("users").findOne({ email: String(email ?? "").trim().toLowerCase() }, { projection: { accessEndedAt: 1 } });
      if (user?.accessEndedAt) await forgetPerson(String(user._id));
    },
  };
}
