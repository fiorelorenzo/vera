/**
 * TENANT-ONLY. Never goes upstream: see docs/develop/servers/projects.md, "Writes to a shared project".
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

/** The projects service's tools that put text where others read it: a page, a note, a proposed brief. */
const WRITES = '^(write_project_page|add_project_note|propose_brief_change)_mcp_projects$';

const ASK = {
  decision: 'ask',
  reason: APPROVAL_SHARED_PAGE,
  allowedDecisions: ['approve', 'reject'],
};

/**
 * Asks when any project the call may write in is shared: the run's, the one the stored chat is filed in and the one the call names.
 * One of them being private says nothing of the others (a chat moved a moment ago, a run that named its own).
 */
function createHook({ userId, projectId, conversationId }) {
  return async (input) => {
    try {
      /** Loaded at the first call: the models open the database layer, which a module that only registers the hook must not. */
      const db = require('~/models');
      const filed =
        userId && conversationId
          ? (await db.getConvo(userId, conversationId))?.chatProjectId
          : undefined;
      const targets = new Set(
        [projectId, filed, input.toolInput?.project].filter((id) => typeof id === 'string'),
      );
      for (const target of targets) {
        if (await isSharedChatProject(mongoose, target)) {
          return ASK;
        }
      }
      return {};
    } catch (error) {
      /** Not knowing who reads it is no reason to write unasked. */
      logger.error(`[projects] could not tell whether a project is shared: ${error.message}`);
      return ASK;
    }
  };
}

const registerProjectPageApproval = () => registerToolApprovalHook(createHook, { matcher: WRITES });

module.exports = { registerProjectPageApproval, createHook, WRITES };
