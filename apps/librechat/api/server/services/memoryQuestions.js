const { accessFromEnv, bankFor, userKeyOf } = require('~/server/services/tenantBank');
const { bankName, mayRemoveFrom } = require('~/server/services/memoryBrowser');
const { can } = require('~/server/services/tenantAccess');

/**
 * Product patch: the questions the memory cleanup asks about memories that contradict each other, and the person's own switch for their memory
 * (docs/develop/head/memory.md, "The Maintenance tab"). Both live in the memory gate (`src/services/memory-gate/gate.mjs`, `/conflicts/<bank>` and
 * `/pause/<bank>`), which holds the records and the one real key: the head presents `MEMORY_GATE_KEY` at `TENANT_MEMORY_GATE_URL` and names the bank
 * itself, the signed-in person's (`bankFor`) or, for an administrator, the group archive's (the last segment of `TENANT_GROUP_MEMORY_URL`). Neither the
 * bank nor who is answering is ever a parameter of the browser's request.
 */

const REQUEST_TIMEOUT_MS = 8000;
/** An answer may store a new memory, which Hindsight takes a while over. */
const ANSWER_TIMEOUT_MS = 90_000;
const ARCHIVES = ['mine', 'group'];
const ANSWER_KINDS = [
  'keep_a',
  'keep_b',
  'both',
  'own',
  'later',
  // A memory against a rule or a skill (docs/develop/skills.md, "Memories that contradict a rule or a skill"): the proposal is approved, the skill is edited, the memory is put away.
  'update_rule',
  'update_skill',
  'memory_wrong',
];
const QUESTION_ID = /^[a-f0-9]{16}$/;
const MAX_OWN_TEXT = 4000;

class MemoryQuestionsError extends Error {
  /** @param {number} status the HTTP status the route answers @param {string} code */
  constructor(status, code) {
    super(code);
    this.name = 'MemoryQuestionsError';
    this.status = status;
    this.code = code;
  }
}

const gateOrigin = () => (process.env.TENANT_MEMORY_GATE_URL ?? '').trim().replace(/\/+$/, '');

const isQuestionsConfigured = () =>
  gateOrigin() !== '' && (process.env.MEMORY_GATE_KEY ?? '').trim() !== '';

/** The gate's own refusals the page words itself; anything else the gate says is the memory being unavailable. */
const GATE_CODES = {
  400: 'INVALID_MEMORY_ANSWER',
  404: 'QUESTION_NOT_FOUND',
  409: 'QUESTION_CLOSED',
  422: 'SKILL_CHANGE_REFUSED',
};

/**
 * What a person's role must hold to carry out an answer that changes a rule or a skill: the library's own capability for a rule's proposal and a skill of their library (the gate edits
 * them through the skills service, which has no session to check it against), an administrator's for a team skill. Putting a memory away needs none: it is the person's own.
 */
function mayChange(kind, archive, user) {
  if (kind === 'update_rule') {
    return can(user, 'skills.create');
  }
  if (kind === 'update_skill') {
    return can(user, archive === 'group' ? 'settings.write' : 'skills.create');
  }
  return true;
}

/** The bank of `archive` for `user`, or throws the refusal: the group's is an administrator's, the way removing from it is. */
function bankOf(archive, user) {
  if (!ARCHIVES.includes(archive)) {
    throw new MemoryQuestionsError(400, 'INVALID_MEMORY_QUESTION');
  }
  if (!mayRemoveFrom(archive, user)) {
    throw new MemoryQuestionsError(403, 'MEMORY_QUESTIONS_FORBIDDEN');
  }
  if (archive === 'mine') {
    return bankFor(accessFromEnv(), user);
  }
  const group = bankName((process.env.TENANT_GROUP_MEMORY_URL ?? '').trim());
  if (!group) {
    throw new MemoryQuestionsError(404, 'MEMORY_NOT_CONFIGURED');
  }
  return group;
}

