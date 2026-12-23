// Works one claimed card on this machine, from the job the service gave to the outcome it is told: the card's clone, the run's container,
// omp on the claim's session with the host tools, and what the runner itself observes for the handoff. The client of the machine calls
// `executeCard` with its claim and `api`, which carries every request to the service under it. This file and what it imports are what the run
// image carries at `/opt/vera/runner`: the client takes them out of the image the job names, so a runner and its image are of one release.
import { execFile } from "node:child_process";
import { mkdirSync, readdirSync, rmSync, statSync } from "node:fs";
import { join } from "node:path";
import { promisify } from "node:util";
import { runCard } from "./card-run.mjs";
import { createCheckouts, hostGit } from "./checkout.mjs";
import { compileRun } from "./compile.mjs";
import { createRunContainer } from "./container.mjs";
import { hostTools } from "./host-tools.mjs";
import { RunRefused } from "./refused.mjs";
import { startRun } from "./run.mjs";

const RELAY = "/api/machines/remote";
/** The name `models.yml` gives the run's key by, replaced with the token when the file is written (`startRun`, `modelKeys`). */
const MODEL_KEY = "VERA_MODEL_KEY";
/** What the relay speaks, by the provider a model is written under. */
const PROTOCOLS = Object.freeze({ anthropic: "/models/anthropic", openai: "/models/openai/v1" });
const CHECK_TIMEOUT_MS = 30 * 60_000;
/** How often a live process is asked whether its token was renewed. */
const RENEWAL_CHECK_MS = 30_000;
const AUTHOR = Object.freeze({ name: "Vera", email: "vera@vera.invalid" });

/** `models.yml` sending every model of the run through the head's relay: the built-in providers, asked elsewhere with the run's token. */
export function relayModelsYml(origin, models) {
  const providers = [...new Set(Object.values(models).map((model) => model.split("/")[0]))];
  const other = providers.filter((provider) => !Object.hasOwn(PROTOCOLS, provider));
  if (other.length) throw new RunRefused([`a model of a delegated run is written anthropic/<id> or openai/<id>, not ${other.join(", ")}/...`]);
  return `providers:\n${providers.map((provider) => `  ${provider}:\n    baseUrl: ${origin}${RELAY}${PROTOCOLS[provider]}\n    apiKey: ${MODEL_KEY}\n`).join("")}`;
}

/** The value of the key the run may lease, asked as `vera-lease` asks for it. */
export async function leaseKey({ origin, token, key, fetch: send = fetch }) {
  const ask = async (path, body) => {
    const response = await send(`${origin}${RELAY}/run${path}`, {
      method: "POST",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify(body ?? {}),
      redirect: "error",
      signal: AbortSignal.timeout(20_000),
    });
    if (!response.ok) throw new Error(`the run's key was refused (${response.status})`);
    return response.json();
  };
  const { lease } = await ask("/leases", { secret: key });
  return (await ask(`/leases/${lease.id}/value`)).value;
}

/** git on the machine, with the repository's token in its environment and in no file or argument. */
const gitWithToken = (token) => (args, at = {}) =>
  hostGit(args, { ...at, env: { GIT_CONFIG_COUNT: "1", GIT_CONFIG_KEY_0: "http.https://github.com/.extraHeader", GIT_CONFIG_VALUE_0: `Authorization: Basic ${Buffer.from(`x-access-token:${token}`).toString("base64")}` } });

/** What the run's processes are given beyond `startRun`'s own: the channel `vera-lease` leases through, and git set to ask it. */
function runEnv({ origin, token, key, host }) {
  const git = [
    ["credential.helper", ""],
    ["credential.helper", `!vera-lease git-credential --host ${host} ${key}`],
  ];
  return {
    VERA_RUN_CHANNEL: `${origin}${RELAY}/run`,
    VERA_RUN_KEY: token,
    GIT_AUTHOR_NAME: AUTHOR.name,
    GIT_AUTHOR_EMAIL: AUTHOR.email,
    GIT_COMMITTER_NAME: AUTHOR.name,
    GIT_COMMITTER_EMAIL: AUTHOR.email,
    GIT_CONFIG_COUNT: String(git.length),
    ...Object.fromEntries(git.flatMap(([name, value], i) => [[`GIT_CONFIG_KEY_${i}`, name], [`GIT_CONFIG_VALUE_${i}`, value]])),
  };
}

