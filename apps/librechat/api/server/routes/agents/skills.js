const express = require('express');
const { createSkillManagementHandlers, mapAgentManagementError } = require('@librechat/api');
const { createFileLimiters } = require('~/server/middleware/limiters/uploadLimiters');
const { maybeRunGitHubSkillSyncForRequest } = require('~/server/services/Skills/sync');
const { checkBan, configMiddleware, requireTermsAcceptance } = require('~/server/middleware');
const { hasCapability } = require('~/server/middleware/roles/capabilities');
const { checkPermission } = require('~/server/services/PermissionService');
const { getSkillsHandlers } = require('~/server/services/Skills/handlers');
const library = require('~/server/services/Skills/library');
const {
  getSkillDbMethods,
  getSkillManagementFileSaver,
} = require('~/server/services/Endpoints/agents/skillDeps');
const { getRoleByName } = require('~/models');
const {
  canUseLearnedSkills,
  canCreateSkills,
  ownsPersonalSkill,
  tenantActive,
} = require('~/server/services/tenantAccess');
const { requireAgentManagementAuth } = require('./middleware');

const router = express.Router();
const { fileUploadIpLimiter, fileUploadUserLimiter } = createFileLimiters();
const handlers = createSkillManagementHandlers({
  beforeList: maybeRunGitHubSkillSyncForRequest,
  fileWriteLimiters: [fileUploadIpLimiter, fileUploadUserLimiter],
  handlers: getSkillsHandlers(),
  getSkillById: getSkillDbMethods().getSkillById,
  canUseLearnedSkills,
  personalSkillsOnly: tenantActive,
  ownsPersonalSkill,
  // TENANT-ONLY (LOR-920): once a person's database skills are copied into their library they are not read or written here.
  personalSkillsCopied: library.copyComplete,
  canCreateSkills,
  getRoleByName,
  checkPermission,
  hasCapability,
  saveFile: getSkillManagementFileSaver(),
});
router.use(requireAgentManagementAuth, requireTermsAcceptance, checkBan, configMiddleware);
router.get('/', handlers.list);
router.post('/', handlers.create);
router.get('/:id', handlers.get);
router.patch('/:id', handlers.update);
router.delete('/:id', handlers.delete);
router.get('/:id/files', handlers.listFiles);
router.get('/:id/files/*relativePath', handlers.getFile);
router.put('/:id/files/*relativePath', handlers.updateFile);
router.delete('/:id/files/*relativePath', handlers.deleteFile);
router.use((_req, res) => {
  const { status, body } = mapAgentManagementError('not_found');
  body.error.message = 'Skill or file not found';
  return res.status(status).json(body);
});
module.exports = router;
