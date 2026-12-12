const crypto = require('crypto');
const { logger } = require('@librechat/data-schemas');
const { identityHeaders } = require('./tenantIdentity');
const { SLUG, readManifest } = require('./publishedArtifacts');

/**
 * Product patch: the answers a person gives to an artifact's questions (LOR-728, docs/head/artifacts.md, "The artifacts page").
 *
 * The artifacts service is the one writer of an artifact: it validates each answer against its question, files it in the
 * manifest and says when the last one is in (`POST /artifacts/<slug>/answers`). This module calls it as the signed-in person
 * (the service's bearer and, with several users, their signed identity, so another person's artifact is "not found"), and
 * then, when the answers are complete and the artifact names the conversation it was published from, posts them there as the
 * assistant, in process (`postNote` of `routes/tenant.js`). The post is made exactly once: its message id is derived from the
 * artifact (its slug and the time it was published), the conversation writes a message of a given id once, and the service
 * records that the post was made (`POST /artifacts/<slug>/posted`, idempotent), after which nothing is owed. A post that
 * cannot be made (the conversation is gone, the head is busy) never undoes the answers: the page is told, and offers the
 * same words as a prompt the person sends with one tap.
 */

const SERVICE_TIMEOUT_MS = 5000;
const LOCALES = ['en', 'it'];

/** The words of the message the answers are posted as, in the person's language (the head has no server-side catalog). */
const WORDS = {
  en: {
    from: 'Artifacts',
    header: (title, slug) => `Answers to "${title}" (artifact ${slug}):`,
    skipped: '(optional, skipped)',
  },
  it: {
    from: 'Artefatti',
    header: (title, slug) => `Risposte a "${title}" (artefatto ${slug}):`,
    skipped: '(facoltativa, saltata)',
  },
};

/** `'it'` or `'en'`: the language of the page that asked, anything else being English. */
const localeOf = (value) => {
  const base = typeof value === 'string' ? value.toLowerCase().split(/[-_]/)[0] : '';
  return LOCALES.includes(base) ? base : 'en';
};

/** The message that carries the answers, for the conversation and for the toast a tab shows. */
function answersMessage(manifest, locale) {
  const words = WORDS[localeOf(locale)];
  const header = words.header(manifest.title, manifest.slug);
  const lines = manifest.questions.map((q, index) => {
    const answer = q.answer?.value ?? (q.optional === true ? words.skipped : '');
    return `${index + 1}. ${q.text}\n   → ${answer.replace(/\n/g, '\n   ')}`;
  });
  return {
    from: words.from,
    text: `${header}\n\n${lines.join('\n')}`,
    preview:
      `${header} ${manifest.questions.map((q) => q.answer?.value ?? (q.optional === true ? words.skipped : '')).join(' / ')}`.slice(
        0,
        600,
      ),
  };
}

/**
 * The id the answers' message is posted under: one per artifact as it was published (a replaced artifact is a new one), so a
 * retry of the post names the message it already wrote. A UUID, the shape every other message id has.
 */
