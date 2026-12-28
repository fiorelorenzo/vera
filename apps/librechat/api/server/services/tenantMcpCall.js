/**
 * TENANT-ONLY. Never goes upstream.
 *
 * What the head does as a PERSON over its own MCP connections, shared by the two routes that act for one: the connector wizards' Check step
 * (`routes/tenantConnectorCheck.js`, the person's session) and a connected machine's connector relay (`routes/machinesRemote.js`, the person
 * its key names, `services/machineConnectors.js`). No connection logic of its own: the head's status logic, its reinitialize and its
 * `callTool`.
 *
 *   `connect({ req, server, setup })`   the person's connection state and `tools/list`, never throws
 *   `invokeTool({ req, server, config, tool, args, signal })`   one `tools/call`, answering the tool's raw MCP result; throws when it fails
 *
 * `req` is `{ user, config }` (an Express request, or what stands for one): `user` is the verified person (id, role, email...), `config` the
 * app config of that person (`req.config`).
 */
const { createToolPolicyHook } = require('@librechat/agents');
const { logger } = require('@librechat/data-schemas');
const { CacheKeys, Constants } = require('librechat-data-provider');
const {
  createSafeUser,
  getUserMCPAuthMap,
  askCallRules,
  isAskCall,
  isHITLEnabled,
  isReadCall,
  mapToolApprovalPolicy,
  readCallRules,
  toolWatchAsks,
  withCallRuleAllows,
  normalizeServerName,
  prepareMCPAuthorizationMutation,
  MCPAuthenticationRejectedError,
  MCPAuthenticationRefreshError,
  OpenIDReauthRequiredError,
} = require('@librechat/api');
const { getMCPManager, getMCPServersRegistry, getFlowStateManager } = require('~/config');
const { getServerConnectionStatus, resolveConfigServers } = require('~/server/services/MCP');
const { reinitMCPServer } = require('~/server/services/Tools/mcp');
const { invalidateCachedTools } = require('~/server/services/Config');
const {
  clearMCPAuthorizationFenceRetry,
  persistMCPAuthorizationFenceRetry,
} = require('~/server/services/MCPAuthorizationFenceRetry');
const { getGraphApiToken } = require('~/server/services/GraphTokenService');
const { exchangeOboToken } = require('~/server/services/OboTokenService');
const { createOboTrustChecker } = require('~/server/services/OboPolicyService');
const { getLogStores } = require('~/cache');
const db = require('~/models');

const CONNECT_TIMEOUT_MS = 20_000;

const REASONS = Object.freeze({
  needs_sign_in: 'Sign in to this connector first.',
  not_connected: 'The connector could not be reached.',
  not_configured: 'The connector needs settings that are not filled in.',
  tool_not_free: 'That tool asks first, or is not allowed, so it is not run as a check.',
  unknown_tool: 'The connector has no tool with that name.',
  call_failed: 'The tool answered with an error.',
  timeout: 'The tool did not answer in time.',
});

/**
 * What `endpoints.agents.toolApproval` does with a tool of this server, asked of the SDK's own policy hook with the name the
 * agent sees. Without an enabled policy nothing is known to run freely, so nothing does. A tool the policy lists in `readCalls` is free only
 * for a call whose `args` are one of its reads, so it asks when asked about without arguments; a tool it lists in `askCalls` is free
 * unless `args` match one of its rules, and asks when asked about without arguments, which no rule can be evaluated on. A rule that
 * asks or refuses also covers a renamed tool, and a tool nobody has looked at since its connector changed asks, as in a chat.
 * @returns {(tool: string, args?: unknown) => Promise<'allow' | 'ask' | 'deny'>}
 */
function approvalOf(policy, server) {
  if (!isHITLEnabled(policy)) {
    return async () => 'ask';
  }
  const ruled = withCallRuleAllows(policy);
  const suffix = `${Constants.mcp_delimiter}${normalizeServerName(server)}`;
  return async (tool, args) => {
    const toolName = `${tool}${suffix}`;
    /** Mapped per name: an entry that matches by the words of the name is one the SDK cannot see by itself. */
    const hook = createToolPolicyHook(mapToolApprovalPolicy(ruled, toolName) ?? {});
    const { decision } = await hook({ toolName });
    if (decision !== 'allow') {
      return decision;
    }
    if (toolWatchAsks(policy, toolName)) {
      return 'ask';
    }
    const reads = readCallRules(policy, toolName);
    const asks = askCallRules(policy, toolName);
    return (reads.length > 0 && !isReadCall(reads, args)) ||
      (asks.length > 0 && isAskCall(asks, args))
      ? 'ask'
      : decision;
  };
}

