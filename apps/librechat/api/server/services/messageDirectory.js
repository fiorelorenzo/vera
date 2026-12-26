/**
 * TENANT-ONLY. The head's side of a message card's names (`packages/api/src/agents/messages/directory.ts`): the connectors the
 * person can reach, and one read of one of them, as the person, under a short deadline.
 */
const { getMCPServersRegistry } = require('~/config');
const { resolveConfigServers } = require('~/server/services/MCP');
const { reachableServers } = require('~/server/services/tenantAccess');
const { invokeTool } = require('~/server/services/tenantMcpCall');

/** A card waits this long for a name and then shows without it. */
const LOOKUP_TIMEOUT_MS = 3000;

function messageDirectory(req, agentId) {
  let reachable;
  const servers = () =>
    (reachable ??= (async () => {
      const configs = await getMCPServersRegistry().getAllServerConfigs(
        req.user.id,
        await resolveConfigServers(req),
        req.user.role,
      );
      return reachableServers(req.user, configs);
    })());
  const call = async (server, tool, args) => {
    const config = (await servers())[server];
    const signal = AbortSignal.timeout(LOOKUP_TIMEOUT_MS);
    const result = await invokeTool({ req, server, config, tool, args, signal, agentId });
    if (result == null || result.isError) {
      return undefined;
    }
    return (result.content ?? [])
      .filter((block) => block?.type === 'text')
      .map((block) => block.text)
      .join('\n');
  };
  return { servers, call };
}

module.exports = { messageDirectory };
