/**
 * TENANT-ONLY. Never goes upstream: see docs/servers/projects.md, "Writes to a shared project".
 *
 * A voice in a shared project may use the person's own memory and mail, and what it writes into a page is read by everyone the
 * project is shared with. So a write there stops on an approval card that shows the text; the same write in a project nobody else
 * reads runs as before. Registered as a tool-approval hook, so it can only tighten the policy, and a run with nobody to ask (a
 * scheduled chat) does not write.
 */
const mongoose = require('mongoose');
const { registerToolApprovalHook } = require('@librechat/api');
const { logger, isSharedChatProject } = require('@librechat/data-schemas');
const { APPROVAL_SHARED_PAGE } = require('librechat-data-provider');
const db = require('~/models');

/** The projects service's tools that put text where others read it: a page, a note, a proposed brief. */
const WRITES = '^(write_project_page|add_project_note|propose_brief_change)_mcp_projects$';

const ASK = {
  decision: 'ask',
  reason: APPROVAL_SHARED_PAGE,
  allowedDecisions: ['approve', 'reject'],
};

/** The project the call writes in: the chat's, else the one it names. */
function createHook({ userId, projectId, conversationId }) {
  return async (input) => {
    try {
      const filed =
        projectId ??
        (userId && conversationId
          ? (await db.getConvo(userId, conversationId))?.chatProjectId
          : undefined);
      const target = filed ?? input.toolInput?.project;
      return typeof target === 'string' && (await isSharedChatProject(mongoose, target)) ? ASK : {};
    } catch (error) {
      /** Not knowing who reads it is no reason to write unasked. */
      logger.error(`[projects] could not tell whether a project is shared: ${error.message}`);
      return ASK;
    }
  };
}

const registerProjectPageApproval = () => registerToolApprovalHook(createHook, { matcher: WRITES });

module.exports = { registerProjectPageApproval, createHook, WRITES };
