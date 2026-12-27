/**
 * TENANT-ONLY. The read of a conversation whose newest answer is unfinished says when the question it
 * waited on is gone (LOR-1611, `packages/api/src/stream/lostQuestion.ts`).
 */
const { closeLostQuestion, GenerationJobManager } = require('@librechat/api');
const { getAppConfig } = require('~/server/services/Config');

async function markLostQuestion(req, conversationId, messages) {
  const last = messages[messages.length - 1];
  if (last == null || last.unfinished !== true || last.isCreatedByUser === true) {
    return messages;
  }
  return closeLostQuestion({
    userId: req.user.id,
    conversationId,
    messages,
    checkpointer: async () =>
      (
        await getAppConfig({
          role: req.user.role,
          userId: req.user.id,
          tenantId: req.user.tenantId,
        })
      )?.endpoints?.agents?.checkpointer,
    hasJob: async (streamId) => (await GenerationJobManager.getJob(streamId)) != null,
  });
}

module.exports = { markLostQuestion };
