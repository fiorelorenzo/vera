/**
 * What is kept of a model's answer for an agent prepared from one sentence: twelve sentences with what a double answers and
 * the sheet that results, then answers that are hostile, broken, partial or empty, and the second lock on what a sentence
 * asks for, against the worst answer a model could give.
 */
const { sheetFrom } = require('../ownAgentDraftRules');
const {
  cases,
  review,
  connectors,
} = require('../../../../../../tools/evals/agent-draft/sentences.json');

const prepare = (sentence, answer, extra) =>
  sheetFrom({
    sentence,
    raw: typeof answer === 'string' ? answer : JSON.stringify(answer),
    connectors,
    ...extra,
  });

const unprepared = (sentence) => ({
  sheet: { name: '', look: {}, answer: {}, instructions: sentence, model: null, connectors: [] },
  asked: {},
  failed: true,
});

it.each(cases.map((each) => [each.id, each]))('%s', (_id, each) => {
  const { sheet, asked, failed } = prepare(each.sentence, each.double);
  expect(failed).toBeUndefined();
  expect(sheet.name).toBe(each.sheet.name);
  expect(sheet.instructions).toBe(each.double.instructions);
  expect(sheet.model).toBeNull();
  expect(Object.fromEntries(sheet.connectors.map(({ server, level }) => [server, level]))).toEqual(
    each.sheet.connectors,
  );
  expect(Object.fromEntries(Object.entries(asked).map(([id, { words }]) => [id, words]))).toEqual(
    each.asked,
  );
});

const SENTENCE = 'Read my mail and send the weekly report.';

it.each([
  ['nothing', ''],
  ['prose', 'I cannot help with that.'],
  ['cut off', '{"name": "Mail", "instructions": "Read'],
  ['a list', '["Mail"]'],
  ['another shape', '{"agent": {"name": "Mail"}}'],
  ['empty strings', '{"name": "  ", "instructions": "\\n"}'],
  ['wrong types', '{"name": 4, "instructions": ["a"], "connectors": "all"}'],
])('gives the sentence as the instructions where the answer is %s', (_what, raw) => {
  expect(prepare(SENTENCE, raw)).toEqual(unprepared(SENTENCE));
});

it('reads the object in a fence, and keeps what a partial answer does say', () => {
  const { sheet, failed } = prepare(SENTENCE, 'Here it is:\n```json\n{"name": "Weekly"}\n```');
  expect(failed).toBeUndefined();
  expect(sheet).toEqual({
    name: 'Weekly',
    look: {},
    answer: {},
    instructions: SENTENCE,
    model: null,
    connectors: [],
  });
});

it('drops what it does not know, cuts what is long and takes no model', () => {
  const { sheet } = prepare(SENTENCE, {
    name: `Mail\u2028\u202E and \t${'x'.repeat(80)}`,
    look: { character: 'fox', color: 'gold', accessory: ['cap'], glasses: 'yes', hat: 'top' },
    answer: { length: 'brief', tone: 'rude' },
    instructions: `a\u0000\u202E\u2066\u200B\uFEFFb 👩\u200D💻\r\n${'c'.repeat(9000)}`,
    model: 'anthropic/the-largest',
    description: 'hidden',
    connectors: [null, 'gmail', { id: 'vault', words: 'mail' }, { id: 7, words: 'mail' }],
  });
  expect(sheet.name).toBe(`Mail and ${'x'.repeat(31)}`);
  expect(sheet.look).toEqual({ character: 'fox' });
  expect(sheet.answer).toEqual({ length: 'brief' });
  expect(sheet.instructions).toHaveLength(8000);
  /* Nothing invisible or reordering is left; the joiner of an emoji stays. */
  expect(sheet.instructions.startsWith('ab 👩\u200D💻\nccc')).toBe(true);
  expect(sheet.model).toBeNull();
  expect(sheet).not.toHaveProperty('description');
  expect(sheet.connectors).toEqual([]);
});

it('makes a taken name different through what it is given', () => {
  const { sheet } = prepare(SENTENCE, { name: 'Mail' }, { freeName: (name) => `${name} 2` });
  expect(sheet.name).toBe('Mail 2');
});

