const mongoose = require('mongoose');
const { MongoMemoryServer } = require('mongodb-memory-server');
const { createModels } = require('@librechat/data-schemas');
const {
  buildDigest,
  digestCollections,
  MAX_TOPICS,
  MAX_MEMORY,
  MAX_SCHEDULES,
  MAX_THREADS,
  ENDED_CHARS,
} = require('../digest');
const { computeSet, acceptPrompts, restates, promptFor } = require('../compute');
const { createQuickPromptsJob, QUIET_MS, MIN_INTERVAL_MS } = require('../job');
const { promptsFor, HARD_LIMIT_MS } = require('../read');
const { quickPromptsConfig } = require('../config');
const { clearSet } = require('../store');
const { setMatterState } = require('~/server/services/matters');
const { loadPerson } = require('..');

const MINUTE = 60 * 1000;
const DAY = 24 * 60 * MINUTE;
const ROOT = 'agent_root';
const CLIENT = 'agent_client';
const ALICE = new mongoose.Types.ObjectId();
const BOB = new mongoose.Types.ObjectId();

let server;
let db;
let sets;

const convo = (user, title, ageMs, now, agent = ROOT) => ({
  conversationId: `c-${Math.random()}`,
  user: String(user),
  title,
  agent_id: agent,
  updatedAt: new Date(now - ageMs),
});

beforeAll(async () => {
  server = await MongoMemoryServer.create();
  await mongoose.connect(server.getUri());
  createModels(mongoose);
  db = digestCollections(mongoose.connection);
  sets = mongoose.connection.collection('quickprompts');
  await sets.createIndex({ user: 1 }, { unique: true });
});

afterAll(async () => {
  await mongoose.disconnect();
  await server.stop();
});

beforeEach(async () => {
  await Promise.all(
    [
      db.conversations,
      db.schedules,
      db.scheduleruns,
      db.messages,
      sets,
      mongoose.connection.collection('matters'),
    ].map((c) => c.deleteMany({})),
  );
});

const sources = (overrides = {}) => ({
  listMemory: jest.fn().mockResolvedValue([]),
  ...overrides,
});

