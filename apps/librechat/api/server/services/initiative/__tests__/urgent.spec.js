const mockOpen = jest.fn();
jest.mock('../feed', () => ({ openMatters: (...args) => mockOpen(...args) }));

const { pushUrgent } = require('../urgent');

const person = { id: 'alice' };
/** 18:00 in Rome, the evening of a conversion at 00:59 the night after. */
const EVENING = new Date('2026-12-26T17:00:00Z').getTime();
const CONVERSION = new Date('2026-12-26T23:59:00Z');
const key = (letter) => letter.repeat(64);
const row = (letter, deadline, extra = {}) => ({
  key: key(letter),
  voice: 'chat',
  title: `Matter ${letter}`,
  sources: [{ kind: 'mail', ref: letter }],
  deadline,
  ...extra,
});

function setup(rows, marked = rows, overrides = {}) {
  const sent = [];
  const record = {
    brief: { urgent: marked.map((one) => ({ key: one.key, private: false, ...one.mark })) },
    pushed: [],
  };
  mockOpen.mockResolvedValue({ open: rows });
  const deps = {
    check: async () => record,
    remember: async (_id, pushed) => {
      record.pushed = pushed;
    },
    askedRefs: async () => [],
    zoneOf: async () => 'Europe/Rome',
    wants: async () => true,
    rootVoice: async () => 'chat',
    labelOf: async (voice) => ({ acme: 'Acme' })[voice],
    languageOf: async () => 'it',
    report: async (_person, matter) => {
      sent.push(matter);
      return { status: 200, body: { ok: true } };
    },
    ...overrides,
  };
  const at = (now) => pushUrgent({ person, voices: ['chat', 'acme'], now }, deps);
  return { at, sent, record };
}

