/**
 * TENANT-ONLY. Never goes upstream: see docs/develop/fork.md.
 *
 * What a voice that hands work over is told about the voices it may hand it to: the connectors each one reaches. The subagent tool
 * lists only names and descriptions, and a voice answered that it could not read a mailbox another voice reads. It is composed for
 * the person of the turn, from the voices the turn's subagent tool offers them and the connectors they may use there, so nobody is
 * told of a voice or a connector that is not theirs. The same person and configuration give the same text, so the prompt cache holds.
 */
const { Constants } = require('librechat-data-provider');
const { tenantActive, canReachConnector, isServiceServer } = require('./tenantAccess');

/**
 * The connectors among a voice's tools that `user` may use: the installation's own services are nothing a voice "reaches", and
 * one they turned off for the voice of the turn (`off`) is not advertised to it.
 */
function connectorsOf(user, tools, off) {
  const names = (tools ?? []).flatMap((tool) => {
    const at = String(tool).indexOf(Constants.mcp_delimiter);
    return at < 0 ? [] : [String(tool).slice(at + Constants.mcp_delimiter.length)];
  });
  return [...new Set(names)]
    .filter((name) => !isServiceServer(name) && canReachConnector(user, name) && !off?.has(name))
    .sort();
}

/**
 * @param {object} user the person of the turn
 * @param {Array<{ name?: string, category?: string, tools?: string[] }>} children the agents the turn's subagent tool offers
 * @param {Set<string>} [off] the services the person turned off for the voice of the turn (`tenantVera.js`)
 * @returns {string} the block, or '' when none of them reaches a connector of the person's
 */
function otherVoicesNote(user, children, off) {
  if (!tenantActive()) {
    return '';
  }
  const lines = children.flatMap((child) => {
    // A helper is a part of the voice that has it, not another voice.
    const connectors = child.category === 'helper' ? [] : connectorsOf(user, child.tools, off);
    return connectors.length === 0
      ? []
      : [`- ${child.name}: ${connectors.map((name) => `\`${name}\``).join(', ')}`];
  });
  if (lines.length === 0) {
    return '';
  }
  return [
    'The voices you may hand work to reach these, through their own connectors:',
    lines.join('\n'),
    'Before you say that something cannot be reached or checked, look at that list. When the check is part of what the person asked, hand it to the voice that reaches it, at once, without asking whether you should. Say it cannot be reached only when none of them does, or the subagent tool does not offer that voice.',
  ].join('\n\n');
}

/**
 * Appends the block to `config.instructions`, the stable part of the prompt, for the subagents the turn gave it.
 * @param {object} user
 * @param {object} config an initialized agent config, after its subagent descriptors were built
 * @param {(agentId: string) => Promise<object | null>} loadViewable the turn's loader, which answers null for an agent the person may not view
 * @param {Set<string>} [off] the services the person turned off for the voice of the turn
 */
async function addOtherVoicesNote(user, config, loadViewable, off) {
  const offered = new Set(
    [...(config.lazySubagentConfigs ?? []), ...(config.subagentAgentConfigs ?? [])].map(
      (child) => child.id,
    ),
  );
  if (!tenantActive() || offered.size === 0) {
    return;
  }
  // The order of the voice's own list: the descriptors come in the order their loads finished.
  const ids = (config.subagents?.agent_ids ?? []).filter((id) => offered.has(id));
  const children = (await Promise.all(ids.map((id) => loadViewable(id)))).filter(Boolean);
  const note = otherVoicesNote(user, children, off);
  if (note) {
    config.instructions = [config.instructions, note].filter(Boolean).join('\n\n');
  }
}

module.exports = { otherVoicesNote, addOtherVoicesNote };
