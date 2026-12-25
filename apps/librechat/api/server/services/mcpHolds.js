const { logger } = require('@librechat/data-schemas');
const { getMCPTurnHold, holdMCPServer, releaseMCPServer } = require('@librechat/api');
const {
  lastToolLists,
  getMCPToolsCacheGeneration,
  whileMCPToolsCacheGeneration,
} = require('~/server/services/Config');

/** TENANT-ONLY (LOR-1704): the person's credential generation for a server, read before an attempt; undefined when it cannot be. */
async function readAttemptGeneration(userId, serverName) {
  try {
    return await getMCPToolsCacheGeneration?.({ userId, serverName });
  } catch (error) {
    logger.warn(`[MCP] Could not read the credential generation of ${serverName}`, error);
    return undefined;
  }
}

/** The hold on a server (`mcp/holds.ts`). Anything that cannot be read is a server not held. */
async function readServerHold({ userId, serverName, serverConfig, capabilityProfile }) {
  try {
    const generation = await getMCPToolsCacheGeneration?.({ userId, serverName });
    return await getMCPTurnHold(
      { userId, serverName, serverConfig, capabilityProfile, generation },
      lastToolLists,
    );
  } catch (error) {
    logger.warn(`[MCP] Could not tell whether ${serverName} is held`, error);
    return undefined;
  }
}

/**
 * TENANT-ONLY (LOR-1704): what an attempt on a server says of it, kept for the person's next message: one that gave no tools or asked
 * for a sign-in holds no message up again until it is due or the person signs in. An attempt that says nothing of the server
 * (deferred to the request, missing the person's own values), or one a sign-in or reconnect overtook, notes nothing.
 * @param {string | undefined} params.generation `readAttemptGeneration` from before the attempt.
 * @returns {Promise<boolean>} whether the attempt left a note.
 */
async function noteServerAttempt({
  userId,
  serverName,
  serverConfig,
  capabilityProfile,
  generation,
  result,
  askedSignIn,
  recoveryPolicy,
}) {
  if (result?.connectionDeferred || result?.missingUserVars) {
    return false;
  }
  try {
    if (result?.availableTools && !result.oauthRequired) {
      await releaseMCPServer(userId, serverName, lastToolLists);
      return false;
    }
    if ((await getMCPToolsCacheGeneration?.({ userId, serverName })) !== generation) {
      return false;
    }
    await holdMCPServer(
      { userId, serverName, serverConfig, capabilityProfile, generation },
      {
        availableTools: result?.availableTools ?? null,
        needsSignIn: result?.oauthRequired === true || askedSignIn === true,
      },
      recoveryPolicy,
      lastToolLists,
      (write) =>
        whileMCPToolsCacheGeneration(
          { userId, serverName, publicationGeneration: generation },
          write,
        ),
    );
    return true;
  } catch (error) {
    logger.warn(`[MCP] Could not note the attempt on ${serverName}`, error);
    return false;
  }
}

module.exports = { readAttemptGeneration, readServerHold, noteServerAttempt };
