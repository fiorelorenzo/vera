// What the code reader answers, for one person in one project. Every call asks the access service first (`access`, `code/access-client.mjs`):
// a copy on disk grants nothing, so a link that was paused or removed, or a person who left the project, gets nothing from the next call on,
// whatever is still copied. `identity` is the head's signed identity, forwarded as it came; `project` is the chat's, never a model's choice.
import { CodeReaderError } from "./errors.mjs";
import { createGate } from "./gate.mjs";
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
 * How long a link goes on being read after the last time the access service could look at it and found it good: a GitHub that does not
 * answer for a moment stops nobody, and a key of the App that is refused does not leave a member reading for days.
 */
const UNCHECKED_GRACE_MS = 10 * 60_000;

/** Reads at once, in all and of one project, and how many wait: a search may hold a processor for its whole time limit. */
export const READS = Object.freeze({ running: 4, perKey: 2, waiting: 32, waitingPerKey: 8 });

/**
 * @param {object} deps
 * @param {ReturnType<import("./copies.mjs").createCopies>} deps.copies
 * @param {{ repositories: Function, tokenFor: Function }} deps.access
 * @param {ReturnType<import("./git.mjs").createGit>} deps.git
 * @param {string} [deps.remote] the host the repositories are fetched from
 * @param {Partial<typeof READS>} [deps.reads]
 * @param {() => number} [deps.now]
 * @param {(what: { project: string, keep?: string[], repository?: string }) => void} [deps.onForget] told of links that are gone, for what is
 *   held about them outside the copies.
 */
export function createReader({ copies, access, git, remote = "https://github.com", reads, now = Date.now, log = () => {}, onForget = () => {} }) {
  const reading = createReading(git, copies.limits);
  const turn = createGate({ ...READS, ...reads });
  /** `<project>/<link>` -> when it was last checked and good. */
  const good = new Map();

  /** The project's links as the person may see them now. Copies of links the project no longer has are forgotten on the way. */
  async function links({ project, identity }) {
    if (!PROJECT.test(project ?? "")) throw new CodeReaderError("not_found", "no such project");
    const list = await ask(access.repositories({ project, identity }));
    onForget({ project, keep: list.map((link) => link.id) });
    // Not awaited: it waits for a fetch in progress, and the answer does not depend on it.
    copies.forget({ project, keep: list }).catch((error) => log({ level: "warn", msg: "forgetting removed links failed", error: error.message }));
    return list;
  }

  /** The project's link, readable by this person now. `listed` is what `links` answered for the same call, so that one is asked once. */
  async function linked({ project, repository, identity, listed }) {
    const list = listed ?? (await links({ project, identity }));
    const link = list.find((each) => each.id === repository);
    if (!link) throw new CodeReaderError("not_found", "no such repository in this project");
    const key = `${project}/${repository}`;
    if (link.state !== "ok") {
      good.delete(key);
      throw new CodeReaderError("paused", "reading this repository is paused", link.reason);
    }
    // `checked: false`: the access service could not ask GitHub, and says the link as it last stood.
    if (link.checked !== false) good.set(key, now());
    else if (!(now() - good.get(key) < UNCHECKED_GRACE_MS)) throw new CodeReaderError("unavailable", "GitHub could not be asked whether this repository may still be read: try again later");
    return link;
  }

  const fetched = ({ project, repository, identity }, link) =>
    copies.refresh({ repositoryId: link.repositoryId, branch: link.branch, link: `${project}/${repository}`, remote, grant: () => ask(access.tokenFor({ project, repository, identity })) });

  /** Runs `fn` on the link's copy, in the project's turn. */
  const held = ({ project, repository }, link, fn) => turn(project, () => copies.use(link.repositoryId, `${project}/${repository}`, link.branch, fn));

  /** Runs `fn` on the link's copy at the commit asked for, fetching first only when there is no copy yet. */
  async function on({ project, repository, identity, commit, listed }, fn) {
    const link = await linked({ project, repository, identity, listed });
    const run = () => held({ project, repository }, link, async (copy) => fn(copy, await reading.resolve(copy, commit), link.folder));
    let answer = await run();
    if (answer === null) {
      await fetched({ project, repository, identity }, link);
      answer = await run();
    }
    if (answer === null) throw new CodeReaderError("unavailable", "the copy of this repository is not there: try again");
    return answer;
  }

  return {
    links,

    /**
     * Brings the copy to the head of the linked branch: `{ commit, at, files, truncated }`, `at` being the commit's date and `files` those
     * of the linked folder.
     */
    async refresh({ project, repository, identity, listed }) {
      const link = await linked({ project, repository, identity, listed });
      const { commit, folder } = await fetched({ project, repository, identity }, link);
      const summary = await held({ project, repository }, link, (copy) => reading.summary(copy, commit, folder ?? link.folder));
      if (summary === null) throw new CodeReaderError("unavailable", "the copy of this repository is not there: try again");
      return summary;
    },

    tree: ({ path, ...who }) => on(who, (copy, commit, folder) => reading.tree(copy, commit, { folder, path })),
    /**
     * The tree of a commit as an archive, handed to `consume` while the copy is held: it takes all of `chunks()` before it returns, and
     * what it then still waits for goes in a property of its answer, so that no reader's turn is held for it.
     */
    archive: ({ consume, ...who }) =>
      on(who, async (copy, commit, folder) => {
        const made = await reading.archive(copy, commit, { folder });
        const { files, bytes, leftOut, missing } = made;
        return { commit, folder: folder ?? "", files, bytes, leftOut, missing, ...(await consume(made, folder ?? "")) };
      }),
    search: ({ query, regex, ignoreCase, path, glob, ...who }) => on(who, (copy, commit, folder) => reading.search(copy, commit, { folder, query, regex, ignoreCase, path, glob })),
    usages: ({ name, path, glob, ...who }) => on(who, (copy, commit, folder) => reading.usages(copy, commit, { folder, name, path, glob })),
    changes: ({ path, ...who }) => on(who, (copy, commit, folder) => reading.changes(copy, commit, { folder, path })),
    /** A grant to ask GitHub about this link (a pull request), and the folder that bounds what may be said of it. */
    async grant({ project, repository, identity, listed }) {
      const link = await linked({ project, repository, identity, listed });
      return { ...(await ask(access.tokenFor({ project, repository, identity }))), folder: link.folder ?? "" };
    },
    read: ({ path, from, to, ...who }) => on(who, (copy, commit, folder) => reading.read(copy, commit, { folder, path, from, to })),
    log: ({ path, limit, ...who }) => on(who, (copy, commit, folder) => reading.log(copy, commit, { folder, path, limit })),
    blame: ({ path, from, to, ...who }) => on(who, (copy, commit, folder) => reading.blame(copy, commit, { folder, path, from, to })),

    /** A link was removed (or, with no `repository`, the whole project): its hold on the copy goes, and the copy with it when nothing else holds it. */
    async forget({ project, repository }) {
      if (!PROJECT.test(project ?? "")) throw new CodeReaderError("invalid", "a project id is needed");
      if (repository !== undefined && (typeof repository !== "string" || repository === "")) throw new CodeReaderError("invalid", "a repository is the link's id");
      onForget({ project, repository });
      return copies.forget({ project, link: repository });
    },
  };
}
