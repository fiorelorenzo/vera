/**
 * TENANT-ONLY. Never goes upstream: see docs/develop/servers/projects.md.
 *
 * A person's own connection to the tracker connectors (Linear, Jira), shared by the two routes that use one: a project's open
 * work (`routes/tenantProjectWork.js`, the person's session) and a plan read or filed as its person
 * (`services/tenantPlanTracker.js`). The tools are the connector's own; a tool an administrator denied is never called.
 */
const { trackerKind } = require('@librechat/api');
const { Constants } = require('librechat-data-provider');
const { canReachConnector } = require('~/server/services/tenantAccess');
const { approvalOf, connect, invokeTool } = require('~/server/services/tenantMcpCall');
const { getMCPManager } = require('~/config');

const TIMEOUT_MS = 20_000;

/** The tracker connectors of `setup` this person reaches: `Map<server, { kind, title }>`. */
function trackerServers(user, setup) {
  const trackers = new Map();
  for (const [server, config] of Object.entries(setup.mcpConfig ?? {})) {
    const kind = trackerKind(config?.url);
    if (kind && canReachConnector(user, server)) {
      trackers.set(server, { kind, title: config.title || server });
    }
  }
  return trackers;
}

/**
 * The person's own connection to a tracker: the names of its tools and a `call` of one of them. `denied(tool, args)` says
 * whether an administrator's rule refuses it. Throws `{ state }` when the person cannot be connected, and `call` throws
 * `{ state: 'denied' }` for a refused tool.
 */
async function connectionOf({ user, config: appConfig }, setup, server) {
  const known = await getMCPManager().getServerToolFunctions(user.id, server);
  /** The cached functions are named `<tool>_mcp_<server>`, the server's name normalised. */
  let names = Object.keys(known ?? {}).map((name) => name.split(Constants.mcp_delimiter)[0]);
  if (names.length === 0) {
    const connection = await connect({ req: { user, config: appConfig }, server, setup });
    if (connection.state !== 'connected') {
      throw Object.assign(new Error(connection.reason), { state: connection.state });
    }
    names = connection.tools.map((tool) => tool.name);
  }
  const decide = approvalOf(appConfig?.endpoints?.agents?.toolApproval, server);
  const config = setup.mcpConfig[server];
  const denied = async (tool, args) => (await decide(tool, args)) === 'deny';
  const call = async (tool, args, signal = AbortSignal.timeout(TIMEOUT_MS)) => {
    if (await denied(tool, args)) {
      throw Object.assign(new Error(`${tool} is not allowed on ${server}`), { state: 'denied' });
    }
    return invokeTool({
      req: { user, config: appConfig },
      server,
      config,
      tool,
      args,
      signal,
    });
  };
  return { tools: new Set(names), call, denied };
}

module.exports = { trackerServers, connectionOf };
