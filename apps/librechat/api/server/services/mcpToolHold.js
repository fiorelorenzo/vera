const { logger, installationWork } = require('@librechat/data-schemas');
const { mcpToolPattern, normalizeAgentToolKeys } = require('@librechat/api');
const {
  Constants,
  isActionTool,
  isEphemeralAgentId,
  splitMCPToolKey,
  stripAgentIdSuffix,
} = require('librechat-data-provider');

const allServerPrefix = `${Constants.mcp_all}${Constants.mcp_delimiter}`;

const isMcp = (name) => !isActionTool(name) && mcpToolPattern.test(name);
const isWholeServer = (tool) => typeof tool === 'string' && tool.startsWith(allServerPrefix);

/**
 * The server a key is split to, exactly as the tool loader splits it (`splitMCPToolKey` over the
 * names from `buildMcpKeyServers`), mapped to its configured spelling when it is a normalized
 * alias. The loader looks the parsed segment up as-is before trying the alias, so two keys with
 * the same segment always reach the same server, and a segment that is no alias stands for itself.
 */
const serverOf = (key, { names, aliases }) => {
  const segment = splitMCPToolKey(key, names)[1];
  return segment == null ? null : (aliases.get(segment) ?? segment);
};

/**
 * An agent holds an MCP tool when it lists the key, or lists the whole server
 * (`sys__all__sys_mcp_<server>`) the key resolves to. A server named `<prefix>_mcp_<held server>`
 * is therefore not mistaken for the held one, and a placeholder written with a raw name still
 * matches the normalized key.
 */
const lists = (tools, name, servers) => {
  if (!Array.isArray(tools)) {
    return false;
  }
  let nameServer;
  return tools.some((tool) => {
    if (tool === name) {
      return true;
    }
    if (servers == null || !isWholeServer(tool)) {
      return false;
    }
    nameServer ??= serverOf(name, servers);
    return nameServer != null && serverOf(tool, servers) === nameServer;
  });
};

/**
 * Execution-time half of a voice's mount list. The mount and `deny` lists only decide which tools
 * the model is shown; a model that names an MCP tool it was not shown would otherwise reach the
 * server, because the loader resolves any `<tool>_mcp_<server>` name against every configured
 * server. Keeps the names the EXECUTING agent holds (its own tool list, or the registry of
 * definitions it loaded, which includes the deferred tools `tool_search` can surface) and drops
 * the rest, so the caller answers them with its ordinary "Tool not found" error.
 *
 * The agent a turn holds is a snapshot taken when the turn started. A persisted agent's
 * `updatedAt` is its revision stamp, so one indexed read per batch tells whether the stored
 * definition moved since (a sync that dropped a tool, a delete); if it did, a name the agent
 * mounted at turn start must still be in the stored tool list. A name that only the registry
 * holds (a tool a skill's `allowed-tools` added) is not part of the stored definition and is
 * unaffected. An unchanged revision costs nothing beyond that read. When the read fails, the
 * stored list counts as empty: the agent's MCP names of the batch are refused, the other names
 * still run.
 *
 * Out of scope: the Assistants required-action path (`processRequiredActions`) has no agent
 * document to hold a name against, and is not reachable here, where `ENDPOINTS` is
 * `agents,anthropic`.
 *
 * @param {object} params
 * @param {{ id?: string, tools?: unknown[], updatedAt?: Date | string } | undefined} params.agent The executing agent
 * @param {Map<string, unknown> | undefined} params.toolRegistry That agent's loaded definitions
 * @param {string[]} params.toolNames Names the model asked to run
 * @param {(filter: { id: string }, projection: object) => Promise<{ tools?: unknown[], updatedAt?: Date | string } | null>} params.getAgent
 * @param {() => Promise<{ names: string[], aliases: Map<string, string>, healNames: readonly string[] }>} params.getServers
 *   The server lists the loader splits keys against (`buildMcpKeyServers`), plus the names
 *   initialization healed the agent's keys with; called only when a whole-server entry or a
 *   revision change makes them necessary
 * @param {(serverName: string | null) => boolean} [params.canReachServer] TENANT-ONLY: with it, a name on a server
 *   it refuses is dropped too (the servers are then always fetched, and a failed fetch refuses every MCP name)
 * @param {(calls: { key: string, server: string }[]) => Promise<Set<string>>} [params.mayRun] TENANT-ONLY: the levels of a
 *   person's own agent (`ownAgentLevels.js`): of the MCP names the agent holds, the ones it may run now
 * @returns {Promise<string[]>}
 */
