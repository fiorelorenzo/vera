const { logger } = require('@librechat/data-schemas');
const { loadAgent: loadAgentFn } = require('@librechat/api');
const { isAgentsEndpoint, removeNullishValues, Constants } = require('librechat-data-provider');
const { getMCPServerTools } = require('~/server/services/Config');
const { getAccessibleMCPServers } = require('~/server/services/MCP');
const { asRun, isRefusal } = require('~/server/services/ownAgents');
const { isPerson } = require('~/server/services/guestRole');
const { outsiderTurnAgent } = require('~/server/services/outsiderTurn');
const db = require('~/models');

const loadAgent = (params) =>
  loadAgentFn(params, {
    getAgent: db.getAgentWithVersionCount,
    getMCPServerTools,
    getAccessibleMCPServers,
  });

const buildOptions = (req, endpoint, parsedBody, endpointType) => {
  const { spec, iconURL, agent_id, chatProjectId, ...model_parameters } = parsedBody;
  /** TENANT-ONLY: somebody only in a team runs their own agent, and no parameter of the request goes to its model. */
  if (isPerson(req.user)) {
    const agent = outsiderTurnAgent(req);
    agent.catch(() => {});
    return { endpoint, agent_id, endpointType, model_parameters: {}, agent };
  }
  const agentPromise = loadAgent({
    req,
    spec,
    agent_id: isAgentsEndpoint(endpoint) ? agent_id : Constants.EPHEMERAL_AGENT_ID,
    endpoint,
    model_parameters,
  })
    /** TENANT-ONLY: a person's own agent is compiled for this turn; any other agent passes untouched. */
    .then((agent) => asRun(req, agent))
    .catch((error) => {
      logger.error(
        `[/agents/:${agent_id}] Error retrieving agent during build options step`,
        error,
      );
      /* A refusal that says what to tell the person reaches them. */
      if (isRefusal(error)) {
        throw error;
      }
      return undefined;
    });
  /* Read later by the client's initialization, which hears the refusal then. */
  agentPromise.catch(() => {});

  /** @type {import('librechat-data-provider').TConversation | undefined} */
  const addedConvo = req.body?.addedConvo;

  return removeNullishValues({
    spec,
    iconURL,
    endpoint,
    agent_id,
    endpointType,
    chatProjectId,
    model_parameters,
    agent: agentPromise,
    addedConvo,
  });
};

module.exports = { buildOptions };