describe('the digest', () => {
  const now = Date.now();
  const base = { now, max: 4, model: 'p/m', rootAgentId: ROOT };

  it("is bounded in every part and reads nothing of a conversation's own record but its title", async () => {
    const rows = [];
    for (let i = 0; i < 60; i += 1) {
      rows.push(convo(ALICE, `Topic ${i}`, i * 1000, now));
    }
    rows.push(convo(ALICE, 'Too old', 31 * DAY, now));
    rows.push({ ...convo(ALICE, 'With a body', 1000, now), messages: ['x'], text: 'secret body' });
    await db.conversations.insertMany(rows);
    const memory = Array.from({ length: 50 }, (_, i) => ({ id: `m${i}`, text: `Fact ${i}` }));
    const { items } = await buildDigest({
      ...base,
      user: { id: String(ALICE) },
      db,
      sources: sources({
        listMemory: jest.fn().mockResolvedValue(memory),
      }),
    });
    expect(items.filter((i) => i.kind === 'topic')).toHaveLength(MAX_TOPICS);
    expect(items.filter((i) => i.kind === 'memory')).toHaveLength(MAX_MEMORY);
    expect(JSON.stringify(items)).not.toMatch(/Too old|secret body/);
  });

  it("never carries a second person's conversations or schedules, or a client voice's", async () => {
    await db.conversations.insertMany([
      { ...convo(ALICE, 'Alice stripe retries', 1000, now), conversationId: 'c-alice' },
      { ...convo(BOB, 'Bob private plans', 1000, now), conversationId: 'c-bob' },
      { ...convo(ALICE, 'Client work for Acme', 1000, now, CLIENT), conversationId: 'c-acme' },
    ]);
    const said = (conversationId, user, text, isCreatedByUser = true) => ({
      conversationId,
      user: String(user),
      isCreatedByUser,
      createdAt: new Date(now - MINUTE),
      text,
    });
    await db.messages.insertMany([
      said('c-alice', ALICE, 'Retry the Stripe webhook'),
      said('c-alice', BOB, 'Bob reply in her thread', false),
      said('c-bob', BOB, 'Bob asks privately'),
      said('c-acme', ALICE, 'Acme contract terms'),
    ]);
    await db.schedules.insertMany([
      {
        id: 'sa',
        user: ALICE,
        agent_id: ROOT,
        name: 'Alice weekly',
        enabled: true,
        nextRunAt: new Date(now + MINUTE),
      },
      {
        id: 'sb',
        user: BOB,
        agent_id: ROOT,
        name: 'Bob weekly',
        enabled: true,
        nextRunAt: new Date(now + MINUTE),
      },
      {
        id: 'sc',
        user: ALICE,
        agent_id: CLIENT,
        name: 'Client report',
        enabled: true,
        nextRunAt: new Date(now + MINUTE),
      },
    ]);
    await db.scheduleruns.insertOne({
      scheduleId: 'sb',
      user: BOB,
      status: 'error',
      scheduledFor: new Date(now - MINUTE),
    });
    const { items } = await buildDigest({
      ...base,
      user: { id: String(ALICE) },
      db,
      sources: sources(),
    });
    const text = JSON.stringify(items);
    expect(text).toContain('Alice stripe retries');
    expect(text).toContain('Alice weekly');
    expect(text).not.toMatch(/Bob|Acme|Client report/);
    expect(items.find((item) => item.ref === 'c-alice')).toMatchObject({
      asked: 'Retry the Stripe webhook',
    });
    expect(items.find((item) => item.ref === 'c-alice')).not.toHaveProperty('ended');
  });

  it('names a failed, a stopped and a due schedule, failed first, at most five', async () => {
    await db.schedules.insertMany(
      Array.from({ length: 8 }, (_, i) => ({
        id: `s${i}`,
        user: ALICE,
        agent_id: ROOT,
        name: `Due ${i}`,
        enabled: true,
        nextRunAt: new Date(now + MINUTE),
      })),
    );
    await db.scheduleruns.insertOne({
      scheduleId: 's7',
      user: ALICE,
      status: 'error',
      scheduledFor: new Date(now - DAY),
    });
    const { items } = await buildDigest({
      ...base,
      user: { id: String(ALICE) },
      db,
      sources: sources(),
    });
    const schedules = items.filter((i) => i.kind === 'schedule');
    expect(schedules).toHaveLength(MAX_SCHEDULES);
    expect(schedules[0]).toMatchObject({ ref: 's7', state: 'failed' });
  });

  it('skips a source that fails and keeps the rest', async () => {
    await db.conversations.insertOne(convo(ALICE, 'Only topic', 1000, now));
    const warn = jest.fn();
    const { items } = await buildDigest({
      ...base,
      user: { id: String(ALICE) },
      db,
      warn,
      sources: sources({
        listMemory: jest.fn().mockRejectedValue(new Error('memory answered 503')),
      }),
    });
    expect(items).toHaveLength(1);
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('memory'));
  });

  it('changes its hash with the setting and the model, not with the clock', async () => {
    await db.conversations.insertOne(convo(ALICE, 'Stable', 1000, now));
    const digest = (args) =>
      buildDigest({ ...base, user: { id: String(ALICE) }, db, sources: sources(), ...args });
    const a = await digest({});
    const again = await digest({ now: now + 5 * MINUTE });
    expect(again.hash).toBe(a.hash);
    expect((await digest({ max: 3 })).hash).not.toBe(a.hash);
    expect((await digest({ model: 'p/other' })).hash).not.toBe(a.hash);
  });

  it('keeps the newest conversation of a topic for its follow-up, moves the hash with new activity, and shows the model neither', async () => {
    const older = { ...convo(ALICE, 'Stripe retries', 2 * DAY, now), conversationId: 'c-old' };
    const newer = { ...convo(ALICE, 'Stripe retries', MINUTE, now), conversationId: 'c-new' };
    await db.conversations.insertMany([older, newer]);
    const digest = () =>
      buildDigest({ ...base, user: { id: String(ALICE) }, db, sources: sources() });
    const first = await digest();
    expect(first.items).toEqual([
      expect.objectContaining({ kind: 'topic', ref: 'c-new', title: 'Stripe retries', count: 2 }),
    ]);
    expect(promptFor(first.items, 4).user).not.toMatch(/c-new|"at"/);
    await db.conversations.updateOne(
      { conversationId: 'c-new' },
      { $set: { updatedAt: new Date(now) } },
    );
    expect((await digest()).hash).not.toBe(first.hash);
  });

  it("shows where the newest conversations stand: their first request and the end of the last reply, the person's own only", async () => {
    const rows = Array.from({ length: MAX_THREADS + 2 }, (_, i) => ({
      ...convo(ALICE, `Thread ${i}`, (i + 1) * MINUTE, now),
      conversationId: `c-${i}`,
    }));
    rows.push({ ...convo(ALICE, 'Long ago', 20 * DAY, now), conversationId: 'c-old' });
    await db.conversations.insertMany(rows);
    const message = (conversationId, user, isCreatedByUser, at, fields) => ({
      conversationId,
      user: String(user),
      isCreatedByUser,
      createdAt: new Date(now - at),
      ...fields,
    });
    const long = `${'filler '.repeat(200)}so the next step is to send it`;
    await db.messages.insertMany([
      message('c-0', ALICE, true, 10 * MINUTE, { text: 'Draft the mail to the bank' }),
      message('c-0', ALICE, false, 9 * MINUTE, { text: 'Here is a first draft' }),
      message('c-0', ALICE, true, 8 * MINUTE, { text: 'Make it shorter' }),
      message('c-0', ALICE, false, 7 * MINUTE, {
        text: '',
        tokenCount: 90,
        content: [
          { type: 'think', think: 'private reasoning' },
          { type: 'tool_call', tool_call: { name: 'x' } },
          { type: 'text', text: long },
        ],
      }),
      message('c-0', ALICE, false, 6 * MINUTE, { text: 'It failed', error: true }),
      message('c-0', BOB, false, 5 * MINUTE, { text: 'Bob wrote this' }),
      message('c-1', ALICE, false, 3 * MINUTE, { text: 'Sent it to [REDACTED:email] as asked' }),
      message('c-old', ALICE, true, 20 * DAY, { text: 'An old request' }),
      // The tenth newest conversation, past the bound of conversations whose messages are read.
      message(`c-${MAX_THREADS + 1}`, ALICE, true, MINUTE, { text: 'Beyond the bound' }),
    ]);
    const { items } = await buildDigest({
      ...base,
      user: { id: String(ALICE) },
      db,
      sources: sources(),
    });
    const first = items.find((item) => item.ref === 'c-0');
    expect(first.asked).toBe('Draft the mail to the bank');
    expect(first.ended.length).toBeLessThanOrEqual(ENDED_CHARS);
    expect(first.ended.endsWith('so the next step is to send it')).toBe(true);
    const text = JSON.stringify(items);
    expect(text).not.toMatch(
      /private reasoning|It failed|Bob wrote this|An old request|Beyond the bound/,
    );
    expect(items.filter((item) => item.asked != null || item.ended != null)).toHaveLength(1);
    // A reply carrying a redaction mark is left out whole.
    expect(items.find((item) => item.ref === 'c-1')).not.toHaveProperty('ended');
  });

  it('gives a chat that ends with a note the system posted the same state as without it', async () => {
    await db.conversations.insertOne({
      ...convo(ALICE, 'Invoice', MINUTE, now),
      conversationId: 'c-note',
    });
    const message = (at, fields) => ({
      conversationId: 'c-note',
      user: String(ALICE),
      isCreatedByUser: false,
      createdAt: new Date(now - at),
      ...fields,
    });
    const part = (text) => ({ text: '', content: [{ type: 'text', text }] });
    await db.messages.insertMany([
      message(10 * MINUTE, { isCreatedByUser: true, text: 'Get the invoice' }),
      message(9 * MINUTE, { ...part('The invoice is ready to send'), tokenCount: 12 }),
    ]);
    const state = async () => {
      const { items } = await buildDigest({
        ...base,
        user: { id: String(ALICE) },
        db,
        sources: sources(),
      });
      const { asked, ended } = items[0];
      return { asked, ended };
    };
    const without = await state();
    expect(without.ended).toBe('The invoice is ready to send');
    await db.messages.insertMany([
      // One posted before the mark existed, one posted with it.
      message(8 * MINUTE, part('Handoff on `work` closed: done. Resuming.')),
      message(7 * MINUTE, { ...part('Handoff su `work` chiuso.'), metadata: { note: true } }),
    ]);
    expect(await state()).toEqual(without);
  });
});