async function keepHeldMcpTools({
  agent,
  toolRegistry,
  toolNames,
  getAgent,
  getServers,
  canReachServer,
  mayRun,
}) {
  if (!toolNames.some(isMcp)) {
    return toolNames;
  }
  const persisted = agent?.updatedAt != null && !isEphemeralAgentId(agent.id);
  let servers;
  let storedTools;
  let stillOwn = false;
  try {
    let moved = false;
    let stored = null;
    if (persisted) {
      /** An added conversation runs the persisted agent under `<id>____<n>`; the document keeps the base id. */
      /* TENANT-ONLY: the running agent's own record, which the chat was let in to. */
      stored = await installationWork('grant-check', () =>
        getAgent({ id: stripAgentIdSuffix(agent.id) }, { tools: 1, updatedAt: 1 }),
      );
      moved =
        stored == null ||
        new Date(stored.updatedAt).getTime() !== new Date(agent.updatedAt).getTime();
    }
    if (
      moved ||
      canReachServer != null ||
      mayRun != null ||
      (Array.isArray(agent?.tools) && agent.tools.some(isWholeServer))
    ) {
      servers = await getServers();
    }
    if (moved) {
      stillOwn = stored != null && require('./ownAgents').isOwnAgentId(agent.id);
      /** The document keeps raw server spellings; the turn's tools were healed to normalized ones. */
      storedTools =
        normalizeAgentToolKeys({ tools: stored?.tools ?? [], rawServerNames: servers.healNames })
          .tools ?? [];
    }
  } catch (error) {
    logger.error(
      '[loadToolsForExecution] Could not re-read the agent; refusing its MCP tools:',
      error,
    );
    servers = undefined;
    storedTools = [];
  }
  const held = (name) => {
    if (!isMcp(name)) {
      return true;
    }
    /** TENANT-ONLY: a connector the person's role does not include is "not found" to them, whoever mounted it. */
    if (canReachServer != null && (servers == null || !canReachServer(serverOf(name, servers)))) {
      return false;
    }
    const mounted = lists(agent?.tools, name, servers);
    if (!mounted && toolRegistry?.has(name) !== true) {
      return false;
    }
    if (storedTools === undefined || !mounted || lists(storedTools, name, servers)) {
      return true;
    }
    /*
     * TENANT-ONLY: the document of a person's own agent lists its connectors alone: the installation's services its run holds
     * come from the first agent (`ownAgents.js`), so a rewrite of the document takes none of them back. A deleted one does.
     */
    return stillOwn && require('./tenantAccess').isServiceServer(serverOf(name, servers));
  };
  const refused = toolNames.filter((name) => !held(name));
  if (refused.length > 0) {
    logger.warn(
      `[loadToolsForExecution] Refused MCP tool(s) the executing agent does not hold: ${refused.join(', ')} | Agent: ${agent?.id ?? 'unknown'}`,
    );
  }
  const kept = toolNames.filter((name) => !refused.includes(name));
  if (mayRun == null) {
    return kept;
  }
  const calls = kept
    .filter(isMcp)
    .map((key) => ({ key, server: servers == null ? null : serverOf(key, servers) }));
  const open = servers == null ? new Set() : await mayRun(calls);
  const closed = calls.filter(({ key }) => !open.has(key)).map(({ key }) => key);
  if (closed.length > 0) {
    logger.warn(
      `[loadToolsForExecution] Refused MCP tool(s) past the agent's level: ${closed.join(', ')} | Agent: ${agent?.id}`,
    );
  }
  return kept.filter((name) => !closed.includes(name));
}

/**
 * TENANT-ONLY: the MCP tool keys (and whole-server entries) of `tools` that `canReachServer` allows, split
 * against the same server lists as the loader and the hold check. What the model is shown, so a connector a person's
 * role does not include is never offered to them; the execution-time half is the `canReachServer` of `keepHeldMcpTools`.
 * A key that resolves to no known server is judged as `canReachServer(null)`.
 * @param {object} params
 * @param {readonly string[]} params.tools
 * @param {{ names: string[], aliases: Map<string, string> }} params.servers From `buildMcpKeyServers`
 * @param {(serverName: string | null) => boolean} params.canReachServer
 * @returns {string[]}
 */
function keepReachableMcpTools({ tools, servers, canReachServer }) {
  return tools.filter((tool) => !isMcp(tool) || canReachServer(serverOf(tool, servers)));
}

/**
 * TENANT-ONLY: the servers an agent's tool list mounts, in first-seen order: the ones its MCP keys and
 * whole-server entries resolve to (the same split the loader and `keepHeldMcpTools` use).
 * @param {{ tools: ReadonlyArray<unknown> | undefined, servers: { names: string[], aliases: Map<string, string> } }} params
 * @returns {string[]}
 */
function mountedServers({ tools, servers }) {
  const found = new Set();
  for (const tool of tools ?? []) {
    if (typeof tool !== 'string' || !isMcp(tool)) {
      continue;
    }
    const server = serverOf(tool, servers);
    if (server != null) {
      found.add(server);
    }
  }
  return [...found];
}

module.exports = { keepHeldMcpTools, keepReachableMcpTools, mountedServers, serverOf };