/**
 * Why one call of this connector would ask for approval by its arguments, or null when it would not: `'notARead'` for a call of a tool the
 * policy lists in `readCalls` that is not one of its reads, `'listedAsk'` for a call of a tool it lists in `askCalls` that matches one of
 * its rules. A caller that cannot show an approval card (a connected machine's relay) refuses such a call: for it an `ask` would pass.
 * @returns {(tool: string, args?: unknown) => 'notARead' | 'listedAsk' | null}
 */
function askedByArguments(policy, server) {
  const suffix = `${Constants.mcp_delimiter}${normalizeServerName(server)}`;
  return (tool, args) => {
    const reads = readCallRules(policy, `${tool}${suffix}`);
    if (reads.length > 0 && !isReadCall(reads, args)) {
      return 'notARead';
    }
    const asks = askCallRules(policy, `${tool}${suffix}`);
    return asks.length > 0 && isAskCall(asks, args) ? 'listedAsk' : null;
  };
}

/** The status context `routes/mcp.js` builds for `getServerConnectionStatus`. */
function statusContext(user, server, serverConfig) {
  let authMap;
  let allowlists;
  const hasVars =
    serverConfig?.customUserVars != null &&
    typeof serverConfig.customUserVars === 'object' &&
    Object.keys(serverConfig.customUserVars).length > 0;
  return {
    user: createSafeUser(user),
    loadUserMCPAuthMap: () => {
      if (!hasVars) {
        return Promise.resolve(undefined);
      }
      authMap ??= getUserMCPAuthMap({
        userId: user.id,
        servers: [server],
        findPluginAuthsByKeys: db.findPluginAuthsByKeys,
      });
      return authMap;
    },
    loadMCPAllowlists: () => {
      allowlists ??= getMCPServersRegistry().resolveAllowlists({
        userId: user.id,
        role: user.role,
      });
      return allowlists;
    },
  };
}

const isSignInError = (error) =>
  error instanceof MCPAuthenticationRejectedError ||
  error instanceof MCPAuthenticationRefreshError ||
  error instanceof OpenIDReauthRequiredError;

const awaitsSignIn = (status) =>
  status.requiresOAuth === true && status.authorizationState !== 'authorized';

/**
 * The person's connection to the server as the head's status says it (`getServerConnectionStatus`). Connects to nothing.
 */
async function statusOf({ req, server, setup }) {
  const { mcpConfig, appConnections, userConnections, oauthServers } = setup;
  const config = mcpConfig[server];
  return getServerConnectionStatus(
    req.user.id,
    server,
    config,
    appConnections,
    userConnections,
    oauthServers,
    statusContext(req.user, server, config),
  );
}

/**
 * Whether the person has to sign in to the server, or fill something in, before it answers them. Connects to nothing.
 */
async function needsSignIn({ req, server, setup }) {
  const status = await statusOf({ req, server, setup });
  return status.configurationState === 'needs_configuration' || awaitsSignIn(status);
}

/**
 * The person's connection to the server and its tool list, by the head's own logic. Never throws.
 * @returns {Promise<{ state: 'connected', tools: object[] } | { state: 'needs_sign_in' | 'error', code: string, reason: string }>}
 */
