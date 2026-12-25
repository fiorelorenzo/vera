/**
 * TENANT-ONLY. Never goes upstream: see docs/head/new-chat.md ("Initiative").
 *
 * What already asks the person on their new chat screen or their Approvals page: the pending questions (a Vera Code question
 * names its card and its pull request), the chats paused on an approval, and their artifacts with a question unanswered. A round
 * reports no matter that rests only on these. Each is named by the refs a round's sources would give it.
 */
const { logger } = require('@librechat/data-schemas');

/** `https://github.com/o/r/pull/12`, also as `o/r#12`, the way a tool may name it. */
function refsOfLink(url) {
  const pull = /github\.com\/([^/]+\/[^/]+)\/pull\/(\d+)/.exec(url);
  return pull ? [url, `${pull[1]}#${pull[2]}`] : [url];
}

const SOURCES = {
  async questions(person) {
    const { listAsks } = require('~/server/services/TenantEscalationClient');
    const { body } = await listAsks(person);
    return (body?.asks ?? [])
      .filter((ask) => ask.status === 'pending' && ask.about)
      .flatMap((ask) => [
        ...(ask.about.card ? [ask.about.card] : []),
        ...(ask.about.links ?? []).flatMap((link) => (link.url ? refsOfLink(link.url) : [])),
      ]);
  },
  async approvals(person) {
    const { listWaitingChats } = require('~/server/services/approvalLedger');
    const chats = await listWaitingChats({ viewerId: person.id, tenantId: person.tenantId });
    return chats.map((chat) => chat.conversationId);
  },
  async artifacts(person) {
    const { listArtifacts } = require('~/server/services/publishedArtifacts');
    const { items } = await listArtifacts(person);
    return items
      .filter((item) => item.role === 'owner' && item.answered < item.total)
      .map((item) => item.slug);
  },
};

/** The refs of what asks the person now; a source that cannot be read adds none. */
async function askedRefs(person) {
  const found = await Promise.all(
    Object.entries(SOURCES).map(([name, read]) =>
      read(person).catch((error) => {
        logger.debug(`[initiative] what already asks could not be read (${name}: ${error?.name})`);
        return [];
      }),
    ),
  );
  return [...new Set(found.flat())];
}

module.exports = { askedRefs };
