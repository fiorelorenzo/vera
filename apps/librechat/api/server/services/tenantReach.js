/**
 * TENANT-ONLY. Never goes upstream: see docs/develop/fork.md.
 *
 * What a voice is told about the services its signed-in person reaches. A voice's instructions describe the
 * services the OWNER mounted on it, while the head offers the model only the connectors the person's role reaches
 * (`keepReachableMcpTools`, `tenantAccess.js`): asked "which tools can you use", the voice would otherwise describe
 * services the person cannot use. So, only when the person's reach removed a service this voice
 * mounts, the run gets a short system note naming the services the person does reach through it and saying the others
 * described in the instructions are not theirs. The voice's stored instructions are never touched, and a service their role
 * leaves out is never named: the note lists what is reached, by the title the voice's own tools carry.
 *
 * A service the person turned off for their first agent (`tenantVera.js`) is not reached either, and the note names it: the
 * choice is theirs. What their role left out is never named.
 *
 * Nothing here runs for the owner, or for a person who loses nothing and turned nothing off.
 */
const { canReachConnector } = require('./tenantAccess');
const { offServers, requestServerLists } = require('./tenantVera');
const { mountedServers } = require('./mcpToolHold');

/**
 * The note for one person, or null when there is nothing to say.
 * @param {object} params
 * @param {{ email?: string } | null | undefined} params.user the verified session's user
 * @param {ReadonlyArray<unknown> | undefined} params.tools the voice's mounted tool keys
 * @param {{ names: string[], aliases: Map<string, string> }} params.servers what the keys are split against
 * @param {(serverName: string) => string} [params.titleOf] the name the voice's tools carry for a server
 * @param {Set<string>} [params.off] the services the person turned off for this agent (`offServers`)
 * @returns {string | null}
 */
function reachNote({ user, tools, servers, titleOf = (serverName) => serverName, off }) {
  const mounted = mountedServers({ tools, servers });
  const held = mounted.filter((serverName) => canReachConnector(user, serverName));
  const reached = off ? held.filter((serverName) => !off.has(serverName)) : held;
  if (reached.length === mounted.length) {
    return null;
  }
  const names = [...new Set(reached.map(titleOf))];
  const scope =
    names.length > 0
      ? `Through this agent this person reaches only these services: ${names.join(', ')}.`
      : 'Through this agent this person reaches none of the services mounted on it.';
  return [
    `Reach of this person: ${scope}`,
    'Every other service described in your instructions is not available to this person: do not offer it, describe it as theirs, or promise anything that needs it.',
    'If they ask what you can do or which tools you have, answer from this note, not from the instructions.',
    ...(reached.length < held.length
      ? [
          `They turned these off for you on the Agents page, where they can turn them back on: ${[
            ...new Set(held.filter((serverName) => off.has(serverName)).map(titleOf)),
          ].join(', ')}.`,
        ]
      : []),
  ].join(' ');
}

/**
 * Appends the note to `config.additional_instructions` (never to `instructions`, which stay the voice's own). `config` is
 * the initialized agent of this turn, a per-run copy.
 * @param {object} params
 * @param {import('express').Request} params.req
 * @param {{ tools?: unknown[] }} params.agent the stored agent the run starts from
 * @param {{ additional_instructions?: string }} params.config
 */
async function addReachNote({ req, agent, config }) {
  if (!Array.isArray(agent?.tools) || agent.tools.length === 0) {
    return;
  }
  const { resolveAllMcpConfigs } = require('./MCP');
  const servers = await requestServerLists(req, config.accessibleMcpServerNames);
  const configs =
    (await resolveAllMcpConfigs(req.user?.id, { id: req.user?.id, role: req.user?.role })) ?? {};
  const note = reachNote({
    user: req.user,
    tools: agent.tools,
    servers,
    titleOf: (serverName) => configs[serverName]?.title || serverName,
    off: offServers(req.user, req.config?.modelSpecs, agent.id),
  });
  if (note != null) {
    config.additional_instructions = [config.additional_instructions ?? '', note]
      .filter(Boolean)
      .join('\n\n');
  }
}

module.exports = { reachNote, addReachNote };