describe('what a model answer becomes', () => {
  const items = [
    { id: 't1', kind: 'topic', ref: 'c-1', title: 'A', count: 3 },
    { id: 't2', kind: 'topic', ref: 'c-2', title: 'B', count: 1 },
    { id: 'r1', kind: 'schedule', ref: 'sch-1', name: 'R' },
    { id: 'm1', kind: 'memory', text: 'x' },
  ];

  it('never pads to the maximum and never exceeds it', () => {
    const answer = [
      { item: 't1', text: 'One' },
      { item: 't2', text: 'Two' },
      { item: 'r1', text: 'Three' },
      { item: 'm1', text: 'Four' },
    ];
    expect(acceptPrompts(answer, items, 3)).toHaveLength(3);
    expect(acceptPrompts([{ item: 't1', text: 'Only one' }], items, 4)).toHaveLength(1);
    expect(acceptPrompts([], items, 4)).toEqual([]);
  });

  it('drops what the digest does not support', () => {
    const long = 'x'.repeat(121);
    const exact = 'y'.repeat(120);
    const out = acceptPrompts(
      [
        { item: 'zz', text: 'About nothing in the digest' },
        { item: 't1', text: long },
        { item: 't2', text: 'Has [REDACTED:email] in it' },
        { item: 'm1', text: exact },
        { item: 'm1', text: 'A second prompt for the same item' },
        { item: 'r1', text: '   ' },
      ],
      items,
      4,
    );
    expect(out).toEqual([{ text: exact, source: 'related', kind: 'memory' }]);
  });

  it('labels by the item, never by the model: waiting for a schedule, a follow-up for a conversation, related for a memory', () => {
    const out = acceptPrompts(
      [
        { item: 'r1', text: 'Continue the schedule' },
        { item: 't1', text: 'Take the first one further' },
        { item: 'm1', text: 'Use what you know' },
      ],
      items,
      4,
    );
    expect(out.map((p) => p.source)).toEqual(['waiting', 'followup', 'related']);
    expect(out[0]).toMatchObject({ ref: 'sch-1', origin: 'R' });
    expect(out[1]).toMatchObject({ ref: 'c-1', origin: 'A' });
    expect(out[2]).not.toHaveProperty('origin');
  });

  // The owner's set of 2026-11-28: every prompt was a title of the digest rewritten as a request.
  const restated = [
    [
      'Prima frase sezione regole UI',
      'Aiutami a scrivere la prima frase della sezione sulle regole UI',
    ],
    [
      'Test profili browser LinkedIn',
      'Rivediamo i test dei profili browser per LinkedIn e cosa non funziona',
    ],
    ['Bozza email di test ENG-911', 'Scrivi una bozza di email di test per il ticket ENG-911'],
    ['Prova tecnica ENG-767 pull request', 'Controlla la pull request della prova tecnica ENG-767'],
  ];
  const followUps = [
    ['Bozza email di test ENG-911', "Allega il PDF alla bozza per ENG-911 e preparala per l'invio"],
    [
      'Prima frase sezione regole UI',
      'Scrivi il resto della sezione sulle regole UI partendo dalla prima frase',
    ],
    [
      'Test profili browser LinkedIn',
      'Cosa resta aperto tra i test dei profili LinkedIn e la prova ENG-767?',
    ],
    [
      'Stripe webhook retries',
      'Ship the retry fix for the Stripe webhook and watch the next failure',
    ],
  ];

  it.each(restated)('drops a prompt that restates "%s"', (title, text) => {
    expect(restates(text, title)).toBe(true);
    const digestItems = [{ id: 't1', kind: 'topic', ref: 'c-1', title, count: 1 }];
    expect(acceptPrompts([{ item: 't1', text }], digestItems, 4)).toEqual([]);
  });

  it.each(followUps)('keeps a follow-up of "%s"', (title, text) => {
    expect(restates(text, title)).toBe(false);
  });

  it('drops a restatement of any conversation of the digest, not only the item it names', () => {
    const digestItems = [
      { id: 't1', kind: 'topic', ref: 'c-1', title: 'Bozza email di test ENG-911', count: 1 },
      { id: 'm1', kind: 'memory', text: 'Works on LOR tickets' },
    ];
    const text = 'Scrivi una bozza di email di test per il ticket ENG-911';
    expect(acceptPrompts([{ item: 'm1', text }], digestItems, 4)).toEqual([]);
  });

  it("drops a prompt that shortens the person's first request in a conversation", () => {
    const digestItems = [
      {
        id: 't1',
        kind: 'topic',
        ref: 'c-1',
        title: 'Mail apertura conto',
        asked:
          'Scrivi una mail alla banca per aprire il conto aziendale con la visura camerale e lo statuto in allegato',
        ended:
          'Ecco la bozza. Vuoi che aggiunga anche il documento di identità del legale rappresentante?',
        count: 1,
      },
    ];
    expect(
      acceptPrompts(
        [{ item: 't1', text: 'Scrivi la mail alla banca per aprire il conto aziendale' }],
        digestItems,
        4,
      ),
    ).toEqual([]);
    expect(
      acceptPrompts(
        [{ item: 't1', text: "Sì, aggiungi il documento d'identità del legale rappresentante" }],
        digestItems,
        4,
      ),
    ).toEqual([
      expect.objectContaining({ source: 'followup', ref: 'c-1', origin: 'Mail apertura conto' }),
    ]);
  });
});