async function connect({ req, server, setup }) {
  const { mcpConfig, appConnections, userConnections, oauthServers } = setup;
  const config = mcpConfig[server];
  const user = req.user;
  let status;
  try {
    status = await getServerConnectionStatus(
      user.id,
      server,
      config,
      appConnections,
      userConnections,
      oauthServers,
      statusContext(user, server, config),
    );
  } catch (error) {
    logger.warn(`[tenant/connectors/check] status of ${server} failed: ${error?.name ?? 'Error'}`);
    return { state: 'error', code: 'not_connected', reason: REASONS.not_connected };
  }
  if (status.configurationState === 'needs_configuration') {
    return { state: 'error', code: 'not_connected', reason: REASONS.not_configured };
  }
  const signInNeeded = {
    state: 'needs_sign_in',
    code: 'needs_sign_in',
    reason: REASONS.needs_sign_in,
  };
  if (awaitsSignIn(status)) {
    return signInNeeded;
  }
  try {
    const registry = getMCPServersRegistry();
    const configServers = await resolveConfigServers(req);
    const serverConfig = await registry.getServerConfig(server, user.id, configServers);
    const userMCPAuthMap =
      serverConfig?.customUserVars != null && typeof serverConfig.customUserVars === 'object'
        ? await getUserMCPAuthMap({
            userId: user.id,
            servers: [server],
            findPluginAuthsByKeys: db.findPluginAuthsByKeys,
          })
        : undefined;
    const result = await reinitMCPServer({
      user: createSafeUser(user),
      serverName: server,
      serverConfig,
      configServers,
      userMCPAuthMap,
      returnOnOAuth: true,
      signal: AbortSignal.timeout(CONNECT_TIMEOUT_MS),
      recoveryPolicy: req.config?.mcpSettings?.catalogRecovery,
    });
    if (result == null) {
      return { state: 'error', code: 'not_connected', reason: REASONS.not_connected };
    }
    if (result.oauthRequired === true) {
      return signInNeeded;
    }
    if (result.failureReason === 'missing_custom_user_vars') {
      return { state: 'error', code: 'not_connected', reason: REASONS.not_configured };
    }
    if (result.success !== true || !Array.isArray(result.tools)) {
      return { state: 'error', code: 'not_connected', reason: REASONS.not_connected };
    }
    return { state: 'connected', tools: result.tools };
  } catch (error) {
    logger.warn(
      `[tenant/connectors/check] connecting to ${server} failed: ${error?.name ?? 'Error'}`,
    );
    return isSignInError(error)
      ? signInNeeded
      : { state: 'error', code: 'not_connected', reason: REASONS.not_connected };
  }
}

/** Rejects when the signal fires, so a call that ignores its signal is still cut at the deadline. */
function untilAborted(signal) {
  return new Promise((_resolve, reject) => {
    const abort = () => reject(Object.assign(new Error('timeout'), { name: 'TimeoutError' }));
    if (signal.aborted) {
      abort();
    } else {
      signal.addEventListener('abort', abort, { once: true });
    }
  });
}

/**
 * One call, as the person, through the head's own `callTool`. Answers the tool's raw MCP result (`{ content, isError, ... }`, before the
 * head formats it for a model), or throws: whatever `callTool` throws, or a `TimeoutError` when `signal` fires first.
 * @param {{ req: { user: object, config?: object }, server: string, config: object, tool: string, args: object, signal: AbortSignal,
 *   agentId?: string }} call `agentId`: the agent the call is made as, which a service scoped by voice reads its voice from
 * @returns {Promise<object | null>}
 */
async function invokeTool({ req, server, config, tool, args, signal, agentId }) {
  const user = req.user;
  const mcpManager = getMCPManager();
  let raw = null;
  const customUserVars =
    config?.customUserVars != null && typeof config.customUserVars === 'object'
      ? (
          await getUserMCPAuthMap({
            userId: user.id,
            servers: [server],
            findPluginAuthsByKeys: db.findPluginAuthsByKeys,
          })
        )?.[`${Constants.mcp_prefix}${server}`]
      : undefined;
  await Promise.race([
    mcpManager.callTool({
      user: createSafeUser(user),
      serverName: server,
      serverConfig: config,
      toolName: tool,
      provider: 'anthropic',
      toolArguments: args,
      agentId,
      options: { signal },
      customUserVars,
      flowManager: getFlowStateManager(getLogStores(CacheKeys.FLOWS)),
      tokenMethods: {
        findToken: db.findToken,
        createToken: db.createToken,
        updateToken: db.updateToken,
        deleteTokens: db.deleteTokens,
      },
      onOAuthCredentialsChanging: (scope) =>
        prepareMCPAuthorizationMutation(scope, {
          invalidateRecoveryGeneration: invalidateCachedTools,
          persistPublicationRetry: persistMCPAuthorizationFenceRetry,
          clearPublicationRetry: clearMCPAuthorizationFenceRetry,
          clearLocalRecovery: (userId, changedServer) =>
            mcpManager.clearCatalogRecoveryState?.(userId, changedServer),
          retryDelaysMs: req.config?.mcpSettings?.catalogRecovery?.authorizationFenceRetryMs,
          attemptTimeoutMs: req.config?.mcpSettings?.catalogRecovery?.authorizationFenceTimeoutMs,
        }),
      graphTokenResolver: getGraphApiToken,
      oboTokenResolver: exchangeOboToken,
      oboTrustChecker: createOboTrustChecker(),
      resultObserver: (result) => {
        raw = result;
      },
    }),
    untilAborted(signal),
  ]);
  return raw;
}

module.exports = {
  REASONS,
  CONNECT_TIMEOUT_MS,
  approvalOf,
  askedByArguments,
  connect,
  needsSignIn,
  statusOf,
  invokeTool,
  isSignInError,
};
