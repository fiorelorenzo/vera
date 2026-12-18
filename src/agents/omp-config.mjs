// What omp does in an assignment: the models of each role, the thinking level, the memory, the installation's standing instructions and the skills it may not use. The tenant file
// no longer carries them (`dispatch.agent` is retired, LOR-1280), so a run starts from `OMP_DEFAULT_SETTINGS`, and the `config.yml` a run's omp reads is built here from them and from what
// only the run knows: its memory gate and the plans its person holds. Nothing here reads a file, the machine's `~/.omp` included. Pure.
import { OMP_POOL_PROVIDER } from "./pool-env.mjs";

/**
 * How long a worker's omp waits for Hindsight to answer a recall before it gives up (omp's own default is 30 s). A recall is not a lookup: Hindsight scores up to 300 candidates
 * with a cross-encoder on the box's CPU, which took 2 s at best and 10 to 40 s while several agents shared the box (2026-10-29, Hindsight's log over 72 h: 10th percentile 1.9 s,
 * median 11 s, 90th percentile 43 s, longest 110 s), so a worker that recalled during a wave got "recall request timed out after 30s" and went on without its memory (* task-dd7220cf). The timeout covers the longest recall measured; it does not make one faster (`docs/servers/hindsight.md`, "Recall latency").
 */
export const OMP_RECALL_TIMEOUT_MS = 120_000;

/**
 * omp's model roles an installation sets (`modelRoles` of its settings; docs/models.md of omp): `default` the main model, `smol` the fast one (sub-agents that explore, summaries), `slow` the one
 * for thorough reasoning, `plan` the architect's (plan mode), `commit` the one that words commits, `task` the sub-tasks', `vision` the one that reads images. A role left unset is omp's own
 * choice among the models the run has an account for. The kind roles (image, web, speech, dictation, judge) and the background ones (tiny, memory, advisor, widget) are not offered.
 */
export const OMP_MODEL_ROLES = Object.freeze(["default", "smol", "slow", "plan", "commit", "task", "vision"]);

/** The settings every run starts from. */
export const OMP_DEFAULT_SETTINGS = Object.freeze({
  models: Object.freeze({}),
  thinking: undefined,
  memory: Object.freeze({ enabled: true, recallTimeoutMs: OMP_RECALL_TIMEOUT_MS }),
  rules: "",
  skills: Object.freeze({ enabled: true, ignored: Object.freeze([]) }),
});

/**
 * Whether a run can spend `model`. A run given the relay (`relay`) spends the plans its person holds and no key of the installation (`worker-runner.mjs`): a plan model needs that plan, and an
 * Anthropic key's model goes through the Claude plan's relay when the person holds one. A run with no relay spends the installation's keys: a plan's model is out of its reach.
 */
function spendable(model, relay) {
  if (!relay) return model.plan === null;
  const held = relay.services ?? [];
  return model.plan === null ? model.provider === "anthropic" && held.includes("claude") : held.includes(model.plan);
}

/**
 * The `config.yml` of one run, as a plain object (the caller writes the YAML): the settings of the installation, then the two things only the run knows. `memory` is the run's connection to
 * its person's bank (the memory gate's address, the run's token and the bank), given only when the installation lets runs use memory. `relay` is what the pool gave the run: a role whose model
 * the run cannot spend (`spendable`) is left out, so omp chooses among what the run can spend instead of failing on an account that is not there; and a person who holds a ChatGPT plan and
 * no Claude one is given the plan's first model as the default when no role says otherwise.
 * @param {typeof OMP_DEFAULT_SETTINGS} settings
 * @param {{ memory?: { url: string, token: string, bank: string } | null, relay?: { services?: string[], chatgptModels?: string[] } | null }} [run]
 * @returns {Record<string, unknown>}
 */
export function ompConfigOf(settings, { memory = null, relay = null } = {}) {
  const config = {};
  const held = new Set(relay?.services ?? []);
  const roles = {};
  for (const role of OMP_MODEL_ROLES) {
    const model = settings.models[role];
    if (model && spendable(model, relay)) roles[role] = model.selector;
  }
  if (!roles.default && held.has("codex") && !held.has("claude") && relay.chatgptModels?.length) roles.default = `${OMP_POOL_PROVIDER}/${relay.chatgptModels[0]}`;
  if (Object.keys(roles).length) config.modelRoles = roles;
  if (settings.thinking) config.defaultThinkingLevel = settings.thinking;
  if (memory && settings.memory.enabled) {
    config.memory = { backend: "hindsight" };
    // `global` scoping reads the whole archive (the memory rule) and tags nothing itself: the gate adds the run's `project:<repo>` tag to every write, in code.
    config.hindsight = {
      apiUrl: memory.url,
      apiToken: memory.token,
      bankId: memory.bank,
      scoping: "global",
      recallTimeoutMs: settings.memory.recallTimeoutMs,
      ...(settings.memory.autoRecall === undefined ? {} : { autoRecall: settings.memory.autoRecall }),
      ...(settings.memory.autoRetain === undefined ? {} : { autoRetain: settings.memory.autoRetain }),
      ...(settings.memory.recallBudget === undefined ? {} : { recallBudget: settings.memory.recallBudget }),
    };
  }
  const skills = { ...(settings.skills.enabled ? {} : { enabled: false }), ...(settings.skills.ignored.length ? { ignoredSkills: [...settings.skills.ignored] } : {}) };
  if (Object.keys(skills).length) config.skills = skills;
  return config;
}

/** The standing instructions of the installation as a section of the brief: the agent's container has no `AGENTS.md` of the installation's to read. Empty when there are none. */
export const installationRulesSection = (text) => (text ? `\n\n## Standing instructions of this installation\n\nThese hold for every assignment here, before any skill.\n\n${text}\n` : "");