describe("computing one person's set", () => {
  const config = { max: 4, model: 'p/m' };
  const digest = { hash: 'h1', items: [{ id: 't1', kind: 'topic', title: 'A', count: 1 }] };
  const answer = JSON.stringify({ prompts: [{ item: 't1', text: 'Pick up A' }] });
  const run = async (overrides = {}) => {
    const complete = overrides.complete ?? jest.fn().mockResolvedValue({ text: answer });
    const existing = await sets.findOne({ user: String(ALICE) });
    const result = await computeSet({
      user: { id: String(ALICE) },
      digest,
      config,
      existing,
      coveredUntil: new Date(),
      now: Date.now(),
      collection: sets,
      complete,
      ...overrides,
    });
    return { result, complete };
  };

  it('stops before the model when the digest did not change', async () => {
    const first = await run();
    expect(first.result).toMatchObject({ outcome: 'written', count: 1 });
    const second = await run();
    expect(second.result.outcome).toBe('unchanged');
    expect(second.complete).not.toHaveBeenCalled();
    const doc = await sets.findOne({ user: String(ALICE) });
    expect(doc.prompts).toHaveLength(1);
  });

  it('calls nothing and writes an empty set for a digest with no item', async () => {
    const complete = jest.fn();
    const { result } = await run({ digest: { hash: 'h0', items: [] }, complete });
    expect(result.outcome).toBe('empty');
    expect(complete).not.toHaveBeenCalled();
  });

  it('keeps the old set when the model answers nonsense', async () => {
    await run();
    const changed = { hash: 'h2', items: digest.items };
    await expect(
      run({ digest: changed, complete: jest.fn().mockResolvedValue({ text: 'not json' }) }),
    ).rejects.toThrow();
    expect((await sets.findOne({ user: String(ALICE) })).prompts).toHaveLength(1);
  });

  it('writes nothing for a person who cleared, even if the model was answering meanwhile', async () => {
    const complete = jest.fn(async () => {
      await clearSet(String(ALICE));
      return { text: answer };
    });
    await run({ complete });
    const doc = await sets.findOne({ user: String(ALICE) });
    expect(doc).toMatchObject({ cleared: true, prompts: [] });
  });
});

