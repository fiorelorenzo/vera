const mongoose = require('mongoose');
const { installationWork } = require('@librechat/data-schemas');
const express = require('express');
const { createProjectHandlers } = require('@librechat/api');
const { configMiddleware, requireJwtAuth } = require('~/server/middleware');
const { overrideRefusal } = require('~/server/services/tenantModel');
const { ownProjectVoice } = require('~/server/services/ownAgentDoors');
const { githubCall } = require('~/server/services/tenantGithubCalls');
const { forgetProjectPages } = require('~/server/services/projectPages');
const db = require('~/models');

const router = express.Router();

/**
 * TENANT-ONLY: with a deleted project go its pages and what the code reader kept of its repositories. Both are told after, never
 * waited for.
 */
function dropWhatItKept(req, res, next) {
  res.on('finish', () => {
    if (res.statusCode === 200) {
      void forgetProjectPages(req.user, req.params.projectId);
      void githubCall(req.user, 'POST', '/v1/repositories/gone', { project: req.params.projectId });
    }
  });
  next();
}
/** TENANT-ONLY: the names of those who changed a team's instructions, read as the installation's directory, never an address. */
const namesOf = async (userIds) => {
  const ids = userIds.filter((id) => mongoose.isValidObjectId(id));
  const users = ids.length
    ? await installationWork('directory', () =>
        db.findUsers({ _id: { $in: ids } }, 'name username'),
      )
    : [];
  return new Map(
    users.map((user) => [
      String(user._id),
      [user.name, user.username].find((value) => value?.trim() && !value.includes('@')) ?? '',
    ]),
  );
};

const handlers = createProjectHandlers(
  {
    listChatProjects: db.listChatProjects,
    markChatProjectSeen: db.markChatProjectSeen,
    createChatProject: db.createChatProject,
    getChatProject: db.getChatProject,
    updateChatProject: db.updateChatProject,
    deleteChatProject: db.deleteChatProject,
    assignConversationToProject: db.assignConversationToProject,
    addChatProjectFile: db.addChatProjectFile,
    removeChatProjectFile: db.removeChatProjectFile,
    getProjectFiles: db.getProjectFiles,
    getAvailableProjectFiles: db.getAvailableProjectFiles,
    editSharedInstructions: db.editSharedInstructions,
    getInstructionHistory: db.getInstructionHistory,
    clearInstructionHistory: db.clearInstructionHistory,
    namesOf,
  },
  /** TENANT-ONLY: a project's default model is refused unless the person's role lists it. */
  { checkModelOverride: (req, ref) => overrideRefusal(req.user, ref, req) },
);
router.use(requireJwtAuth);
router.get('/', handlers.listProjects);
router.post('/', configMiddleware, ownProjectVoice, handlers.createProject);
router.put('/conversations/:conversationId', handlers.assignConversationToProject);
router.get('/:projectId/files/available', handlers.listAvailableProjectFiles);
router.get('/:projectId/files', handlers.listProjectFiles);
router.post('/:projectId/files', configMiddleware, handlers.addProjectFile);
router.delete('/:projectId/files/:fileId', handlers.removeProjectFile);
router.get('/:projectId', handlers.getProject);
router.post('/:projectId/seen', handlers.markProjectSeen);
router.put('/:projectId/instructions', configMiddleware, handlers.editInstructions);
router.get('/:projectId/instructions/history', handlers.instructionHistory);
router.delete('/:projectId/instructions/history', handlers.clearInstructionHistory);
router.patch('/:projectId', configMiddleware, ownProjectVoice, handlers.updateProject);
router.delete('/:projectId', dropWhatItKept, handlers.deleteProject);

module.exports = router;
