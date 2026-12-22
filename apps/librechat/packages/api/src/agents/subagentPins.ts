/**
 * TENANT-ONLY. A subagent paused for an approval continues under the definition id it paused with
 * (LOR-1611). The SDK refuses to resume a child whose configured definition changed, and an update
 * changes the voices' prompts, so the approved call of a question asked before it would never run.
 * The tools the approval was given for are still checked at resume (`toolApprovalBindings`).
 */
import type { AgentInputs, SubagentConfigEntry } from '@librechat/agents';

/** By subagent type: the definition id its executions are resumed under. */
export type SubagentDefinitions = Record<string, string>;

/**
 * Gives each subagent the definition id the pause recorded for it, on the final agent inputs and on
 * those of each lazily resolved subagent. Returns the ids the run uses, to be stored with a pause.
 */
export function pinSubagentDefinitions(
  agentInputs: readonly AgentInputs[],
  pinned: SubagentDefinitions = {},
): () => SubagentDefinitions {
  const used = new Map<string, string>();
  const visited = new WeakSet<AgentInputs>();

  const pin = (config: SubagentConfigEntry): void => {
    if ('kind' in config && config.kind === 'graph') {
      config.agents.forEach(walk);
      return;
    }
    if (config.configId != null) {
      config.configId = pinned[config.type] ?? config.configId;
      used.set(config.type, config.configId);
    }
    if (config.agentInputs != null) {
      walk(config.agentInputs);
      return;
    }
    const resolve = config.resolveAgentInputs;
    if (resolve == null) return;
    config.resolveAgentInputs = async (context) => {
      const inputs = await resolve(context);
      walk(inputs);
      return inputs;
    };
  };

  function walk(inputs: AgentInputs): void {
    if (visited.has(inputs)) return;
    visited.add(inputs);
    inputs.subagentConfigs?.forEach(pin);
  }

  agentInputs.forEach(walk);
  return () => Object.fromEntries(used);
}
