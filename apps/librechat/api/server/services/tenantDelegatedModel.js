/**
 * TENANT-ONLY. Never goes upstream: see docs/fork.md.
 *
 * The faster model a voice runs on when another voice hands it work. A voice is one stored agent with one model, the strong one it
 * answers a person with; a voice that names no model of its own in the tenant file runs a delegated job on `TENANT_DELEGATED_MODELS`
 * (`{ "<voice id>": "<provider id>/<model id>" }`, rendered by the host from `src/providers/model-jobs.mjs`). The voice -> agent map is
 * the rendered `modelSpecs` (the spec's `name` is the voice id). The stored agent is never touched: this is a per-run copy, made where a
 * subagent's record is read, so its description, its pricing and its run all see one model.
 *
 * It is the installation's choice, like a voice's own model, so it needs no listing in the person's role. The one exception: a person
 * whose accounts and keys hold the voice's own model and not the faster one keeps the voice's own, so delegation never stops working for them.
 */
const { fetchChoices } = require('./tenantChoices');
const { resolveRef, refOfAgent, parametersFor, mayPick } = require('./tenantModel');

let parsed = { raw: undefined, value: {} };

/** `TENANT_DELEGATED_MODELS`, parsed once per value; an empty map when absent or not a JSON object. */
function delegatedModels() {
  const raw = process.env.TENANT_DELEGATED_MODELS;
  if (parsed.raw !== raw) {
    let value = {};
    try {
      const json = JSON.parse(raw || '{}');
      value = json !== null && typeof json === 'object' ? json : {};
    } catch {
      value = {};
    }
    parsed = { raw, value };
  }
  return parsed.value;
}

/** What each request's person may pick, asked once however many subagents the run describes: a request's `user` object lives as long as it. */
const asked = new WeakMap();
function choicesOf(user) {
  let groups = asked.get(user);
  if (groups === undefined) {
    groups = fetchChoices(user);
    asked.set(user, groups);
  }
  return groups;
}

/** The reference a delegated run of `agentId` goes to, or null when the agent is no voice or its voice has none. */
function delegatedRefOf(appConfig, agentId) {
  const models = delegatedModels();
  const spec = appConfig?.modelSpecs?.list?.find((entry) => entry?.preset?.agent_id === agentId);
  return (spec && models[spec.name]) || null;
}

/**
 * `agent` as a delegated run of it: the same record on the faster model, or `agent` itself when its voice has none.
 * @param {object} params
 * @param {{ email?: string } | null | undefined} params.user the verified session's user
 * @param {object | undefined} params.appConfig the app config holding `modelSpecs`
 * @param {object | null | undefined} params.agent the stored agent of the subagent
 */
async function delegatedAgent({ user, appConfig, agent }) {
  const target = resolveRef(delegatedRefOf(appConfig, agent?.id));
  if (target == null || (agent.provider === target.endpoint && agent.model === target.modelId)) {
    return agent;
  }
  if (target.providerKind === 'subscription' && user != null) {
    const groups = await choicesOf(user);
    if (
      (await mayPick(user, refOfAgent(agent), groups)) &&
      !(await mayPick(user, target.ref, groups))
    ) {
      return agent;
    }
  }
  return {
    ...agent,
    provider: target.endpoint,
    model: target.modelId,
    model_parameters: parametersFor(target, { ...agent.model_parameters, model: target.modelId }),
  };
}

module.exports = { delegatedAgent, delegatedRefOf };