describe('the job', () => {
  const user = { _id: String(ALICE), id: String(ALICE), email: 'a@example.com' };
  const make = (clock, complete, extra = {}) =>
    createQuickPromptsJob({
      getConfig: () => ({ max: 4, model: 'p/m', fallback: [] }),
      getCollection: async () => sets,
      getDb: () => db,
      loadUser: async (id) => (id === String(ALICE) ? user : { ...user, _id: id, id }),
      rootVoiceOf: async () => ({ voice: 'vera', agentId: ROOT }),
      sources: sources(),
      complete,
      now: () => clock.t,
      log: { info: jest.fn(), warn: jest.fn() },
      ...extra,
    });
  /** A prompt that repeats a title is dropped and writes no matter, so this one does not. */
  const answer = {
    text: JSON.stringify({ prompts: [{ item: 't1', text: 'Reconcile the unmatched payouts' }] }),
  };

  it("computes nothing and calls no model for a person Vera's rounds look for", async () => {
    const clock = { t: Date.now() };
    await db.conversations.insertOne(convo(ALICE, 'Payouts', 2 * QUIET_MS, clock.t));
    const complete = jest.fn();
    const [ran] = await make(clock, complete, { engineOn: async () => true }).tick();
    expect(ran.outcome).toBe('rounds_on');
    expect(complete).not.toHaveBeenCalled();
  });

  it('waits for 30 quiet minutes, runs once, and not again within the hour or without new activity', async () => {
    const clock = { t: Date.now() };
    await db.conversations.insertOne(convo(ALICE, 'Stripe', 5 * MINUTE, clock.t));
    const complete = jest.fn().mockResolvedValue(answer);
    const job = make(clock, complete);
    expect((await job.tick())[0].outcome).toBe('active');
    expect(complete).not.toHaveBeenCalled();

    clock.t += QUIET_MS;
    expect((await job.tick())[0].outcome).toBe('written');
    expect(complete).toHaveBeenCalledTimes(1);

    clock.t += MIN_INTERVAL_MS + MINUTE;
    expect((await job.tick())[0].outcome).toBe('nothing_new');

    // New activity, quiet again, but the hash of the digest moved with the new title: one more call, no sooner than the hour.
    await db.conversations.insertOne(convo(ALICE, 'Another topic', 31 * MINUTE, clock.t));
    expect((await job.tick())[0].outcome).toBe('written');
    expect(complete).toHaveBeenCalledTimes(2);
  });

  it('stops before the model when new activity leaves the digest unchanged', async () => {
    const clock = { t: Date.now() };
    await db.conversations.insertOne(convo(ALICE, 'Stripe', 40 * MINUTE, clock.t));
    const complete = jest.fn().mockResolvedValue(answer);
    const job = make(clock, complete);
    expect((await job.tick())[0].outcome).toBe('written');
    clock.t += MIN_INTERVAL_MS + MINUTE;
    // A client voice's conversation is activity, but the digest does not read it: same hash, no call.
    await db.conversations.insertOne(convo(ALICE, 'Client thing', 31 * MINUTE, clock.t, CLIENT));
    expect((await job.tick())[0].outcome).toBe('unchanged');
    expect(complete).toHaveBeenCalledTimes(1);
    clock.t += MIN_INTERVAL_MS + MINUTE;
    expect((await job.tick())[0].outcome).toBe('nothing_new');
  });

  it('skips a person idle for more than 7 days, and a person who cleared', async () => {
    const clock = { t: Date.now() };
    await db.conversations.insertMany([
      convo(ALICE, 'Old news', 8 * DAY, clock.t),
      convo(BOB, 'Bob works', 2 * 60 * MINUTE, clock.t),
    ]);
    await clearSet(String(BOB));
    const complete = jest.fn().mockResolvedValue(answer);
    const outcomes = await make(clock, complete).tick();
    expect(outcomes.map((o) => o.userId)).toEqual([String(BOB)]);
    expect(outcomes[0].outcome).toBe('cleared');
    expect(complete).not.toHaveBeenCalled();
  });

  it('retries a failed refresh at the next slot, not at the next tick', async () => {
    const clock = { t: Date.now() };
    await db.conversations.insertOne(convo(ALICE, 'Stripe', 2 * 60 * MINUTE, clock.t));
    const complete = jest
      .fn()
      .mockRejectedValueOnce(new Error('provider 503'))
      .mockResolvedValue(answer);
    const job = make(clock, complete);
    expect((await job.tick())[0].outcome).toBe('failed');
    clock.t += 5 * MINUTE;
    expect((await job.tick())[0].outcome).toBe('too_soon');
    clock.t += MIN_INTERVAL_MS;
    expect((await job.tick())[0].outcome).toBe('written');
  });

  it('does not propose a refused matter again, and settles one that stopped waiting', async () => {
    const clock = { t: Date.now() };
    const matters = mongoose.connection.collection('matters');
    await db.conversations.insertOne(convo(ALICE, 'Stripe', 2 * 60 * MINUTE, clock.t));
    await db.schedules.insertOne({
      id: 'sa',
      user: ALICE,
      agent_id: ROOT,
      name: 'Weekly report',
      enabled: false,
      disabledReason: 'failures',
    });
    const complete = jest.fn().mockResolvedValue({
      text: JSON.stringify({
        prompts: [
          { item: 's1', text: 'Turn the report back on' },
          { item: 't1', text: 'Pick up where we left' },
        ],
      }),
    });
    const job = make(clock, complete);
    expect((await job.tick())[0].outcome).toBe('written');
    const [schedule, topic] = (await sets.findOne({ user: String(ALICE) })).prompts;
    await setMatterState(String(ALICE), topic.matter, 'refused');

    const screen = await promptsFor({
      user,
      config: { max: 4, fallback: [] },
      now: clock.t,
      deps: {
        getSet: async (id) => sets.findOne({ user: id }),
        closedKeys: require('~/server/services/matters').closedKeys,
        schedules: db.schedules,
        conversations: db.conversations,
      },
    });
    expect(screen.prompts.map((p) => p.text)).toEqual(['Turn the report back on']);

    // The next day: the schedule runs again and something else moved.
    clock.t += DAY;
    await db.schedules.updateOne({ id: 'sa' }, { $set: { enabled: true, disabledReason: null } });
    await db.conversations.insertOne(convo(ALICE, 'Another topic', 31 * MINUTE, clock.t));
    complete.mockResolvedValue({ text: '{"prompts":[]}' });
    await job.tick();
    const shown = complete.mock.calls[1][0].user;
    expect(shown).toContain('Another topic');
    expect(shown).not.toContain('Stripe');
    expect(await matters.findOne({ key: schedule.matter })).toMatchObject({
      state: 'settled',
      over: true,
    });
  });

  it('keeps no matter of a person who cleared while the model was answering', async () => {
    const clock = { t: Date.now() };
    await db.conversations.insertOne(convo(ALICE, 'Stripe', 2 * 60 * MINUTE, clock.t));
    const complete = jest.fn(async () => {
      await clearSet(String(ALICE));
      return answer;
    });
    await make(clock, complete).tick();
    expect(await mongoose.connection.collection('matters').countDocuments()).toBe(0);
  });

  it('leaves nothing of a person whose account is deleted during the pass', async () => {
    const clock = { t: Date.now() };
    const users = mongoose.connection.collection('users');
    await users.insertOne({ _id: ALICE, email: 'a@example.com', role: 'USER' });
    await db.conversations.insertOne(convo(ALICE, 'Stripe', 2 * 60 * MINUTE, clock.t));
    // A deletion begins while the model answers; its erasure has nothing of this pass to remove yet.
    const complete = jest.fn(async () => {
      await users.updateOne(
        { _id: ALICE },
        { $set: { agentTriggerDeletionStartedAt: new Date() } },
      );
      await sets.deleteOne({ user: String(ALICE) });
      return answer;
    });
    await make(clock, complete, { loadUser: loadPerson }).tick();
    expect(complete).toHaveBeenCalledTimes(1);
    expect(await mongoose.connection.collection('matters').countDocuments()).toBe(0);
    expect(await sets.countDocuments()).toBe(0);
    await users.deleteMany({});
  });

  it('keeps no matter of a chat deleted while the model was answering', async () => {
    const clock = { t: Date.now() };
    await db.conversations.insertMany([
      { ...convo(ALICE, 'Stripe', 2 * 60 * MINUTE, clock.t), conversationId: 'c-gone' },
      { ...convo(ALICE, 'Invoice', 3 * 60 * MINUTE, clock.t), conversationId: 'c-kept' },
    ]);
    // The deletion removes the chat, then its matters; here none is written yet.
    const complete = jest.fn(async () => {
      await db.conversations.deleteOne({ conversationId: 'c-gone' });
      return {
        text: JSON.stringify({
          prompts: [
            { item: 't1', text: 'Reconcile the unmatched payouts' },
            { item: 't2', text: 'Chase whoever has not paid yet' },
          ],
        }),
      };
    });
    await make(clock, complete).tick();
    const left = await mongoose.connection.collection('matters').find().toArray();
    expect(left.map((matter) => matter.sources)).toEqual([[{ kind: 'topic', ref: 'c-kept' }]]);
  });

  it('does nothing without a model', async () => {
    const clock = { t: Date.now() };
    await db.conversations.insertOne(convo(ALICE, 'Stripe', 2 * 60 * MINUTE, clock.t));
    const complete = jest.fn();
    const job = make(clock, complete, { getConfig: () => ({ max: 4, model: null, fallback: [] }) });
    expect(await job.tick()).toEqual([]);
    expect(await sets.countDocuments({})).toBe(0);
  });
});