function answersMessageId(manifest) {
  const h = crypto
    .createHash('sha256')
    .update(`artifact-answers\n${manifest.slug}\n${manifest.createdAt}`)
    .digest('hex');
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-4${h.slice(13, 16)}-a${h.slice(17, 20)}-${h.slice(20, 32)}`;
}

/**
 * One call to the artifacts service as `user`: `{ status, body }`, with `status` 0 when the deployment has no service address or
 * key, no signed identity can be made for a person of a several-users installation, or the service did not answer.
 */
async function callService(slug, action, payload, user) {
  const base = process.env.TENANT_ARTIFACTS_URL;
  const key = process.env.ARTIFACTS_API_KEY;
  if (!base || !key || typeof slug !== 'string' || !SLUG.test(slug)) {
    return { status: 0, body: null };
  }
  const identity = identityHeaders(user, { aud: 'artifacts' });
  if (Object.keys(identity).length === 0) {
    return { status: 0, body: null };
  }
  try {
    const response = await fetch(`${base.replace(/\/+$/, '')}/artifacts/${slug}/${action}`, {
      method: 'POST',
      headers: { authorization: `Bearer ${key}`, 'content-type': 'application/json', ...identity },
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(SERVICE_TIMEOUT_MS),
    });
    const body = await response.json().catch(() => null);
    return { status: response.status, body };
  } catch (error) {
    logger.warn(`[artifacts] the service did not answer ${action} for ${slug}: ${error.message}`);
    return { status: 0, body: null };
  }
}

/**
 * A person an artifact is shared with sees it and its answers and changes nothing: the page's answer for a write of theirs. The
 * artifacts service refuses it too (a 403 `read_only`), so this is the same answer without the round trip.
 */
const READ_ONLY = { status: 403, body: { code: 'ARTIFACT_READ_ONLY' } };

/** What an answer to the page is when the service refused: its status and code, or a bare 502 when it could not be asked. */
function refusal(result) {
  if (result.status === 0) {
    return { status: 502, body: { code: 'ARTIFACTS_UNAVAILABLE' } };
  }
  const code =
    typeof result.body?.error?.code === 'string' ? result.body.error.code : 'ARTIFACT_REFUSED';
  const message =
    typeof result.body?.error?.message === 'string' ? result.body.error.message : undefined;
  return { status: result.status, body: { code, ...(message ? { message } : {}) } };
}

/**
 * Posts the answers of a complete artifact into its conversation, once, and has the service record it. Resolves
 * `{ manifest, delivery }`, `delivery` being `sent` (posted and recorded, now or before), `none` (the artifact names no
 * conversation), `gone` (it is not this person's conversation any more) or `failed` (anything else): the manifest is the
 * artifact as the page shows it after.
 */
async function deliverAnswers(manifest, user, { locale, post }) {
  if (manifest.postedAt != null) {
    return { manifest, delivery: 'sent' };
  }
  if (manifest.conversationId == null) {
    return { manifest, delivery: 'none' };
  }
  const messageId = answersMessageId(manifest);
  let outcome;
  try {
    outcome = await post({
      userId: String(user.id),
      conversationId: manifest.conversationId,
      messageId,
      ...answersMessage(manifest, locale),
      once: true,
    });
  } catch (error) {
    logger.error(`[artifacts] could not post the answers of ${manifest.slug}: ${error.message}`);
    return { manifest, delivery: 'failed' };
  }
  if (outcome.status === 'gone') {
    return { manifest, delivery: 'gone' };
  }
  if (outcome.status !== 'posted' && outcome.status !== 'deferred') {
    return { manifest, delivery: 'failed' };
  }
  const recorded = await callService(manifest.slug, 'posted', { messageId }, user);
  if (recorded.status < 200 || recorded.status >= 300) {
    /** The message is in the conversation; the next try finds it there, writes nothing and records it. */
    return { manifest, delivery: 'failed' };
  }
  return { manifest: (await readManifest(manifest.slug, user)) ?? manifest, delivery: 'sent' };
}

/**
 * The person's answers (`{ <question id>: <value> }`) to `slug`'s questions. When they complete the artifact, the post-back
 * is made. `{ status, body }`: 200 with the artifact and `delivery`, or the service's refusal (404 for an artifact that is not
 * theirs, 400 for an answer that is not one, 409 once the answers were sent).
 */
async function answerArtifact(slug, answers, user, { locale, post }) {
  const held = SLUG.test(slug) ? await readManifest(slug, user) : null;
  if (held == null) {
    return { status: 404, body: { code: 'ARTIFACT_NOT_FOUND' } };
  }
  if (held.role !== 'owner') {
    return READ_ONLY;
  }
  const result = await callService(slug, 'answers', { answers }, user);
  if (result.status < 200 || result.status >= 300) {
    return refusal(result);
  }
  const manifest = await readManifest(slug, user);
  if (manifest == null) {
    return { status: 404, body: { code: 'ARTIFACT_NOT_FOUND' } };
  }
  if (!manifest.allAnswered) {
    return { status: 200, body: { ...manifest, delivery: 'pending' } };
  }
  const delivered = await deliverAnswers(manifest, user, { locale, post });
  return { status: 200, body: { ...delivered.manifest, delivery: delivered.delivery } };
}

/** Another go at the post of a complete artifact whose first one did not go through. Same answer as `answerArtifact`. */
async function resendAnswers(slug, user, { locale, post }) {
  const manifest = SLUG.test(slug) ? await readManifest(slug, user) : null;
  if (manifest == null) {
    return { status: 404, body: { code: 'ARTIFACT_NOT_FOUND' } };
  }
  if (manifest.role !== 'owner') {
    return READ_ONLY;
  }
  if (!manifest.complete) {
    return { status: 409, body: { code: 'not_complete' } };
  }
  const delivered = await deliverAnswers(manifest, user, { locale, post });
  return { status: 200, body: { ...delivered.manifest, delivery: delivered.delivery } };
}

module.exports = {
  answerArtifact,
  resendAnswers,
  answersMessage,
  answersMessageId,
  localeOf,
  callService,
  refusal,
  READ_ONLY,
};
