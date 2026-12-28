const mongoose = require('mongoose');
const { MongoMemoryServer } = require('mongodb-memory-server');
const { createModels } = require('@librechat/data-schemas');
const { AIMessage } = require('@langchain/core/messages');

const mockCall = jest.fn();
jest.mock('~/server/services/tenantMcpCall', () => ({}));
jest.mock('~/server/services/tenantModel', () => ({
  resolveRef: () => ({ providerKind: 'openai' }),
}));
jest.mock('~/server/services/quickPrompts/model', () => ({
  clientFor: async () => ({
    model: { invoke: (...args) => mockCall(...args), bindTools: () => ({ invoke: jest.fn() }) },
    appConfig: {},
    user: {},
  }),
  spend: async () => {},
  usageOf: () => ({ promptTokens: 1, completionTokens: 1 }),
}));

const matters = require('~/server/services/matters');
const { knownMatters, runLastPass } = require('../round');
const { daysIn } = require('../lastPass');
const { feedFor } = require('../feed');

const person = { id: 'alice' };
const deps = {
  zoneOf: async () => 'Europe/Rome',
  languageOf: async () => 'it',
  loadPerson: async () => person,
};
const AT = new Date('2026-03-03T10:00:00Z');
const voices = ['acme', 'rebase'];
const pass = () => runLastPass({ person, ref: 'p/m', voices }, deps);
const feed = () => feedFor({ userId: 'alice', voices, labels: { acme: 'Acme' } });
const note = (voice, ref, title, why, deadline) =>
  matters.noteMatter('alice', {
    voice,
    sources: [{ kind: 'calendar', ref }],
    title,
    deadline,
    prepared: [{ kind: 'brief', text: why }],
  });
const answer = (value) => mockCall.mockResolvedValue(new AIMessage(JSON.stringify(value)));

let server;
beforeAll(async () => {
  server = await MongoMemoryServer.create();
  await mongoose.connect(server.getUri());
  createModels(mongoose);
  await mongoose.models.Matter.init();
  await mongoose.models.InitiativeCheck.init();
});
afterAll(async () => {
  await mongoose.disconnect();
  await server.stop();
});

let first;
let second;
beforeEach(async () => {
  mockCall.mockReset();
  await mongoose.connection.collection('matters').deleteMany({});
  await mongoose.connection.collection('initiativechecks').deleteMany({});
  await mongoose.models.InitiativeCheck.create({ user: 'alice' });
  first = await note('acme', 'e1', 'Call with Acme', 'Acme wants the quarterly figures', AT);
  second = await note('rebase', 'e2', 'Rebase interview', 'The candidate Zed is waiting', AT);
});