/** The project's own check on `head`, in a container that is removed when the check ends or `signal` says to stop: its exit status. */
async function check(container, { script, head, dir, signal }) {
  rmSync(dir, { recursive: true, force: true });
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const run = container.check({ script, head, dir });
  try {
    await promisify(execFile)(run.command, run.args, { env: run.env, cwd: run.cwd, signal, timeout: CHECK_TIMEOUT_MS, maxBuffer: 16 * 1024 * 1024 });
    return 0;
  } catch (error) {
    if (signal.aborted) throw error;
    return Number.isInteger(error.code) ? error.code : 1;
  } finally {
    // Stopping the engine's client does not stop the container.
    await run.cleanup();
    rmSync(dir, { recursive: true, force: true });
  }
}

/** The ends of a run that another try would not change; anything else may be the head or a provider being away. */
const FINAL = new Set(["time-limit", "cost-cap", "no-handoff", "session-lost", "crash"]);

/** A card's session is kept after its handoff, for a round may bring it back; one untouched this long is removed. */
const SESSIONS_KEPT_MS = 30 * 24 * 3600_000;
function forgetOldSessions(root, current, now = Date.now()) {
  for (const name of readdirSync(join(root, "state"))) {
    if (name === current || now - statSync(join(root, "state", name)).mtimeMs <= SESSIONS_KEPT_MS) continue;
    for (const dir of ["state", "runs"]) rmSync(join(root, dir, name), { recursive: true, force: true });
  }
}

const openItems = (state) => (state.todoPhases ?? []).flatMap((phase) => phase.tasks).filter((task) => !["completed", "abandoned"].includes(task.status)).map((task) => task.content);

/**
 * @param {object} args
 * @param {object} args.job - what the service says the card is run with (`job.mjs`).
 * @param {{ key: string, session: string, token: string, answer?: object }} args.claim - its `token` is kept current by the caller.
 * @param {(op: string, body?: object) => Promise<{ status: number, json: object }>} args.api - one request to the service under the claim.
 * @param {AbortSignal} args.signal - the claim is lost or the runner is stopping.
 * @param {string} args.origin - the head, as this machine reaches it.
 * @param {string} args.root - the runner's own directory.
 * @param {number} [args.renewalCheckMs]
 * @returns {Promise<{ status: string, reason?: string }>}
 */