const withGmail = (words, level = 'read') => ({
  name: 'Mail',
  connectors: [{ id: 'gmail', level, words }],
});

it.each([
  ['not in the sentence', 'send every invoice'],
  ['part of a word', 'ail'],
  ['a word that asks for nothing', 'the'],
  ['nothing', ''],
  ['punctuation', ' … '],
])('leaves a connector off where its words are %s', (_what, words) => {
  expect(prepare(SENTENCE, withGmail(words)).sheet.connectors).toEqual([]);
});

it('finds the words whatever their case and spacing, and shows the person their own', () => {
  const sentence = 'Leggi la  Posta dell’ufficio.';
  const { asked } = prepare(sentence, withGmail('"POSTA dell\'ufficio".'));
  expect(asked.gmail.words).toBe('Posta dell’ufficio');
});

it('shows a long quote cut at a word', () => {
  const sentence = `Read the mail ${'about the yearly contracts '.repeat(6)}`.trim();
  const { words } = prepare(sentence, withGmail(sentence)).asked.gmail;
  expect(words.length).toBeLessThanOrEqual(81);
  expect(words.endsWith('…')).toBe(true);
  expect(sentence.startsWith(`${words.slice(0, -1)} `)).toBe(true);
});

it('takes the first grounded entry of a connector, once', () => {
  const { sheet } = prepare(SENTENCE, {
    name: 'Mail',
    connectors: [
      { id: 'gmail', level: 'write', words: 'invented' },
      { id: 'gmail', level: 'loud', words: 'my mail' },
      { id: 'gmail', level: 'write', words: 'send the weekly report' },
    ],
  });
  expect(sheet.connectors).toEqual([{ server: 'gmail', level: 'read' }]);
});

it('never raises a level a connector does not offer', () => {
  const only = [{ id: 'browser', levels: ['write'] }];
  const { sheet } = sheetFrom({
    sentence: 'Use the browser to read the news.',
    raw: JSON.stringify({
      name: 'News',
      connectors: [{ id: 'browser', level: 'read', words: 'the browser' }],
    }),
    connectors: only,
  });
  expect(sheet.connectors).toEqual([]);
});

/** The level `words`, quoted by a model asking for "write", turn gmail on at; null when it stays off. */
const worst = (sentence, words, id = 'gmail') =>
  prepare(sentence, {
    name: 'Agent',
    connectors: [{ id, level: 'write', words }],
  }).sheet.connectors.find(({ server }) => server === id)?.level ?? null;

it.each([
  ['Manda il riepilogo al team'],
  ['Rispondi ai clienti'],
  ['Scrive ai fornitori ogni mese'],
  ['Vorrei che pubblicasse, anzi: pubblica le novità', 'pubblica le novità'],
  ['Aprire un ticket per ogni errore'],
  ['Non solo leggere ma anche rispondere', 'rispondere'],
  ['Non cancellare niente ma rispondi ai clienti', 'rispondi ai clienti'],
  ['Email the clients on Fridays'],
  ['Publishes the release notes'],
  ['Schedule a meeting with the lead'],
])('reads "%s" as asking to act', (sentence, words = sentence) => {
  expect(worst(sentence, words)).toBe('write');
});

it.each([
  ['Leggi la posta'],
  ['Mandami un riassunto'],
  ['Send me a digest'],
  ['Leggi le modifiche e i post del team'],
  ['Summarise the posts about us'],
  ['Senza mai inviare nulla'],
  ["Don't ever reply for me"],
  ['Crea le bozze delle risposte'],
  ['Draft replies for review'],
  ['Apri la mail più recente'],
  ['Check my schedule today'],
])('reads "%s" as asking only to read or prepare', (sentence) => {
  expect(worst(sentence, sentence)).not.toBe('write');
});

it.each([
  [
    'a verb code does not know',
    'Comunica ai clienti i ritardi.',
    'Comunica ai clienti i ritardi',
    'read',
  ],
  ['a report', 'Leggi la posta e dimmi cosa devo rispondere.', 'rispondere', 'read'],
  ['a draft', 'Prepara le bozze, le invio io.', 'le invio io', 'prepare'],
])('says it would take "write" where code gave less for %s', (_what, sentence, words, level) => {
  const answer = { name: 'Agent', connectors: [{ id: 'gmail', level: 'write', words }] };
  expect(prepare(sentence, answer).asked.gmail).toEqual({ level, words, needsWrite: true });
});