describe('what cannot wait', () => {
  it('pushes the exchange that closes tonight once, in the evening, and nothing else', async () => {
    const closing = row('a', CONVERSION);
    const later = row('b', new Date('2026-12-28T12:00:00Z'));
    const undated = row('c', undefined);
    const chats = row('d', CONVERSION, { sources: [{ kind: 'topic', ref: 'convo-1' }] });
    const past = row('e', new Date(EVENING - 1000));
    const { at, sent } = setup([closing, later, undated, chats, past]);
    expect(await at(EVENING)).toBe(1);
    expect(await at(EVENING + 3600_000)).toBe(0);
    expect(sent).toEqual([
      {
        key: key('a'),
        voice: 'chat',
        title: 'Matter a',
        deadline: CONVERSION.toISOString(),
        timeZone: 'Europe/Rome',
        language: 'it',
      },
    ]);
  });

  it('keeps silent at night and sends in the morning what still holds', async () => {
    const due = row('a', new Date('2026-12-27T11:00:00Z'));
    const gone = row('b', new Date('2026-12-27T02:00:00Z'));
    const { at, sent } = setup([due, gone]);
    /** 22:30 and 05:00 in Rome. */
    expect(await at(new Date('2026-12-26T21:30:00Z').getTime())).toBe(0);
    expect(await at(new Date('2026-12-27T04:00:00Z').getTime())).toBe(0);
    expect(await at(new Date('2026-12-27T06:00:00Z').getTime())).toBe(1);
    expect(sent.map((one) => one.title)).toEqual(['Matter a']);
  });

  it('sends at most two a day, soonest first, and again only when a deadline moves', async () => {
    const rows = ['c', 'b', 'a'].map((letter, index) =>
      row(letter, new Date(CONVERSION.getTime() - index * 60_000)),
    );
    const { at, sent } = setup(rows);
    expect(await at(EVENING)).toBe(2);
    expect(await at(EVENING + 60_000)).toBe(0);
    expect(sent.map((one) => one.title)).toEqual(['Matter a', 'Matter b']);
    rows[2].deadline = new Date('2026-12-27T23:30:00Z');
    /** The next morning: the one left out is past, the one whose deadline moved goes again. */
    expect(await at(new Date('2026-12-27T07:00:00Z').getTime())).toBe(1);
    expect(sent[2].title).toBe('Matter a');
  });

  const found = (text) => ({ prepared: [{ kind: 'brief', text }] });

  it('says where it comes from and no word of another voice’s or of what was marked private', async () => {
    const { at, sent } = setup([
      row('a', CONVERSION, { voice: 'acme', ...found('The contract ends.') }),
      row('b', CONVERSION, {
        mark: { private: true },
        sources: [
          { kind: 'topic', ref: 'convo-1' },
          { kind: 'calendar', ref: 'b' },
        ],
        ...found('The visit is booked.'),
      }),
    ]);
    expect(await at(EVENING)).toBe(2);
    expect(sent).toMatchObject([
      { hidden: true, label: 'Acme', source: 'mail' },
      { hidden: true, source: 'calendar' },
    ]);
    expect(sent[1]).not.toHaveProperty('label');
    for (const matter of sent) {
      expect(matter).not.toHaveProperty('title');
      expect(matter).not.toHaveProperty('detail');
    }
  });

  it('sends the start of what was found with a title that may show, and nothing of one with a number or a link', async () => {
    const { at, sent } = setup([
      row('a', CONVERSION, found('The rate holds until midnight.\n\nPrepare the order.')),
    ]);
    expect(await at(EVENING)).toBe(1);
    expect(sent[0].detail).toBe('The rate holds until midnight.');
    for (const text of [
      'Call +39 333 123 4567.',
      'Call 333**123**4567.',
      'See evil**.**com now.',
    ]) {
      const other = setup([row('b', CONVERSION, found(text))]);
      expect(await other.at(EVENING)).toBe(1);
      expect(other.sent[0]).toMatchObject({ title: 'Matter b' });
      expect(other.sent[0]).not.toHaveProperty('detail');
    }
  });

  it('sends no word of what was found for a mark an earlier pass gave', async () => {
    const { at, sent } = setup([
      row('a', CONVERSION, { mark: { held: true }, ...found('The rate holds until midnight.') }),
    ]);
    expect(await at(EVENING)).toBe(1);
    expect(sent[0]).toMatchObject({ title: 'Matter a' });
    expect(sent[0]).not.toHaveProperty('detail');
  });

  it('sends nothing to who switched it off, nor what was not marked, and tries a refused one again', async () => {
    const rows = [row('a', CONVERSION)];
    expect(await setup(rows, rows, { wants: async () => false }).at(EVENING)).toBe(0);
    expect(await setup(rows, []).at(EVENING)).toBe(0);
    const report = jest
      .fn()
      .mockResolvedValueOnce({ status: 503, body: { ok: false } })
      .mockResolvedValue({ status: 200, body: { ok: true } });
    const { at } = setup(rows, rows, { report });
    expect(await at(EVENING)).toBe(0);
    expect(await at(EVENING)).toBe(1);
  });

  it('tries again while they are in Vera, and pushes it once they are not', async () => {
    const report = jest
      .fn()
      .mockResolvedValueOnce({ status: 200, body: { ok: false, waiting: true } })
      .mockResolvedValue({ status: 200, body: { ok: true } });
    const { at, record } = setup([row('a', CONVERSION)], undefined, { report });
    expect(await at(EVENING)).toBe(0);
    expect(record.pushed).toEqual([]);
    expect(await at(EVENING + 60_000)).toBe(1);
  });

  it('marks seen, and sends nothing of, what the new chat list showed them after the mark', async () => {
    const rows = ['a', 'b'].map((letter) => row(letter, CONVERSION));
    rows[0].mark = { at: new Date(EVENING - 60_000) };
    rows[1].mark = { at: new Date(EVENING + 1) };
    const { at, record, sent } = setup(rows);
    record.listedAt = new Date(EVENING - 30_000);
    expect(await at(EVENING + 2)).toBe(1);
    expect(sent.map((one) => one.title)).toEqual(['Matter b']);
    expect(record.pushed.filter((one) => one.seen).map((one) => one.key)).toEqual([key('a')]);
  });

  it('pushes a matter again only when its deadline moves to another day, once a day at most', async () => {
    const rows = [row('a', new Date('2026-12-27T10:00:00Z'))];
    const { at } = setup(rows);
    expect(await at(EVENING)).toBe(1);
    rows[0].deadline = new Date('2026-12-27T11:00:00Z');
    expect(await at(new Date('2026-12-27T07:00:00Z').getTime())).toBe(0);
    rows[0].deadline = new Date('2026-12-28T06:00:00Z');
    expect(await at(new Date('2026-12-27T09:00:00Z').getTime())).toBe(1);
    rows[0].deadline = new Date('2026-12-29T06:00:00Z');
    expect(await at(new Date('2026-12-27T10:00:00Z').getTime())).toBe(0);
  });

  it('hides a title with a link, a phone number or an account to pay', async () => {
    const titles = [
      'Confirm at https://exchange.example/x',
      'Call +39 333 123 4567',
      'Pay IT60X0542811101000000123456',
    ];
    for (const title of titles) {
      const { at, sent } = setup([row('a', CONVERSION, { title })]);
      await at(EVENING);
      expect(sent[0]).toMatchObject({ hidden: true });
      expect(sent[0]).not.toHaveProperty('title');
    }
  });

  it('counts no list read more than a day before the deadline as seen', async () => {
    const { at, record } = setup([row('a', CONVERSION, { mark: { at: new Date(0) } })]);
    record.listedAt = new Date(CONVERSION.getTime() - 25 * 3600_000);
    expect(await at(EVENING)).toBe(1);
  });
});
