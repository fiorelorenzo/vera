// What omp, the one coding agent, needs for a run (LOR-730): the worker image it runs from and an account to spend, read from the installation's own environment and the pool's answer
// for the person (`ompState`). No agent is started and no model is called, so this is cheap enough for every reservation. Whether an account still works is not known here: the
// agent's own answer is, and a run that ended on it (`needs-login`, `run-events.mjs`) says so on its record.
import { NOT_SIGNED_IN_MESSAGE } from "./harnesses.mjs";

/** The variables a provider's key is given to the agent in (`containerHarness.workerEnv`). */
const KEY_VARIABLES = ["ANTHROPIC_API_KEY", "ANTHROPIC_OAUTH_TOKEN", "OPENAI_API_KEY", "GEMINI_API_KEY"];

/**
 * @typedef {Object} AgentState
 * @property {boolean} installed - the installation has the worker image every run starts in (`ASSISTANT_AGENT_IMAGE` and `ASSISTANT_AGENT_NETWORK`).
 * @property {boolean} signedIn - the person has an account of the pool to spend, or the installation gave omp a key.
 * @property {"ready"|"not-installed"|"not-signed-in"} state - `ready` is installed and signed in: the only state omp can be given a run in.
 * @property {string} detail - one sentence of why, for the refusal; empty when ready.
 * @property {"pool"|"key"|null} via - what the asking person's runs would spend: `pool` (an account of the pool they hold, through the agents' relay) or `key` (an API key of the installation); null when none.
 */

/**
 * The state of omp for one person.
 *
 * `poolHeld` is which plans of the subscription pool the person holds a usable account of, `{ claude: boolean, codex: boolean }` (LOR-811): omp spends them through the agents' relay
 * (`packages/dispatch-mcp/agent-relay.mjs`), so it is signed in for them when they hold a usable account of either plan or the installation gave it a key. Absent, the installation does not serve its agents
 * from the pool (the subscription proxy is off) and omp runs on the installation's keys alone. `poolHeld.unavailable` is a sentence naming the account the person holds that is not usable right now, given when they hold none usable but do hold one that is not working (LOR-823). `image` is whether the worker image is configured: without it no run can start.
 * @param {{ env?: Record<string, string|undefined>, image: boolean, poolHeld?: { claude: boolean, codex: boolean, unavailable?: string } }} options
 * @returns {AgentState}
 */
export function ompState({ env = process.env, image, poolHeld }) {
  const byKey = KEY_VARIABLES.some((name) => typeof env[name] === "string" && env[name].trim() !== "");
  const pool = poolHeld !== undefined && (poolHeld.claude === true || poolHeld.codex === true);
  const signedIn = byKey || pool;
  const state = !image ? "not-installed" : signedIn ? "ready" : "not-signed-in";
  const detail =
    state === "ready"
      ? ""
      : state === "not-installed"
        ? "No worker image is set for this installation (ASSISTANT_AGENT_IMAGE and ASSISTANT_AGENT_NETWORK), and every assignment runs in a container of it, so none can start."
        : poolHeld === undefined
          ? "omp has no key to spend: this installation does not serve agents from the subscription pool and sets no API key for it."
          : typeof poolHeld.unavailable === "string" && poolHeld.unavailable !== ""
            ? `omp has no account to spend for this person right now. ${poolHeld.unavailable}`
            : NOT_SIGNED_IN_MESSAGE;
  return { installed: image, signedIn, state, detail, via: signedIn ? (pool ? "pool" : "key") : null };
}