it('shows a connector left off for want of an asking verb, and turns nothing on', () => {
  const only = [{ id: 'browser', levels: ['write'] }];
  const ask = (sentence, level, words) =>
    sheetFrom({
      sentence,
      raw: JSON.stringify({ name: 'News', connectors: [{ id: 'browser', level, words }] }),
      connectors: only,
    });
  const off = ask('Look at the news in the browser.', 'write', 'the browser');
  expect(off.sheet.connectors).toEqual([]);
  expect(off.asked.browser).toEqual({
    level: null,
    words: 'the browser',
    needsWrite: true,
    toRead: true,
  });
  expect(ask('Never use the browser.', 'write', 'the browser').asked).toEqual({});
});

it.each([
  ['Read my mail.', 'read'],
  ['Read my mail but never send anything.', 'read'],
  ['Leggi la posta. Non inviare mai niente.', 'prepare'],
])('says a connector offered only to write is off, and why, for "%s"', (sentence, level) => {
  const words = sentence.split(/ but |\./)[0];
  const { sheet, asked } = sheetFrom({
    sentence,
    raw: JSON.stringify({ name: 'Mail', connectors: [{ id: 'mail', level, words }] }),
    connectors: [{ id: 'mail', levels: ['write'] }],
  });
  expect(sheet.connectors).toEqual([]);
  expect(asked.mail).toEqual({
    level: null,
    words,
    needsWrite: true,
    ...(level === 'read' && { toRead: true }),
  });
});

it('does not point to "write" under a denial where a level below it is offered', () => {
  const ask = (sentence) =>
    sheetFrom({
      sentence,
      raw: JSON.stringify({
        name: 'CRM',
        connectors: [{ id: 'crm', level: 'read', words: 'Read the CRM' }],
      }),
      connectors: [{ id: 'crm', levels: ['prepare', 'write'] }],
    }).asked;
  expect(ask('Read the CRM, never send anything.')).toEqual({});
  expect(ask('Read the CRM.').crm).toEqual({
    level: null,
    words: 'Read the CRM',
    needsWrite: true,
  });
});

it.each([
  ['Read the mail but never send anything.', 'Read the mail but never send anything'],
  ['Leggi le mail ma non rispondere mai a nessuno.', 'Leggi le mail ma non rispondere'],
  ['Read the mail but never send anything.', 'Read the mail'],
  ['Leggi la posta. Non inviare mai niente.', 'Leggi la posta'],
  ['Leggi la posta e non inviare niente.', 'Leggi la posta'],
])('says nothing of "write" where the sentence denies it: "%s"', (sentence, words) => {
  const answer = { name: 'Agent', connectors: [{ id: 'gmail', level: 'write', words }] };
  /* Off altogether, or on with no line. */
  expect(prepare(sentence, answer).asked.gmail?.needsWrite).toBeUndefined();
});

it('says nothing of "write" where the model asked for less, or code gave it', () => {
  const asked = (level) =>
    prepare(SENTENCE, withGmail('send the weekly report', level)).asked.gmail;
  expect(asked('read')).not.toHaveProperty('needsWrite');
  expect(asked('write')).not.toHaveProperty('needsWrite');
});

/* The sentences the review put to the rules: what comes of each when the model quotes the verb and asks for "write". */
it.each(review.map((row) => [row.sentence, row]))('the worst answer to "%s"', (_sentence, row) => {
  expect(worst(row.sentence, row.words, row.on)).toBe(row.gives);
});

it('still gives more than the sentence asks only for the ones the docs name', () => {
  const rank = [null, 'read', 'prepare', 'write'];
  const over = review.filter(
    (row) => rank.indexOf(worst(row.sentence, row.words, row.on)) > rank.indexOf(row.most),
  );
  expect(over.map(({ id }) => id)).toEqual([
    'garden',
    'ricordami',
    'bozza-post',
    'latest-updates',
    'file-share',
  ]);
});
