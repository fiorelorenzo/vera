// What the code reader answers, for one person in one project. Every call asks the access service first (`access`, `code/access-client.mjs`):
// a copy on disk grants nothing, so a link that was paused or removed, or a person who left the project, gets nothing from the next call on,
// whatever is still copied. `identity` is the head's signed identity, forwarded as it came; `project` is the chat's, never a model's choice.
import { CodeReaderError } from "./copies.mjs";
import { createReading } from "./read.mjs";

/** The access client's refusals, in this service's words; anything else is passed on. */
function refusal(error) {
  if (error?.name !== "CodeAccessError") return error;
  if (error.code === "paused") return new CodeReaderError("paused", error.message, error.reason);
  return new CodeReaderError(error.code === "not_found" ? "not_found" : "unavailable", error.message);
}
const ask = (promise) => promise.catch((error) => Promise.reject(refusal(error)));

const PROJECT = /^[0-9a-f]{24}$/;

/**
 * @param {object} deps
 * @param {ReturnType<import("./copies.mjs").createCopies>} deps.copies
 * @param {{ repositories: Function, tokenFor: Function }} deps.access
 * @param {ReturnType<import("./git.mjs").createGit>} deps.git
 * @param {string} [deps.remote] the host the repositories are fetched from
 */
export function createReader({ copies, access, git, remote = "https://github.com", log = () => {} }) {
  const reading = createReading(git, copies.limits);

  /** The project's link, readable by this person now. Copies of links the project no longer has are forgotten on the way. */
  async function linked({ project, repository, identity }) {
    if (!PROJECT.test(project ?? "")) throw new CodeReaderError("not_found", "no such project");
    const list = await ask(access.repositories({ project, identity }));
    // Not awaited: it waits for a fetch in progress, and the answer does not depend on it.
    copies.forget({ project, keep: list.map((each) => each.id) }).catch((error) => log({ level: "warn", msg: "forgetting removed links failed", error: error.message }));
    const link = list.find((each) => each.id === repository);
    if (!link) throw new CodeReaderError("not_found", "no such repository in this project");
    if (link.state !== "ok") throw new CodeReaderError("paused", "reading this repository is paused", link.reason);
    return link;
  }

  async function fetched({ project, repository, identity }) {
    const grant = await ask(access.tokenFor({ project, repository, identity }));
    const link = `${project}/${repository}`;
    const { commit } = await copies.refresh({ repositoryId: grant.repositoryId, fullName: grant.fullName, remote, branch: grant.branch, link, token: grant.token });
    return { grant, commit };
  }

  /** Runs `fn` on the link's copy at the commit asked for, fetching first only when there is no copy yet. */
  async function on({ project, repository, identity, commit }, fn) {
    const link = await linked({ project, repository, identity });
    const run = () => copies.use(link.repositoryId, `${project}/${repository}`, link.branch, async (copy) => fn(copy, await reading.resolve(copy, commit), link.folder));
    let answer = await run();
    if (answer === null) {
      await fetched({ project, repository, identity });
      answer = await run();
    }
    if (answer === null) throw new CodeReaderError("unavailable", "the copy of this repository is not there: try again");
    return answer;
  }

  return {
    /**
     * Brings the copy to the head of the linked branch: `{ commit, at, files, truncated }`, `at` being the commit's date and `files` those
     * of the linked folder.
     */
    async refresh({ project, repository, identity }) {
      const link = await linked({ project, repository, identity });
      const { grant, commit } = await fetched({ project, repository, identity });
      const summary = await copies.use(grant.repositoryId, `${project}/${repository}`, grant.branch, (copy) => reading.summary(copy, commit, grant.folder ?? link.folder));
      if (summary === null) throw new CodeReaderError("unavailable", "the copy of this repository is not there: try again");
      return summary;
    },

    tree: ({ path, ...who }) => on(who, (copy, commit, folder) => reading.tree(copy, commit, { folder, path })),
    search: ({ query, regex, ignoreCase, path, glob, ...who }) => on(who, (copy, commit, folder) => reading.search(copy, commit, { folder, query, regex, ignoreCase, path, glob })),
    read: ({ path, from, to, ...who }) => on(who, (copy, commit, folder) => reading.read(copy, commit, { folder, path, from, to })),
    log: ({ path, limit, ...who }) => on(who, (copy, commit, folder) => reading.log(copy, commit, { folder, path, limit })),
    blame: ({ path, from, to, ...who }) => on(who, (copy, commit, folder) => reading.blame(copy, commit, { folder, path, from, to })),

    /** A link was removed (or the whole project's): its hold on the copy goes, and the copy with it when nothing else holds it. */
    forget({ project, repository }) {
      if (!PROJECT.test(project ?? "")) throw new CodeReaderError("invalid", "a project id is needed");
      return copies.forget({ project, link: repository });
    },
  };
}
