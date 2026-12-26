/**
 * TENANT-ONLY. Never goes upstream: see docs/develop/head/new-chat.md ("Initiative").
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
    if (process.env.TENANT_ESCALATION_ENABLED !== 'true') {
      return [];
    }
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
      .map((item) => ({ ref: item.slug, artifact: true }));
  },
};

/**
 * The refs of what asks the person now; a source that cannot be read adds none.
 * @returns {Promise<Array<{ ref: string, artifact?: true }>>}
 */
async function askedRefs(person) {
  const found = await Promise.all(
    Object.entries(SOURCES).map(([name, read]) =>
      read(person).catch((error) => {
        logger.debug(`[initiative] what already asks could not be read (${name}: ${error?.name})`);
        return [];
      }),
    ),
  );
  return found.flat().map((entry) => (typeof entry === 'string' ? { ref: entry } : entry));
}

const escaped = (value) => value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
/** `value` standing whole in a text: `LOR-1` is not in `LOR-12`. */
const whole = (value) => new RegExp(`(?<![\\w-])${escaped(value)}(?![\\w-])`, 'i');
/** An artifact's slug is a plain word: only its own address names it in a text. */
const addressOf = (slug) => new RegExp(`/artifacts/${escaped(slug)}(?![\\w-])`, 'i');

/** An id that names an item to its own tracker only: a UUID, or a bare number. */
const OPAQUE = /^(?:[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}|\d+)$/i;

/**
 * How a source and a text are told to name what asks the person.
 * @param {Array<{ ref: string, artifact?: true }>} asked
 */
function matcherOf(asked) {
  const matcher = {
    /**
     * Whether a matter on these sources is what already asks: one names it, and every other is the same tracker item's id, as a
     * notification or a comment gives it.
     */
    covers: (sources) =>
      sources.some((source) => matcher.rests(source)) &&
      sources.every(
        (source) => matcher.rests(source) || (source.kind === 'tracker' && OPAQUE.test(source.ref)),
      ),
    /** A ref as it stands, or as a whole part of an address or id; an artifact by its id or its address alone. */
    rests({ kind, ref }) {
      const value = String(ref).toLowerCase();
      return asked.some((entry) => {
        const one = entry.ref.toLowerCase();
        if (entry.artifact) {
          return (value === one && kind !== 'tracker') || addressOf(one).test(value);
        }
        return (
          value === one || value.split(/[\s/?#]+/).includes(one) || value.startsWith(`${one}/`)
        );
      });
    },
    named(text) {
      return asked
        .filter((entry) => (entry.artifact ? addressOf : whole)(entry.ref).test(text))
        .map((entry) => entry.ref);
    },
  };
  return matcher;
}

module.exports = { askedRefs, matcherOf };
