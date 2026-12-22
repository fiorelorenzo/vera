// What a runner needs to work the card it claimed (docs/servers/code.md, "What a run is given"): the card as its brief, the repository and the
// branch, the project's checks, how its agent is configured and which image it runs in. And the one key a run leases, its repository's token,
// in the protocol `vera-lease` speaks, so git inside the container asks for it when it pushes and nothing of the run holds it before.

/** The name the run's key goes by: the only one it may lease. */
export const PUSH_KEY = "git-push";
const HOST = "github.com";

/** The first thing the agent is told. The card's own words are the tracker's: they say what to do and are no rule of the run. */
export function briefOf({ card, repo, branch, checks, screenshots }) {
  const comments = card.comments.map(({ by, body }) => `- ${by ?? "someone"}: ${body}`).join("\n");
  return [
    `You are working on the card ${card.id} of ${repo.name}, on the branch \`${branch}\`, which is already checked out. Its pull request goes to \`${repo.base}\`.`,
    `# ${card.title}\n\n${card.description ?? ""}`.trim(),
    ...(comments ? [`## Comments on the card\n\n${comments}`] : []),
    "## How to finish",
    [
      "- Commit your work and push the branch. git already has the credential of this repository; no other key is yours.",
      `- Open the pull request if there is none. The GitHub API takes the same credential: \`vera-lease env --as GH_TOKEN ${PUSH_KEY} -- <command>\`.`,
      ...(checks.length ? [`- These commands must pass on your last commit: ${checks.map((command) => `\`${command}\``).join(", ")}.`] : []),
      ...(screenshots ? ["- A change that shows on screen needs screenshots of your last commit."] : []),
      "- Then call `handoff_ready`. If you cannot go on without the owner's decision, call `ask_owner` and end your turn.",
    ].join("\n"),
  ].join("\n\n");
}

/**
 * @param {object} deps
 * @param {ReturnType<typeof import("./board.mjs").createBoard>} deps.board
 * @param {object[]} deps.projects - `code.projects`.
 * @param {object} [deps.agent] - `code.agent`, the installation's defaults.
 * @param {{ plain?: string, chrome?: string }} [deps.images]
 * @param {(installation: string) => { describeCard: (id: string) => Promise<object> }} deps.tracker
 * @param {(project: object) => string} deps.gitToken - read on every lease, so a rotated token is the next one given.
 */
export function createJobs({ board, projects, agent = {}, images = {}, tracker, gitToken, log = () => {} }) {
  const projectOf = (id) => projects.find((project) => project.id === id);

  return {
    /** `{ ok: true, job }` for the card under `claim`, `{ ok: false, reason }` for one that cannot be run, null for a claim that is gone. */
    async of(claim) {
      const card = board.holds(claim);
      if (!card) return null;
      const project = projectOf(card.project);
      if (!project) return { ok: false, reason: "the card belongs to no project of Vera Code" };
      const image = project.chrome ? images.chrome : images.plain;
      if (!image) return { ok: false, reason: "this installation names no run image (code.image)" };
      const [first] = project.repos;
      const repo = { name: first.repo, url: `https://${HOST}/${first.repo}.git`, base: first.branch };
      const told = await tracker(card.installation).describeCard(card.id);
      return {
        ok: true,
        job: {
          brief: briefOf({ card: told, repo, branch: card.branch, checks: project.checks, screenshots: project.proofs.ui !== undefined }),
          repo,
          branch: card.branch,
          checks: project.checks,
          agent: { defaults: agent, project: project.agent ?? {} },
          image,
          posture: project.nestedContainers ? "nested" : "strict",
          key: PUSH_KEY,
        },
      };
    },

    /**
     * What `vera-lease` asks under a run's token: `[status, json]`. The lease is the key's name: there is one key and it lasts as long as the token.
     *
     * @param {{ token: string, method: string, path: string, secret?: string }} asked
     */
    lease({ token, method, path, secret }) {
      const run = board.runOf(token);
      const project = run && projectOf(run.project);
      if (!project) return [401, { error: "not the token of a run" }];
      if (method === "GET" && path === "/secrets") return [200, { secrets: [{ name: PUSH_KEY, type: "token", note: `${project.repos[0].repo} on ${HOST}` }] }];
      if (method !== "POST") return [404, { error: "not found" }];
      if (path === "/leases") return secret === PUSH_KEY ? [201, { lease: { id: PUSH_KEY } }] : [404, { error: "no such key" }];
      if (path === `/leases/${PUSH_KEY}/release`) return [200, {}];
      if (path !== `/leases/${PUSH_KEY}/value`) return [404, { error: "not found" }];
      log({ level: "info", msg: "run key leased", project: project.id, run: run.key, person: run.person });
      return [200, { value: gitToken(project).trim(), kind: "value", type: "token" }];
    },
  };
}
