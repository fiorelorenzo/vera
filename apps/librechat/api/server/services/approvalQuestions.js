/**
 * TENANT-ONLY. Never goes upstream: see docs/develop/write-approval-gate.md, "The sentence a call is asked with".
 *
 * The head's half of the questions of a pause: the sentences the installation's catalog holds (`toolApproval.questions`), the
 * connectors' own titles, what the browser guard read, and what tools already answered in this chat (the names behind ids). The
 * pure part is `packages/api/src/agents/hitl/question.ts`. It reads the store only, never a model.
 */
const { logger } = require('@librechat/data-schemas');
const { normalizeServerName } = require('librechat-data-provider');
const { describeQuestions, scriptRequests, whatWasRead } = require('@librechat/api');
const { branchOf } = require('~/server/services/textWriter');
const db = require('~/models');

/**
 * The questions of a pause by tool call id, or undefined for a pause that asks no approval. Never throws: a chat or a server
 * that cannot be read leaves the sentence with less in it, not the person without the question.
 * @param {object} params
 * @param {object} params.payload the interrupt's
 * @param {object} [params.appConfig] the request's
 * @param {string} params.language the person's (`personLanguage`)
 * @param {() => Promise<Record<string, { title?: string }>>} params.getServerConfigs
 * @param {(toolCallId: string) => object | undefined} params.guardAsk what the browser guard read of a call it asked about
 * @param {string} [params.userId]
 * @param {string} [params.conversationId]
 * @param {string[]} params.leaves the message the answer replies to, then that one's parent
 * @param {() => object[]} params.turn the messages of this turn that are not stored yet
 */
async function questionsFor({
  payload,
  appConfig,
  language,
  getServerConfigs,
  guardAsk,
  userId,
  conversationId,
  leaves,
  turn,
}) {
  if (payload?.type !== 'tool_approval') {
    return undefined;
  }
  const [configs, stored] = await Promise.all([
    getServerConfigs().catch((error) => {
      logger.warn(`[approvalQuestions] no server titles: ${error?.message ?? error}`);
      return {};
    }),
    db
      .getMessages(
        { conversationId, user: userId },
        'messageId parentMessageId isCreatedByUser text content',
      )
      .catch((error) => {
        logger.warn(`[approvalQuestions] the chat could not be read: ${error?.message ?? error}`);
        return [];
      }),
  ]);
  const policy = appConfig?.endpoints?.agents?.toolApproval;
  /** The client a tool's code calls, as the rules that read it name it (`wix.request`). */
  const clientOf = (toolName) =>
    [...(policy?.chat?.readCalls ?? []), ...(policy?.readCalls ?? [])]
      .filter((rule) => rule.tools.includes(toolName))
      .flatMap((rule) => rule.when ?? [])
      .find((condition) => condition.script != null)?.script.client;
  const titles = new Map(
    Object.entries(configs ?? {}).map(([name, config]) => [
      normalizeServerName(name),
      config.title,
    ]),
  );
  return describeQuestions(payload, {
    language,
    guardAsk,
    questions: policy?.questions,
    serverTitle: (server) => titles.get(server),
    scriptRequests: (toolName, code) => {
      const client = clientOf(toolName);
      return client == null ? null : scriptRequests(code, client);
    },
    reads: () =>
      whatWasRead([...branchOf(stored ?? [], leaves), ...turn()]).read.map(({ answer }) => answer),
  });
}

module.exports = { questionsFor };
