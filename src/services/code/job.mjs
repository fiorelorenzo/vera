// What a runner needs to work the card it claimed (docs/develop/servers/code.md, "What a run is given"): the card as its brief, the repository and the
// branch, the project's checks, how its agent is configured and which image it runs in. And the keys a run leases, in the protocol `vera-lease`
// speaks, so git inside the container asks when it needs one and nothing of the run holds it before: tokens of the runs' GitHub App
// (`github-app.mjs`), of the one repository, never the credential the service delivers with.

import { languageName } from "./language.mjs";

/** The names a run's keys go by, and the only ones it may lease: one that pushes its branch, one that only reads, for the runner's clone. */
export const PUSH_KEY = "git-push";
export const READ_KEY = "git-read";
const HOST = "github.com";

/** The first thing the agent is told. The card's own words are the tracker's: they say what to do and are no rule of the run. */
export function briefOf({ card, repo, branch, checks, replaced, takeover = false, language, write }) {
  const comments = card.comments.map(({ by, body }) => `- ${by ?? "someone"}: ${body}`).join("\n");
  return [
    `You are working on the card ${card.id} of ${repo.name}, on the branch \`${branch}\`, which is already checked out. Its pull request goes to \`${repo.base}\`.`,
    ...(replaced ? [`The card is started over: an earlier attempt (${replaced}) went the wrong way and is closed. Work from \`${repo.base}\`; take nothing from its branch.`] : []),
    ...(takeover ? [`An earlier run worked on this card and was cut off: the branch may already carry its commits and have its pull request. Look at both first and go on from what is there; do not start over.`] : []),
    `# ${card.title}\n\n${card.description ?? ""}`.trim(),
    ...(comments ? [`## Comments on the card\n\n${comments}`] : []),
    "## How to finish",
    [
      "- Commit your work and push the branch. git already has the credential of this repository; no other key is yours.",
      `- Open the pull request if there is none. The GitHub API takes the same credential: \`vera-lease env --as GH_TOKEN ${PUSH_KEY} -- <command>\`.`,
      ...(checks.length ? [`- These commands must pass on your last commit: ${checks.map((command) => `\`${command}\``).join(", ")}.`] : []),
      "- Then call `handoff_ready`. If you cannot go on without the owner's decision, call `ask_owner` and end your turn.",
      ...(write ? [`- Write what stays on the card and the repository in ${write}: commit messages, the pull request, comments, the \`summary\`, \`validation\`, \`risks\` and \`followups\` of \`handoff_ready\`, and findings.`] : []),
      ...(write && language && write !== language ? [`- \`ask_owner\`: write \`question\` and \`options\` in ${language}, and in \`cardQuestion\`, \`cardOptions\` and \`cardContext\` the same in ${write}, which the card's own session shows.`] : []),
      ...(language ? [`- The person is asked about your change with your \`askTitle\` and \`askSummary\` of \`handoff_ready\`: write both in ${language}, in plain words.`] : []),
    ].join("\n"),
  ].join("\n\n");
}

/** The refs a run must not be able to write: the base, the branches whose push delivers, and a name of each tag that delivers. */
export function guardedRefs(project) {
  const triggers = [project.delivery?.preview, project.delivery?.production].map((step) => step?.trigger ?? "");
  const after = (prefix) => triggers.flatMap((trigger) => (trigger.startsWith(prefix) ? [trigger.slice(prefix.length)] : []));
  return {
    branches: [project.repos[0].branch, ...after("branch:")],
    // Filled as `delivery.mjs` fills it, with a commit and a day of no release: a ruleset has to cover the pattern, not one name.
    tags: after("tag:").map((pattern) => pattern.replace("{sha}", "0000000").replace("{date}", "2000-01-01")),
  };
}

/**
 * @param {object} deps
 * @param {ReturnType<typeof import("./board.mjs").createBoard>} deps.board
 * @param {object[]} deps.projects - `code.projects`.
 * @param {object} [deps.agent] - `code.agent`, the installation's defaults.
 * @param {{ plain?: string, chrome?: string }} [deps.images]
 * @param {(installation: string) => { describeCard: (id: string) => Promise<object> }} deps.tracker
 * @param {ReturnType<typeof import("./github-app.mjs").createGitHubApp> | null} [deps.app] - the runs' GitHub App (`code.githubApp`).
 * @param {string} [deps.language] - the name of the installation's language, in which the person is asked.
 */
