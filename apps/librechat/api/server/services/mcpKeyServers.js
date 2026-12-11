const { buildServerNameAliases } = require('librechat-data-provider');

/**
 * The server names a model-facing MCP tool key is split against, and the aliases that map a
 * normalized spelling back to a configured name. The tool loader (`handleTools.js`) and the
 * execution-time hold check (`mcpToolHold.js`) both build them here, so they cannot disagree on
 * where a key's server begins.
 *
 * @param {object} params
 * @param {readonly string[]} params.serverNames Configured servers, normalized (`MCPServerContext.serverNames`)
 * @param {readonly string[]} params.auditNames The collision audit set (`resolveCollisionAuditNames().names`)
 * @returns {{ names: string[], aliases: Map<string, string> }} `names` is what `splitMCPToolKey` takes
 */
function buildMcpKeyServers({ serverNames, auditNames }) {
  const aliases = buildServerNameAliases(auditNames);
  return { aliases, names: [...serverNames, ...aliases.values()] };
}

module.exports = { buildMcpKeyServers };