async function gate(method, path, { body, timeoutMs = REQUEST_TIMEOUT_MS } = {}) {
  if (!isQuestionsConfigured()) {
    throw new MemoryQuestionsError(404, 'MEMORY_QUESTIONS_NOT_CONFIGURED');
  }
  let response;
  try {
    response = await fetch(`${gateOrigin()}${path}`, {
      method,
      headers: {
        Authorization: `Bearer ${(process.env.MEMORY_GATE_KEY ?? '').trim()}`,
        Accept: 'application/json',
        ...(body === undefined ? {} : { 'Content-Type': 'application/json' }),
      },
      body: body === undefined ? undefined : JSON.stringify(body),
      redirect: 'error',
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch (error) {
    throw new Error(`memory gate request failed: ${error.name}`);
  }
  if (GATE_CODES[response.status]) {
    throw new MemoryQuestionsError(response.status, GATE_CODES[response.status]);
  }
  if (!response.ok) {
    throw new Error(`memory gate answered ${response.status}`);
  }
  try {
    return await response.json();
  } catch {
    throw new Error('memory gate answered with something that is not JSON');
  }
}

/** One page of the open questions of `archive` and what the cleanup settled this week. */
async function listQuestions({ user, archive, offset = 0, limit = 25 }) {
  const bank = bankOf(archive, user);
  return gate('GET', `/conflicts/${encodeURIComponent(bank)}?offset=${offset}&limit=${limit}`);
}

/**
 * The person's answer. `answer` is checked here as well as by the gate: `keep_a`, `keep_b`, `both` (with `applyRewrite` true only on their yes),
 * `own` (with its text) or `later`; for a question about a rule or a skill `update_rule`, `update_skill` and `memory_wrong`. The losing memory is invalidated and the confirmed one stored by the gate.
 */
async function answerQuestion({ user, archive, id, answer }) {
  const bank = bankOf(archive, user);
  if (!QUESTION_ID.test(id ?? '') || !answer || !ANSWER_KINDS.includes(answer.kind)) {
    throw new MemoryQuestionsError(400, 'INVALID_MEMORY_ANSWER');
  }
  if (
    answer.kind === 'own' &&
    (typeof answer.text !== 'string' ||
      answer.text.trim() === '' ||
      answer.text.length > MAX_OWN_TEXT)
  ) {
    throw new MemoryQuestionsError(400, 'INVALID_MEMORY_ANSWER');
  }
  if (!mayChange(answer.kind, archive, user)) {
    throw new MemoryQuestionsError(403, 'CAPABILITY_NOT_GRANTED');
  }
  const clean = {
    kind: answer.kind,
    ...(answer.kind === 'own' ? { text: answer.text } : {}),
    ...(answer.kind === 'both' ? { applyRewrite: answer.applyRewrite === true } : {}),
  };
  return gate('POST', `/conflicts/${encodeURIComponent(bank)}/${id}/answer`, {
    body: { answer: clean, by: userKeyOf(user) },
    timeoutMs: ANSWER_TIMEOUT_MS,
  });
}

/** Puts back what the cleanup invalidated by itself. */
async function undoSettlement({ user, archive, id }) {
  const bank = bankOf(archive, user);
  if (!QUESTION_ID.test(id ?? '')) {
    throw new MemoryQuestionsError(400, 'INVALID_MEMORY_ANSWER');
  }
  return gate('POST', `/conflicts/${encodeURIComponent(bank)}/${id}/undo`, {
    body: { by: userKeyOf(user) },
  });
}

/** Whether the person's own memory is paused (`{ paused, at }`). */
async function readPause(user) {
  return gate('GET', `/pause/${encodeURIComponent(bankOf('mine', user))}`);
}

/** Pauses or resumes the person's own memory for every one of their voices and tools, with no restart. */
async function setPause(user, paused) {
  return gate('PUT', `/pause/${encodeURIComponent(bankOf('mine', user))}`, {
    body: { paused: paused === true, by: userKeyOf(user) },
  });
}

module.exports = {
  MemoryQuestionsError,
  isQuestionsConfigured,
  listQuestions,
  answerQuestion,
  undoSettlement,
  readPause,
  setPause,
};
