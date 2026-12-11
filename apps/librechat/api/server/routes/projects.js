const express = require('express');
const { createProjectHandlers } = require('@librechat/api');
const { configMiddleware, requireJwtAuth } = require('~/server/middleware');
const { overrideRefusal } = require('~/server/services/tenantModel');
const db = require('~/models');

const router = express.Router();
const handlers = createProjectHandlers(
  {
    listChatProjects: db.listChatProjects,
    createChatProject: db.createChatProject,
    getChatProject: db.getChatProject,
    updateChatProject: db.updateChatProject,
    deleteChatProject: db.deleteChatProject,
    assignConversationToProject: db.assignConversationToProject,
    addChatProjectFile: db.addChatProjectFile,
    removeChatProjectFile: db.removeChatProjectFile,
    getProjectFiles: db.getProjectFiles,
    getAvailableProjectFiles: db.getAvailableProjectFiles,
  },
  /** TENANT-ONLY (LOR-703): a project's default model is refused unless the person's role lists it. */
  { checkModelOverride: (req, ref) => overrideRefusal(req.user, ref, req) },
);
router.use(requireJwtAuth);
router.get('/', handlers.listProjects);
router.post('/', configMiddleware, handlers.createProject);
router.put('/conversations/:conversationId', handlers.assignConversationToProject);
router.get('/:projectId/files/available', handlers.listAvailableProjectFiles);
router.get('/:projectId/files', handlers.listProjectFiles);
router.post('/:projectId/files', configMiddleware, handlers.addProjectFile);
router.delete('/:projectId/files/:fileId', handlers.removeProjectFile);
router.get('/:projectId', handlers.getProject);
router.patch('/:projectId', configMiddleware, handlers.updateProject);
router.delete('/:projectId', handlers.deleteProject);

module.exports = router;