export function createJobs({ board, projects, agent = {}, images = {}, tracker, app = null, language, languages, log = () => {} }) {
  const projectOf = (id) => projects.find((project) => project.id === id);

  /** Why a run of this project must not start, or null: with a branch open to the App, a run could deliver past every gate. */
  async function unguarded(project) {
    const { repo } = project.repos[0];
    try {
      const { branches, tags } = guardedRefs(project);
      for (const branch of branches) {
        if (!(await app.protects(repo, branch))) return `the branch \`${branch}\` of ${repo} takes pushes or merges from the runs' GitHub App: restrict its updates with a ruleset (docs/develop/servers/code.md, "What a run is given")`;
      }
      for (const tag of tags) {
        if (!(await app.protectsTag(repo, tag))) return `the runs' GitHub App can make a tag like \`${tag}\` in ${repo}, which delivers: restrict the creation and update of those tags with a ruleset (docs/develop/servers/code.md, "What a run is given")`;
      }
    } catch (error) {
      // GitHub may answer in a moment.
      return { retry: true, reason: `the runs' GitHub App could not be checked on ${repo}: ${error.message}` };
    }
    return null;
  }

  return {
    /** `{ ok: true, job }` for the card under `claim`, `{ ok: false, reason }` for one that cannot be run, null for a claim that is gone. */
    async of(claim) {
      const card = board.holds(claim);
      if (!card) return null;
      const project = projectOf(card.project);
      if (!project) return { ok: false, reason: "the card belongs to no project of Vera Code" };
      const image = project.chrome ? images.chrome : images.plain;
      if (!image) return { ok: false, reason: "this installation names no run image (code.image)" };
      if (!app) return { ok: false, reason: "this installation has no GitHub App for its runs (code.githubApp)" };
      // A screenshot is the runner's to publish, and it has no way to yet: the handoff of such a project could never pass.
      if (project.proofs.ui) return { ok: false, reason: "this project asks for screenshots (proofs.ui), which a run on a paired machine does not publish yet" };
      const open = await unguarded(project);
      if (open) return typeof open === "string" ? { ok: false, reason: open } : { ok: false, ...open };
      const tag = await languages?.ensure(claim.key);
      const [first] = project.repos;
      const repo = { name: first.repo, url: `https://${HOST}/${first.repo}.git`, base: first.branch };
      // Where anybody can edit a card, the words are the delegation's (`github-intake.mjs`).
      const told = { ...(await tracker(card.installation).describeCard(card.id)), ...card.words };
      // Started over, the run is given what was said since the delegation, and nothing of the earlier attempt's session.
      if (card.attempt && card.delegatedAt) told.comments = told.comments.filter(({ createdAt }) => Date.parse(createdAt) >= card.delegatedAt);
      return {
        ok: true,
        job: {
          brief: [briefOf({ card: told, repo, language, write: tag && languageName(tag), branch: card.branch, checks: project.checks, takeover: card.claim.takeover, replaced: card.attempt ? (card.replaced?.at(-1)?.url ?? card.replaced?.at(-1)?.branch) : undefined }), ...(card.followUp ? [card.followUp.text] : [])].join("\n\n"),
          repo,
          branch: card.branch,
          checks: project.checks,
          agent: { defaults: agent, project: project.agent ?? {} },
          image,
          posture: project.nestedContainers ? "nested" : "strict",
          // Unset, the runner's own limit.
          memory: project.memoryMb ? `${project.memoryMb}m` : undefined,
          key: PUSH_KEY,
          readKey: READ_KEY,
        },
      };
    },

    /**
     * What `vera-lease` asks under a run's token: `[status, json]`. A lease is the key's name; each read of its value mints a new token.
     *
     * @param {{ token: string, method: string, path: string, secret?: string }} asked
     */
    async lease({ token, method, path, secret }) {
      const run = board.runOf(token);
      const project = run && projectOf(run.project);
      if (!project) return [401, { error: "not the token of a run" }];
      const { repo } = project.repos[0];
      const keys = [PUSH_KEY, READ_KEY];
      if (method === "GET" && path === "/secrets") return [200, { secrets: keys.map((name) => ({ name, type: "token", note: `${repo} on ${HOST}` })) }];
      if (method !== "POST") return [404, { error: "not found" }];
      if (path === "/leases") return keys.includes(secret) ? [201, { lease: { id: secret } }] : [404, { error: "no such key" }];
      const [, id, action] = /^\/leases\/([a-z-]+)\/(value|release)$/.exec(path) ?? [];
      if (!keys.includes(id)) return [404, { error: "not found" }];
      if (action === "release") return [200, {}];
      if (!app) return [502, { error: "this installation has no GitHub App for its runs" }];
      let value;
      try {
        value = await (id === PUSH_KEY ? app.pushToken(repo) : app.readToken(repo));
      } catch (error) {
        log({ level: "warn", msg: "run key not minted", project: project.id, run: run.key, error: error.message });
        return [502, { error: "the key could not be made" }];
      }
      // The claim may have ended while GitHub answered.
      if (!board.runOf(token)) return [401, { error: "not the token of a run" }];
      log({ level: "info", msg: "run key leased", key: id, project: project.id, run: run.key, person: run.person });
      return [200, { value, kind: "value", type: "token" }];
    },
  };
}