export async function executeCard({ job, claim, api, signal, origin, root, engine, network, log = () => {}, renewalCheckMs = RENEWAL_CHECK_MS, modelsYmlFor = relayModelsYml, checkoutUrl = (repo) => repo.url }) {
  const ask = async (op, body) => {
    const answer = await api(op, body);
    if (answer.status !== 200) throw new Error(`the service answered ${answer.status} to ${op}`);
    return answer.json;
  };
  const fail = async (reason) => {
    await api("failed", { reason });
    return { status: "failed", reason };
  };

  let compiled;
  let modelsYml;
  try {
    compiled = compileRun({ defaults: job.agent.defaults, project: job.agent.project });
    modelsYml = modelsYmlFor(origin, { ...compiled.models, ...(compiled.advisorModel ? { advisor: compiled.advisorModel } : {}) });
  } catch (error) {
    if (error instanceof RunRefused) return fail(error.message);
    throw error;
  }

  // A card started over is another checkout and another session.
  const name = `${claim.key.replace(/[^A-Za-z0-9._-]/g, "-")}${claim.attempt ? `-a${claim.attempt}` : ""}`;
  const runDir = join(root, "runs", name);
  const stateDir = join(root, "state", name);
  const checkoutsDir = join(root, "checkouts");
  const nativesDir = join(root, "natives");
  for (const dir of [runDir, stateDir, checkoutsDir, nativesDir]) mkdirSync(dir, { recursive: true, mode: 0o700 });
  forgetOldSessions(root, name);
  const containerOf = (worktree) => createRunContainer({ engine, network, image: job.image, id: claim.session, owner: root, runDir, worktree, stateDir, nativesDir, posture: job.posture, memory: job.memory });
  const inspector = containerOf(join(checkoutsDir, name));
  // The read-only token the runner clones and asks the remote with: leased while the claim holds, and again at the handoff, since the claim
  // is over when the checkout is looked at to be removed and a token lasts an hour.
  const lease = () => leaseKey({ origin, token: claim.token, key: job.readKey });
  let readToken = await lease();
  const git = (args, at) => gitWithToken(readToken)(args, at);
  const checkouts = createCheckouts({ root: checkoutsDir, git, inspect: (args, at) => inspector.inspect(args, at) });
  const url = checkoutUrl(job.repo);
  // A run with a session of its own goes on from the branch as the remote has it: another machine may have worked the card since this one did.
  const worktree = await checkouts.prepare({ key: name, url, base: job.repo.base, branch: job.branch, fresh: claim.resume === false });
  const container = containerOf(worktree);
  await container.unpack();

  let client = null;
  const call = (tool, body) => ask("tool", { tool, ...body });
  /** What the handoff is proven with: nothing of it is the agent's word. */
  const observe = async () => {
    const head = await container.inspect(["rev-parse", "HEAD"], { cwd: worktree });
    const checks = [];
    for (const command of job.checks) checks.push({ command, sha: head, exitCode: await check(container, { script: command, head, dir: join(root, "checks", name), signal }) });
    readToken = await lease().catch(() => readToken);
    return { head, repo: job.repo.name, checks, openItems: openItems(await client.getState()), proofs: [] };
  };
  const { tools, outcome } = hostTools({
    observe,
    service: {
      ask: (input) => call("ask", { input }),
      handoff: (observed, input) => call("handoff", { observed, input }),
      card: () => call("card", {}),
      link: (input) => call("link", { input }),
      finding: (input) => call("finding", { input }),
    },
  });

  let result;
  let renewal;
  try {
    result = await runCard({
      claim,
      brief: job.brief,
      tools: { outcome },
      stateFile: join(stateDir, "card.json"),
      wallClockMs: compiled.wallClockMs,
      signal,
      heard: () => api("heard"),
      start: async () => {
        // omp and vera-lease hold the token they were started with: when the claim's is renewed, the process is started again with the new one.
        const { token } = claim;
        clearInterval(renewal);
        const stale = new Promise((resolve) => {
          renewal = setInterval(() => claim.token !== token && resolve(), renewalCheckMs);
          renewal.unref();
        });
        const started = await startRun({
          container,
          runDir,
          worktree,
          branch: job.branch,
          sessionId: claim.session,
          models: compiled.models,
          modelsYml,
          modelKeys: { [MODEL_KEY]: token },
          reviewers: compiled.reviewers,
          advisorModel: compiled.advisorModel,
          settings: compiled.settings,
          maxCostUsd: compiled.maxCostUsd,
          nativesDir,
          hostTools: tools,
          env: runEnv({ origin, token, key: job.key, host: new URL(job.repo.url).host }),
        });
        client = started.client;
        await api("configured", { model: compiled.models.default });
        return { ...started, stale };
      },
    });
  } catch (error) {
    if (error instanceof RunRefused) return fail(error.message);
    throw error;
  } finally {
    clearInterval(renewal);
    await container.reap();
  }

  if (result.status === "asked") await api("await");
  else if (result.status === "failed") {
    // Thrown, the caller gives the card back and counts it; it fails the card when this keeps happening.
    if (!FINAL.has(result.reason)) throw new Error(result.reason);
    await api("failed", { reason: result.reason });
  }
  else if (result.status === "handed-off") {
    // What is on the remote is not kept twice: the next run of the card clones its branch.
    const left = await checkouts.remove({ key: name, url });
    if (!left.removed) log(`the checkout of ${claim.key} is kept: ${left.reasons.join("; ")}`);
  }
  // Stopped: the claim is gone or the runner is, and the client says which.
  return result;
}