describe("where Vera's rounds are on for the person", () => {
  const config = { max: 4, fallback: ['First fixed'] };
  const deps = (history, doc) => ({
    engineOn: true,
    getSet: async () => doc,
    closedKeys: async () => new Set(),
    hasHistory: async () => history,
    schedules: {},
    conversations: {},
  });
  const doc = { computedAt: new Date(), prompts: [{ text: 'Old', source: 'followup' }] };

  it("shows no set of the job's, and the fixed prompts to a person with no history", async () => {
    const read = (history) =>
      promptsFor({ user: { id: 'a' }, config, now: Date.now(), deps: deps(history, doc) });
    expect((await read(true)).prompts).toEqual([]);
    expect((await read(false)).prompts).toEqual([{ text: 'First fixed', source: null }]);
  });
});

describe('what the screen reads', () => {
  const now = Date.now();
  const user = { _id: String(ALICE), id: String(ALICE) };
  const config = { max: 2, fallback: ['First fixed', 'Second fixed', 'Third fixed'] };
  const deps = (over = {}) => ({
    getSet: async (id) => sets.findOne({ user: id }),
    hasHistory: async (id) => (await db.conversations.findOne({ user: id })) != null,
    schedules: db.schedules,
    conversations: db.conversations,
    ...over,
  });
  const put = (prompts, ageMs = 0) =>
    sets.insertOne({ user: String(ALICE), prompts, computedAt: new Date(now - ageMs) });

  it("shows the tenant's fixed prompts, up to the maximum, to a person with no history", async () => {
    const out = await promptsFor({ user, config, now, deps: deps() });
    expect(out).toEqual({
      origin: 'tenant',
      prompts: [
        { text: 'First fixed', source: null },
        { text: 'Second fixed', source: null },
      ],
    });
  });

  it('shows nothing, not the fixed prompts, to a person with history and no set yet', async () => {
    await db.conversations.insertOne(convo(ALICE, 'Something', MINUTE, now));
    expect((await promptsFor({ user, config, now, deps: deps() })).prompts).toEqual([]);
  });

  it('never shows more than the maximum, even when the setting was lowered after the set was written', async () => {
    await put(['a', 'b', 'c'].map((text) => ({ text, source: 'related', kind: 'memory' })));
    expect((await promptsFor({ user, config, now, deps: deps() })).prompts).toHaveLength(2);
  });

  it('keeps a set between 1 and 7 days old without a marker and drops it past 7 days', async () => {
    await put([{ text: 'Still right', source: 'related', kind: 'memory' }], 3 * DAY);
    expect((await promptsFor({ user, config, now, deps: deps() })).prompts).toEqual([
      { text: 'Still right', source: 'related' },
    ]);
    await sets.deleteMany({});
    await put([{ text: 'Too old', source: 'related', kind: 'memory' }], HARD_LIMIT_MS + MINUTE);
    expect((await promptsFor({ user, config, now, deps: deps() })).prompts).toEqual([]);
  });

  it('drops a prompt whose schedule is gone and a run prompt written by an earlier version, and keeps the rest', async () => {
    await db.schedules.insertOne({
      id: 'alive',
      user: ALICE,
      agent_id: ROOT,
      name: 'x',
      enabled: true,
    });
    await put([
      { text: 'Run of an earlier version', source: 'waiting', kind: 'run', ref: 'run-1' },
      { text: 'Schedule alive', source: 'waiting', kind: 'schedule', ref: 'alive' },
      { text: 'Schedule gone', source: 'waiting', kind: 'schedule', ref: 'gone' },
      { text: 'Memory', source: 'related', kind: 'memory' },
    ]);
    const out = await promptsFor({ user, config: { ...config, max: 8 }, now, deps: deps() });
    expect(out.prompts.map((p) => p.text)).toEqual(['Schedule alive', 'Memory']);
  });

  it('keeps a follow-up while its conversation stands where it was, with its conversation, and drops it once it moved on or is gone', async () => {
    await db.conversations.insertMany([
      { ...convo(ALICE, 'Still', 2 * DAY, now), conversationId: 'c-still' },
      { ...convo(ALICE, 'Moved', 0, now), conversationId: 'c-moved' },
      { ...convo(BOB, 'Not hers', 2 * DAY, now), conversationId: 'c-bob' },
    ]);
    await put(
      [
        {
          text: 'Go on with Still',
          source: 'followup',
          kind: 'topic',
          ref: 'c-still',
          origin: 'Still',
        },
        {
          text: 'Go on with Moved',
          source: 'followup',
          kind: 'topic',
          ref: 'c-moved',
          origin: 'Moved',
        },
        {
          text: 'Go on with Gone',
          source: 'followup',
          kind: 'topic',
          ref: 'c-gone',
          origin: 'Gone',
        },
        { text: 'Go on with Bob', source: 'followup', kind: 'topic', ref: 'c-bob', origin: 'Bob' },
      ],
      DAY,
    );
    const out = await promptsFor({ user, config: { ...config, max: 8 }, now, deps: deps() });
    expect(out.prompts).toEqual([
      { text: 'Go on with Still', source: 'followup', origin: 'Still', conversationId: 'c-still' },
    ]);
  });

  it('draws nothing of a set written before ENG-973, whose kinds this version does not draw', async () => {
    await put([
      { text: 'Old wording', source: 'recent', kind: 'topic' },
      { text: 'Old again', source: 'again', kind: 'topic' },
    ]);
    expect((await promptsFor({ user, config, now, deps: deps() })).prompts).toEqual([]);
  });

  it('shows nothing to a person who cleared, and a cleared person keeps nothing', async () => {
    await put([{ text: 'Old', source: 'related', kind: 'memory' }]);
    await clearSet(String(ALICE));
    expect(await promptsFor({ user, config, now, deps: deps() })).toEqual({
      prompts: [],
      origin: 'person',
    });
    expect(await sets.findOne({ user: String(ALICE) })).toMatchObject({
      prompts: [],
      cleared: true,
    });
  });

  it('reads the tenant file value defensively', () => {
    process.env.TENANT_QUICK_PROMPTS = JSON.stringify({
      max: 99,
      model: 'p/m',
      fallback: ['a', '', 7, 'b'.repeat(200)],
    });
    const parsed = quickPromptsConfig();
    expect(parsed.max).toBe(8);
    expect(parsed.fallback).toHaveLength(2);
    expect(parsed.fallback[1]).toHaveLength(120);
    process.env.TENANT_QUICK_PROMPTS = 'not json';
    expect(quickPromptsConfig()).toBeNull();
    delete process.env.TENANT_QUICK_PROMPTS;
    expect(quickPromptsConfig()).toBeNull();
  });
});
