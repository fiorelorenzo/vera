/**
 * TENANT-ONLY. The head's side of a message card's names (`packages/api/src/agents/messages/directory.ts`): the connectors the
 * person can reach, and one read of one of them, as the person, under the pause's deadline.
 */
const { getMCPServersRegistry } = require('~/config');
const { resolveConfigServers } = require('~/server/services/MCP');
const { reachableServers } = require('~/server/services/tenantAccess');
const { approvalOf, invokeTool } = require('~/server/services/tenantMcpCall');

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
  const call = async (server, tool, args, signal) => {
    const config = (await servers())[server];
    /** A read the tenant denies is not made for a card either. */
    const decide = approvalOf(req.config?.endpoints?.agents?.toolApproval, server);
    if ((await decide(tool, args)) === 'deny') {
      return undefined;
    }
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