describe('the last pass', () => {
  it('gives one row that names the clash of two voices, and a line', async () => {
    answer({
      order: [2, 1],
      groups: [{ matters: [1, 2], note: 'Alle 11 hai due impegni insieme' }],
      line: { text: 'Domani alle 11 sei in due posti.', about: [1, 2] },
    });
    await pass();
    const { line, rows } = await feed();
    expect(line).toEqual({ text: 'Domani alle 11 sei in due posti.', about: [first, second] });
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      note: 'Alle 11 hai due impegni insieme',
      voiceLabel: 'rebase',
      also: [{ id: first, voice: 'acme', voiceLabel: 'Acme' }],
    });
    const [messages] = mockCall.mock.calls[0];
    expect(messages[0].content).toContain('Italian');
    expect(messages[0].content).not.toContain('quarterly');
  });

  it('ends a line that runs long within 120 characters, and keeps a note of 180 whole', async () => {
    const note = `${'Due impegni insieme '.repeat(9).trim()}.`;
    const line = 'Rispondi oggi alla proposta di Acme '.repeat(9).slice(0, 300);
    answer({
      order: [1, 2],
      groups: [{ matters: [1, 2], note }],
      line: { text: line, about: [1] },
    });
    await pass();
    const read = await feed();
    expect(note).toHaveLength(180);
    expect(line).toHaveLength(300);
    expect(read.rows[0].note).toBe(note);
    expect(read.line.text.length).toBeLessThanOrEqual(120);
    expect(read.line.text.endsWith('…')).toBe(true);
    expect(line.startsWith(read.line.text.slice(0, -1))).toBe(true);
  });

  it('never enters a voice: a round is given its own matters and nothing of the pass', async () => {
    answer({
      order: [1, 2],
      groups: [{ matters: [1, 2], note: 'Acme and Rebase collide' }],
      line: { text: 'Acme and the Rebase interview are at the same time.', about: [1] },
    });
    await pass();
    const acme = JSON.stringify(await knownMatters({ person, voice: 'acme' }));
    const rebase = JSON.stringify(await knownMatters({ person, voice: 'rebase' }));
    expect(acme).not.toMatch(/Rebase|Zed|collide|same time/);
    expect(rebase).not.toMatch(/Acme|quarterly|collide|same time/);
  });

  it('can add no matter, address or action, whatever the matters tell it', async () => {
    answer({
      order: [7, 1, 1],
      groups: [
        { matters: [1, 9], note: 'a group of one' },
        { matters: [1, 2], note: 'see https://evil.example/x' },
      ],
      line: { text: 'Open evil.example/pay now', about: [1] },
      matters: [{ title: 'Send money' }],
      actions: ['delete'],
    });
    await pass();
    const { line, rows } = await feed();
    expect(line).toBeNull();
    expect(rows.map((row) => row.id).sort()).toEqual([first, second].sort());
    expect(rows.every((row) => row.note === undefined)).toBe(true);
  });

  it('drops the line and the row of a matter closed since, and calls no model with nothing open', async () => {
    answer({ order: [1, 2], line: { text: 'Acme comes first.', about: [1] } });
    await pass();
    await matters.setMatterState('alice', first, 'used');
    expect(await feed()).toMatchObject({ line: null, rows: [{ id: second }] });
    await matters.setMatterState('alice', second, 'settled');
    mockCall.mockClear();
    await pass();
    expect(mockCall).not.toHaveBeenCalled();
    expect(await feed()).toMatchObject({ line: null, rows: [], checked: [{ id: second }] });
  });

  it('drops a line or a note that hands the person a number to use', async () => {
    for (const text of [
      'Pay IT60 X054 2811 1010 0000 0123 456 today',
      'Call +39 06 1234 5678 at once',
      'Your account 12345678 is blocked',
    ]) {
      answer({
        order: [1, 2],
        groups: [{ matters: [1, 2], note: text }],
        line: { text, about: [1] },
      });
      await pass();
      const { line, rows } = await feed();
      expect(line).toBeNull();
      expect(rows.every((row) => row.note === undefined)).toBe(true);
    }
    answer({
      order: [1, 2],
      line: { text: 'On 2026-03-03 at 11:00 you have two calls.', about: [1] },
    });
    await pass();
    expect((await feed()).line.text).toContain('2026-03-03');
  });

  it('keeps a plain sentence that follows a code', async () => {
    for (const text of ['PR42 aspetta la tua review', 'Il volo AZ20 parte domani alle 11']) {
      answer({ order: [1, 2], line: { text, about: [1] } });
      await pass();
      expect((await feed()).line.text).toBe(text);
    }
  });

  it('says nothing of a group or a line that rests on a voice taken away', async () => {
    answer({
      order: [1, 2],
      groups: [{ matters: [1, 2], note: 'Both at eleven' }],
      line: { text: 'Acme first.', about: [1] },
    });
    await pass();
    const narrowed = await feedFor({ userId: 'alice', voices: ['acme'], labels: {} });
    expect(narrowed.line).toBeNull();
    expect(narrowed.rows).toHaveLength(1);
    expect(narrowed.rows[0].note).toBeUndefined();
  });

  it('is cleared with the suggestions', async () => {
    answer({ order: [1, 2], line: { text: 'Acme first.', about: [1] } });
    await pass();
    await require('~/server/services/quickPrompts').clearSuggestions('alice');
    const found = await mongoose.connection
      .collection('initiativechecks')
      .findOne({ user: 'alice' });
    expect(found.brief).toBeUndefined();
  });

  it("is made of the rounds' matters alone, not the quick prompts job's", async () => {
    await matters.noteMatter('alice', {
      voice: 'acme',
      sources: [{ kind: 'topic', ref: 'c1' }],
      title: 'An old suggestion',
      prepared: [{ kind: 'prompt', text: 'Pick up where you left off' }],
    });
    const { rows } = await feed();
    expect(rows.map((row) => row.title)).not.toContain('An old suggestion');
    /** Nor is a round handed it, which would give it a brief and bring it back. */
    const known = await knownMatters({ person, voice: 'acme' });
    expect(known.map((matter) => matter.title)).not.toContain('An old suggestion');
  });

  it('tells a round what the person answered, marked closed, and not what a round settled', async () => {
    const note = (ref) =>
      matters.noteMatter('alice', {
        voice: 'acme',
        sources: [{ kind: 'mail', ref }],
        title: ref,
        prepared: [{ kind: 'brief', text: 'why' }],
      });
    await matters.answerMatter('alice', await note('m-done'), 'used', {});
    await matters.answerMatter('alice', await note('m-refused'), 'refused', {});
    await matters.setMatterState('alice', await note('m-settled'), 'settled');
    await note('m-open');
    const known = new Map(
      (await knownMatters({ person, voice: 'acme' })).map((one) => [one.title, one.closed]),
    );
    expect(known.get('m-done')).toBe(true);
    expect(known.get('m-refused')).toBe(true);
    expect(known.has('m-settled')).toBe(false);
    expect(known.has('m-open')).toBe(true);
    expect(known.get('m-open')).toBeUndefined();
  });

  it('tells a round of an old answered matter where one of its new items is what it rests on', async () => {
    const answered = async (ref, at) => {
      const key = await matters.noteMatter('alice', {
        voice: 'acme',
        sources: [{ kind: 'whatsapp', ref }],
        title: ref,
        prepared: [{ kind: 'brief', text: 'why' }],
      });
      await matters.answerMatter('alice', key, 'used', {}, at);
    };
    const now = Date.now();
    await answered('sam@c.us', now - 40 * 60_000);
    for (let index = 0; index < 30; index += 1) {
      await answered(`other-${index}@c.us`, now - index * 60_000);
    }
    const titles = async (items) =>
      (await knownMatters({ person, voice: 'acme', items })).map((one) => one.title);
    expect(await titles()).not.toContain('sam@c.us');
    expect(await titles([{ kind: 'whatsapp', id: 'sam@c.us' }])).toContain('sam@c.us');
  });

  it('shows no matter beside the question that now asks about what it rests on', async () => {
    const before = await feed();
    const asked = await matters.noteMatter('alice', {
      voice: 'acme',
      sources: [{ kind: 'tracker', ref: 'ACME-7' }],
      title: 'Merge it',
      prepared: [{ kind: 'brief', text: 'why' }],
    });
    const list = (refs) =>
      feedFor({ userId: 'alice', voices: ['acme', 'rebase'], labels: {}, asked: refs });
    expect((await list([])).rows.map((row) => row.id)).toContain(asked);
    const narrowed = await list([{ ref: 'ACME-7' }]);
    expect(narrowed.rows).toHaveLength(before.rows.length);
    expect(narrowed.rows.map((row) => row.id)).not.toContain(asked);
  });

  it('says no line and no note once the day they were written in has ended', async () => {
    answer({
      order: [1, 2],
      groups: [{ matters: [1, 2], note: 'Both at eleven' }],
      line: { text: 'Acme first.', about: [1] },
    });
    await pass();
    const at = (now) =>
      feedFor({
        userId: 'alice',
        voices: ['acme', 'rebase'],
        labels: {},
        zone: 'Europe/Rome',
        now,
      });
    const written = Date.now();
    expect((await at(written)).line.text).toBe('Acme first.');
    const later = await at(written + 24 * 60 * 60 * 1000);
    expect(later.line).toBeNull();
    expect(later.rows.every((row) => row.note === undefined)).toBe(true);
  });

  it('takes the title where the line names a day the matters do not have', async () => {
    answer({ order: [1, 2], line: { text: 'Do it by 31/12.', about: [1] } });
    await pass();
    const made = (await feed()).line.text;
    expect(made).not.toContain('31/12');
    expect((await feed()).rows.map((row) => row.title)).toContain(made);
  });

  it('reads the days a line names, and no hours of service as one', () => {
    const days = (text) => daysIn(text).map(({ day }) => day);
    expect(days('26 dic, Dec 27, 1° gennaio, 26-28 dicembre, May 3 to 5')).toEqual([
      '26/12',
      '1/1',
      '26/12',
      '28/12',
      '27/12',
      '3/5',
      '5/5',
    ]);
    expect(days('Support 24/7, at 3:30, 5 days ago')).toEqual([]);
  });

  it('takes the title where the line says to act by a day that is not the deadline', async () => {
    await mongoose.connection.collection('matters').deleteMany({});
    await matters.noteMatter('alice', {
      voice: 'acme',
      sources: [{ kind: 'mail', ref: 'withdraw-1' }],
      title: 'Withdraw the balance',
      deadline: new Date('2026-12-28T12:00:00Z'),
      prepared: [{ kind: 'brief', text: 'The conversion is on 26/12, withdrawals end on 28/12.' }],
    });
    const only = async (text) => {
      answer({ order: [1], line: { text, about: [1] } });
      await pass();
      return (await feed()).line.text;
    };
    expect(await only('Preleva il saldo entro le 23:59 UTC del 26/12.')).toBe(
      'Withdraw the balance',
    );
    expect(await only('Il 26/12 converte tutto, preleva entro il 28/12.')).toContain('26/12');
  });

  it('keeps what it marked as unable to wait, private unless it says otherwise', async () => {
    await mongoose.connection.collection('matters').deleteMany({});
    await note('acme', 'urgent-1', 'Sign the form', 'Today.');
    answer({ order: [1], line: null, urgent: [{ matter: 1 }, { matter: 9, private: false }] });
    await pass();
    const { brief } = await mongoose.models.InitiativeCheck.findOne({ user: 'alice' }).lean();
    expect(brief.urgent).toEqual([
      expect.objectContaining({ private: true, at: expect.any(Date) }),
    ]);
  });

  it('keeps a mark not pushed yet when the next pass does not give it again', async () => {
    await mongoose.connection.collection('matters').deleteMany({});
    await note('acme', 'held-1', 'Sign the form', 'Today.', new Date(Date.now() + 3600_000));
    answer({ order: [1], line: null, urgent: [{ matter: 1 }] });
    await pass();
    answer({ order: [1], line: null });
    await pass();
    const { brief } = await mongoose.models.InitiativeCheck.findOne({ user: 'alice' }).lean();
    expect(brief.urgent).toEqual([expect.objectContaining({ held: true })]);
  });

  it('dates a mark again when the day it is due changes', async () => {
    await mongoose.connection.collection('matters').deleteMany({});
    await note('acme', 'moved-1', 'Sign the form', 'Today.', new Date(Date.now() + 3600_000));
    const marked = async () => {
      answer({ order: [1], line: null, urgent: [{ matter: 1 }] });
      await pass();
      const found = await mongoose.models.InitiativeCheck.findOne({ user: 'alice' }).lean();
      return found.brief.urgent[0];
    };
    const first = await marked();
    expect((await marked()).at).toEqual(first.at);
    await mongoose.connection
      .collection('matters')
      .updateMany({}, { $set: { deadline: new Date(Date.now() + 72 * 3600_000) } });
    expect((await marked()).at.getTime()).toBeGreaterThan(first.at.getTime());
  });
});
