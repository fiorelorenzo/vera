// What omp does in an assignment is set in Vera, never read from a machine (LOR-1125): the models of each role, the thinking level, the memory, the installation's standing
// instructions and the skills it may not use are `dispatch.agent` of the tenant file, edited in Settings, and the `config.yml` a run's omp reads is built here from them (and from what
// only the run knows: its memory gate and the plans its person holds), at the moment the run starts. Nothing here reads a file, the machine's `~/.omp` included. Pure.
//
// A model is named the way every model of the installation is, `<provider id>/<model id>` of `models.providers[]`, and becomes omp's own selector (`anthropic/<id>`, `openai/<id>`,
// `google/<id>`, `pool-chatgpt/<id>` for the ChatGPT plan, `pool-env.mjs`). omp falls back, with a warning on its stderr and no refusal, to a model of its own choosing when a role names
// one it does not know (measured with omp 19.4.1: `Default model anthropic/x not found. Using anthropic/claude-opus-5-5`), so the schema refuses at save what omp could not use: a model the
// installation does not list, and a provider omp has no way to reach in a worker's container.
import { providerOfRef, splitModelRef } from "../providers/model-providers.mjs";
import { OMP_POOL_PROVIDER } from "./pool-env.mjs";

/**
 * How long a worker's omp waits for Hindsight to answer a recall before it gives up (omp's own default is 30 s). A recall is not a lookup: Hindsight scores up to 300 candidates
 * with a cross-encoder on the box's CPU, which took 2 s at best and 10 to 40 s while several agents shared the box (2026-10-29, Hindsight's log over 72 h: 10th percentile 1.9 s,
 * median 11 s, 90th percentile 43 s, longest 110 s), so a worker that recalled during a wave got "recall request timed out after 30s" and went on without its memory (LOR-748,
 * task-dd7220cf). The timeout covers the longest recall measured; it does not make one faster (`docs/servers/hindsight.md`, "Recall latency"). The default of `dispatch.agent.memory`.
 */
export const OMP_RECALL_TIMEOUT_MS = 120_000;

/**
 * omp's model roles an installation sets (`modelRoles` of its settings; docs/models.md of omp): `default` the main model, `smol` the fast one (sub-agents that explore, summaries), `slow` the one
 * for thorough reasoning, `plan` the architect's (plan mode), `commit` the one that words commits, `task` the sub-tasks', `vision` the one that reads images. A role left unset is omp's own
 * choice among the models the run has an account for. The kind roles (image, web, speech, dictation, judge) and the background ones (tiny, memory, advisor, widget) are not offered.
 */
export const OMP_MODEL_ROLES = Object.freeze(["default", "smol", "slow", "plan", "commit", "task", "vision"]);

/** omp's `defaultThinkingLevel` values (`off` is a selector of a session, not a setting): the efforts and `auto`, which lets omp pick per turn. */
export const OMP_THINKING_LEVELS = Object.freeze(["minimal", "low", "medium", "high", "xhigh", "max", "auto"]);

/** omp's `hindsight.recallBudget` values. */
export const OMP_RECALL_BUDGETS = Object.freeze(["low", "mid", "high"]);

/** The settings of a tenant that says nothing: what `ompSettingsOf` gives when there is no tenant block to read (a run started by a test or a one-off script). */
export const OMP_DEFAULT_SETTINGS = Object.freeze({
  models: Object.freeze({}),
  thinking: undefined,
  memory: Object.freeze({ enabled: true, recallTimeoutMs: OMP_RECALL_TIMEOUT_MS }),
  rules: "",
  skills: Object.freeze({ enabled: true, ignored: Object.freeze([]) }),
});

/**
 * How omp reaches a provider of the installation inside a worker's container: its own provider id, and the plan a person must hold for the model to be spendable (`claude` or
 * `codex`, the subscription pool through the agents' relay) or null for a key the installation gave (`containerHarness.workerEnv`). Null when it cannot (Bedrock, Vertex and an
 * OpenAI-compatible endpoint have no way in: a worker's omp is given an Anthropic, OpenAI or Google key, or the relay, and nothing else).
 * @returns {{ id: string, plan: "claude" | "codex" | null } | null}
 */
export function ompProviderOf(provider) {
  switch (provider.kind) {
    case "anthropic":
      return { id: "anthropic", plan: null };
    case "openai":
      return { id: "openai", plan: null };
    case "google":
      return { id: "google", plan: null };
    case "subscription":
      return provider.service === "codex" ? { id: OMP_POOL_PROVIDER, plan: "codex" } : { id: "anthropic", plan: "claude" };
    default:
      return null;
  }
}

/**
 * omp's selector for the installation's model `ref` (`<provider id>/<model id>`), and the plan it needs, or null when the installation does not list that model or omp cannot reach its provider.
 * @returns {{ selector: string, provider: string, plan: "claude" | "codex" | null } | null}
 */
export function ompModelOf(tenant, ref) {
  const provider = providerOfRef(tenant, ref);
  const parts = splitModelRef(ref);
  if (!provider || !parts || !provider.models.some((model) => model.id === parts.modelId)) return null;
  const omp = ompProviderOf(provider);
  return omp ? { selector: `${omp.id}/${parts.modelId}`, provider: omp.id, plan: omp.plan } : null;
}

/** The words of why `ref` cannot be a role's model, or null when it can. */
export function ompModelProblem(tenant, ref) {
  const parts = splitModelRef(ref);
  if (!parts) return `"${ref}" is not a model reference: write <provider id>/<model id>`;
  const provider = providerOfRef(tenant, ref);
  if (!provider) return `"${ref}" names a provider this installation does not have`;
  if (!provider.models.some((model) => model.id === parts.modelId)) return `the provider "${provider.id}" does not offer the model "${parts.modelId}"`;
  if (!ompProviderOf(provider)) return `the coding agent cannot reach the provider "${provider.id}" (${provider.kind}): it spends an Anthropic, OpenAI or Google key, a Claude or ChatGPT plan of the subscription pool`;
  return null;
}

/** `[{ path, message }]` for every role of `tenant.dispatch.agent.models` that names a model the coding agent cannot use. */
export function ompModelProblems(tenant) {
  const problems = [];
  for (const [role, ref] of Object.entries(tenant.dispatch?.agent?.models ?? {})) {
    const message = ompModelProblem(tenant, ref);
    if (message) problems.push({ path: ["dispatch", "agent", "models", role], message: `dispatch.agent.models.${role}: ${message}` });
  }
  return problems;
}

/**
 * What an assignment's omp is configured with, resolved from the tenant as it is now. `models` holds omp's selector and the plan each role needs; a role that cannot be resolved is left out.
 * @param {object | null | undefined} tenant
 */
export function ompSettingsOf(tenant) {
  const block = tenant?.dispatch?.agent;
  if (!block) return OMP_DEFAULT_SETTINGS;
  const models = {};
  for (const [role, ref] of Object.entries(block.models ?? {})) {
    const model = ompModelOf(tenant, ref);
    if (model) models[role] = model;
  }
  return {
    models,
    thinking: block.thinking,
    memory: { ...OMP_DEFAULT_SETTINGS.memory, ...block.memory },
    rules: block.rules?.trim() ?? "",
    skills: { enabled: block.skills?.enabled !== false, ignored: block.skills?.ignored ?? [] },
  };
}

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
