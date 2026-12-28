const express = require('express');
const { logger } = require('@librechat/data-schemas');
const {
  createMessageFilterPii,
  getPreinspectedPrivateText,
  reportLocatorTraversalFailure,
  generateCheckAccess,
  skipAgentCheck,
  createChatResumeContext,
  GenerationJobManager,
  getSafeErrorMetadata,
  validateChatMessageIds,
} = require('@librechat/api');
const { PermissionTypes, Permissions, PermissionBits } = require('librechat-data-provider');
const {
  moderateText,
  // validateModel,
  validateConvoAccess,
  buildEndpointOption,
  canAccessAgentFromBody,
} = require('~/server/middleware');
const { initializeClient } = require('~/server/services/Endpoints/agents');
const guardSubagentThreadTurn = require('~/server/middleware/validate/subagentThreadTurn');
const AgentController = require('~/server/controllers/agents/request');
const ResumeController = require('~/server/controllers/agents/resume');
const addTitle = require('~/server/services/Endpoints/agents/title');
const { tenantVoiceGate } = require('~/server/services/tenantVoices');
const { ownAgentGate } = require('~/server/services/ownAgentDoors');
const { outsiderTurn } = require('~/server/services/outsiderTurn');
const { isPerson } = require('~/server/services/guestRole');
const { rememberLocale } = require('~/server/services/initiative/timezone');
const { getFiles, getRoleByName } = require('~/models');

const router = express.Router();

const checkAgentAccess = generateCheckAccess({
  permissionType: PermissionTypes.AGENTS,
  permissions: [Permissions.USE],
  skipCheck: skipAgentCheck,
  getRoleByName,
});
const checkAgentResourceAccess = canAccessAgentFromBody({
  requiredPermission: PermissionBits.VIEW,
});

const restoreResumeContext = createChatResumeContext({
  jobs: GenerationJobManager,
  onError: (error) =>
    logger.warn('[agents/chat] Failed to restore resume context', getSafeErrorMetadata(error)),
});

router.use(validateChatMessageIds);
router.use(restoreResumeContext);
/** TENANT-ONLY: the body of somebody only in a team is rebuilt before anything else reads it (`services/outsiderTurn.js`). */
router.use(outsiderTurn);
router.use(
  createMessageFilterPii({
    onTraversalFailure: reportLocatorTraversalFailure,
    getConfig: (req) => req.config?.messageFilter?.pii,
    getFilters: (req) => req.config?.filters,
    getPreinspectedText: getPreinspectedPrivateText,
    getFiles,
  }),
);
router.use(moderateText);
/**
 * TENANT-ONLY: somebody only in a team holds no permission, stored agent or voice; `outsiderTurn` has left them their own agent alone,
 * so the three gates below, which judge those, do not apply.
 */
/* The wrapper keeps the gate's name, by which a spec reads the order of this router. */
const unlessOutsider = (gate) =>
  Object.defineProperty(
    (req, res, next) => (isPerson(req.user) ? next() : gate(req, res, next)),
    'name',
    { value: gate.name },
  );
router.use(unlessOutsider(checkAgentAccess));
/** TENANT-ONLY: an agent of a person's own that the asker does not have is refused before it is looked up. */
router.use(ownAgentGate);
router.use(unlessOutsider(checkAgentResourceAccess));
/** TENANT-ONLY: a voice the person's role does not allow is refused before anything runs. */
router.use(unlessOutsider(tenantVoiceGate));
router.use(validateConvoAccess);
router.use(guardSubagentThreadTurn);
router.use(buildEndpointOption);
/** TENANT-ONLY: the person's time zone and language, for the start of their day and what is written for them. */
router.use(rememberLocale);

const controller = async (req, res, next) => {
  await AgentController(req, res, next, initializeClient, addTitle);
};

const resumeController = async (req, res, next) => {
  await ResumeController(req, res, next, initializeClient, addTitle);
};

/**
 * @route POST /resume
 * @desc Resume a generation paused for human-in-the-loop review (tool approval or
 *       ask-user answer). Shares this router's middleware so the agent/endpoint are
 *       reconstructed from the request exactly like a normal turn. Declared before
 *       `/:endpoint` so it is not captured as an ephemeral endpoint name.
 * @access Private
 * @returns {void}
 */
router.post('/resume', resumeController);

/**
 * @route POST / (regular endpoint)
 * @desc Chat with an assistant
 * @access Public
 * @param {express.Request} req - The request object, containing the request data.
 * @param {express.Response} res - The response object, used to send back a response.
 * @returns {void}
 */
router.post('/', controller);

/**
 * @route POST /:endpoint (ephemeral agents)
 * @desc Chat with an assistant
 * @access Public
 * @param {express.Request} req - The request object, containing the request data.
 * @param {express.Response} res - The response object, used to send back a response.
 * @returns {void}
 */
router.post('/:endpoint', controller);

module.exports = router;
