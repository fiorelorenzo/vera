const mongoose = require('mongoose');
const { MongoMemoryServer } = require('mongodb-memory-server');
const { createModels, createMethods } = require('@librechat/data-schemas');
const { createInitiativeCheck } = require('../check');
const { runVisits } = require('../visits');

const HOUR = 60 * 60 * 1000;
/** 08:00 in Rome. */
const MORNING = Date.parse('2026-03-02T07:00:00Z');
const person = { id: 'alice', email: 'alice@example.com' };
const mail = { server: 'post', kind: 'mail' };
const board = { server: 'board', kind: 'tracker' };
const VOICES = [
  { id: 'chat', sources: [mail] },
  { id: 'acme', sources: [board] },
];

let server;
let store;
let checks;

beforeAll(async () => {
  server = await MongoMemoryServer.create();
  await mongoose.connect(server.getUri());
  createModels(mongoose);
  await mongoose.models.InitiativeCheck.init();
  store = createMethods(mongoose);
  checks = mongoose.connection.collection('initiativechecks');
});

afterAll(async () => {
  await mongoose.disconnect();
  await server.stop();
});

beforeEach(() => checks.deleteMany({}));

function setup(overrides = {}) {
  const world = { t: MORNING, items: { post: ['m1'], board: ['t1'], chats: [] }, down: new Set() };
  world.matters = new Set(['chat', 'acme']);
  world.lastPass = jest.fn().mockResolvedValue();
  const runRound = jest.fn().mockResolvedValue();
  const read = jest.fn(async (_voice, source) => {
    if (world.down.has(source.server)) {
      throw new Error('needs_sign_in');
    }
    return source.kind === 'chats'
      ? []
      : world.items[source.server].map((id) => ({ hash: id, id }));
  });
  read.heads = async (_source, ids) =>
    new Map(ids.map((id) => [id, { from: 'a@example.com', subject: `about ${id}` }]));
  const make = () =>
    createInitiativeCheck({
      candidates: async () => [person.id],
      loadPerson: async () => person,
      fetchInitiative: async () => ({ on: true, everyMinutes: 60 }),
      fetchSources: async () => VOICES,
      initiativeFor: async () => ({ runs: true, ref: 'p/m', account: null, everyMinutes: 60 }),
      zoneOf: async () => 'Europe/Rome',
      readerFor: async () => read,
      runRound,
      runLastPass: (...args) => world.lastPass(...args),
      hasMatters: async (_person, voice) => world.matters.has(voice),
      store,
      now: () => world.t,
      log: { info: jest.fn(), warn: jest.fn() },
      ...overrides,
    });
  const check = make();
  const after = async (ms) => {
    world.t += ms;
    runRound.mockClear();
    await check.tick();
    return runRound.mock.calls.map(([round]) => [round.voice.id, round.reason, round.news]);
  };
  return { world, check, make, runRound, read, after };
}

describe('the check for something new', () => {
  it('visits a page once a day after the sources, and a change starts a round of its voice with it', async () => {
    const visit = {
      key: 'work|buffer',
      server: 'browser-work',
      name: 'Buffer',
      profile: 'work',
      start: 'https://publish.buffer.com/',
      hosts: [],
      signedIn: true,
      stamp: 'a',
    };
    const page = { lines: ['+a', '+b'] };
    const visits = jest.fn(async () => ({ outcome: 'read', lines: page.lines }));
    const { after, read, runRound } = setup({
      fetchSources: async () => [VOICES[0], { ...VOICES[1], visits: [visit] }],
      visitPages: (args) => runVisits({ ...args, signIn: {}, now: () => Date.now() }),
    });
    read.page = visits;
    await after(0);
    for (let hour = 1; hour < 10; hour += 1) {
      expect(await after(HOUR)).toEqual([]);
    }
    expect(visits).toHaveBeenCalledTimes(1);
    page.lines = ['+a', '+b', '+c'];
    expect(await after(15 * HOUR)).toContainEqual(['acme', 'new', [{ kind: 'page', count: 1 }]]);
    expect(runRound.mock.calls.find(([round]) => round.voice.id === 'acme')[0].pages).toEqual([
      {
        server: 'browser-work',
        start: 'https://publish.buffer.com/',
        hosts: [],
        name: 'Buffer',
        ref: 'https://publish.buffer.com/#page:work',
        prefix: 'browser-work',
      },
    ]);
  });

  it("asks a round of every voice as the person's day starts, then none while nothing is new", async () => {
    const { after } = setup();
    expect(await after(0)).toEqual([
      ['chat', 'day', []],
      ['acme', 'day', []],
    ]);
    for (let hour = 1; hour < 16; hour += 1) {
      expect(await after(HOUR)).toEqual([]);
    }
  });

  it('asks one round, of its voice alone, for a new mail', async () => {
    const { world, after } = setup();
    await after(0);
    world.items.post = ['m2', 'm1'];
    expect(await after(HOUR)).toEqual([['chat', 'new', [{ kind: 'mail', count: 1 }]]]);
    expect(await after(HOUR)).toEqual([]);
  });

  it('waits for the start of the day where the person is, and reads nothing before the frequency passed', async () => {
    const { world, after, read } = setup();
    world.t = Date.parse('2026-03-02T03:00:00Z');
    expect(await after(0)).toEqual([]);
    read.mockClear();
    expect(await after(HOUR / 2)).toEqual([]);
    expect(read).not.toHaveBeenCalled();
    expect((await after(2 * HOUR)).map(([, reason]) => reason)).toEqual(['day', 'day']);
  });

  it('checks a person once when two heads tick at the same time', async () => {
    const { make, runRound } = setup();
    await Promise.all([make().tick(), make().tick()]);
    expect(runRound).toHaveBeenCalledTimes(2);
  });

  it('skips a source that cannot be read without losing what it had seen or stopping the others', async () => {
    const { world, after } = setup();
    await after(0);
    world.down.add('post');
    world.items.board = ['t2', 't1'];
    expect(await after(HOUR)).toEqual([['acme', 'new', [{ kind: 'tracker', count: 1 }]]]);
    world.down.clear();
    world.items.post = ['m2', 'm1'];
    expect(await after(HOUR)).toEqual([['chat', 'new', [{ kind: 'mail', count: 1 }]]]);
  });

  it('reads and moves nothing while the rounds wait for the plan, and finds the news afterwards', async () => {
    let waiting = false;
    const { world, after, read } = setup({
      initiativeFor: async () =>
        waiting
          ? { runs: false, reason: 'window', resetsAt: '2026-03-02T12:00:00Z' }
          : { runs: true, ref: 'p/m', account: null },
    });
    await after(0);
    waiting = true;
    world.items.post = ['m2', 'm1'];
    read.mockClear();
    expect(await after(HOUR)).toEqual([]);
    expect(read).not.toHaveBeenCalled();
    waiting = false;
    expect(await after(HOUR)).toEqual([['chat', 'new', [{ kind: 'mail', count: 1 }]]]);
  });

  it('keeps nothing of a person whose account was deleted during the check', async () => {
    let gone = false;
    const { check, runRound } = setup({ loadPerson: async () => (gone ? null : person) });
    runRound.mockImplementation(async () => {
      gone = true;
    });
    await check.tick();
    expect(await checks.countDocuments()).toBe(0);
  });

  it('checks once a local day from the morning on when the frequency is a day', async () => {
    const { world, after } = setup({
      fetchInitiative: async () => ({ on: true, everyMinutes: 24 * 60 }),
    });
    world.t = Date.parse('2026-03-02T01:00:00Z');
    expect(await after(0)).toEqual([]);
    expect((await after(5 * HOUR)).map(([, reason]) => reason)).toEqual(['day', 'day']);
    world.items.post = ['m2', 'm1'];
    expect(await after(10 * HOUR)).toEqual([]);
    expect((await after(14 * HOUR)).map(([voice, reason]) => [voice, reason])).toEqual([
      ['chat', 'new'],
      ['acme', 'day'],
    ]);
  });

  it('goes on when a round fails, asks that voice once more and no other', async () => {
    const { check, runRound, after } = setup();
    runRound.mockRejectedValueOnce(new Error('429'));
    await check.tick();
    expect(runRound).toHaveBeenCalledTimes(2);
    runRound.mockRejectedValueOnce(new Error('429'));
    expect((await after(HOUR)).map(([voice]) => voice)).toEqual(['chat']);
    expect(await after(HOUR)).toEqual([]);
  });

  it('keeps a round pending until it has ended', async () => {
    const { check, runRound } = setup();
    const during = [];
    runRound.mockImplementation(async ({ voice }) => {
      const found = await checks.findOne({ user: person.id });
      during.push([voice.id, found.pending.map((round) => round.voice)]);
    });
    await check.tick();
    expect(during).toEqual([
      ['chat', ['chat', 'acme']],
      ['acme', ['acme']],
    ]);
    expect((await checks.findOne({ user: person.id })).pending).toEqual([]);
  });

  it('asks no model as the day starts for a voice with nothing to check', async () => {
    const { world, after } = setup();
    world.matters = new Set(['acme']);
    expect((await after(0)).map(([voice]) => voice)).toEqual(['acme']);
  });

  it("leaves what does not fit a person's minutes to the next check, losing nothing", async () => {
    const { world, runRound, after } = setup();
    world.matters = new Set();
    await after(0);
    world.items.post = ['m2', 'm1'];
    world.items.board = ['t2', 't1'];
    runRound.mockImplementationOnce(async () => {
      world.t += 9 * 60 * 1000;
    });
    expect((await after(HOUR)).map(([voice]) => voice)).toEqual(['chat']);
    expect(await after(HOUR)).toEqual([['acme', 'new', [{ kind: 'tracker', count: 1 }]]]);
    expect(await after(HOUR)).toEqual([]);
  });

  it('asks again later a round the plan stopped', async () => {
    const { world, runRound, after } = setup();
    world.matters = new Set();
    await after(0);
    world.items.post = ['m2', 'm1'];
    runRound.mockRejectedValueOnce(new Error('window'));
    await after(HOUR);
    expect((await after(HOUR)).map(([voice]) => voice)).toEqual(['chat']);
  });

  it('gives a waiting round nothing of a source its voice no longer reads', async () => {
    let off = false;
    const { world, after, runRound } = setup({
      fetchSources: async () => [
        {
          ...VOICES[0],
          sources: off ? [] : VOICES[0].sources,
        },
      ],
    });
    world.matters = new Set();
    await after(0);
    world.items.post = ['m2', 'm1'];
    runRound.mockRejectedValueOnce(new Error('window'));
    await after(HOUR);
    /* The person turns the mail off before the round is asked again. */
    off = true;
    expect(await after(HOUR)).toEqual([]);
    expect(runRound).not.toHaveBeenCalled();
    expect((await checks.findOne({ user: person.id })).pending).toEqual([]);
  });

  it('asks again before each round, and stops for a person who left or switched the rounds off meanwhile', async () => {
    let off = false;
    const { check, runRound } = setup({
      initiativeFor: async () =>
        off ? { runs: false, reason: 'person_off' } : { runs: true, ref: 'p/m', account: null },
    });
    runRound.mockImplementation(async () => {
      off = true;
    });
    await check.tick();
    expect(runRound).toHaveBeenCalledTimes(1);
  });

  it('asks once more a round that ran out with nothing, and none that handed over', async () => {
    const { world, runRound, after } = setup();
    world.matters = new Set();
    await after(0);
    world.items.post = ['m2', 'm1'];
    runRound.mockResolvedValue({ ended: 'steps' });
    expect((await after(HOUR)).map(([voice]) => voice)).toEqual(['chat']);
    expect((await after(HOUR)).map(([voice]) => voice)).toEqual(['chat']);
    expect(await after(HOUR)).toEqual([]);
    world.items.post = ['m3', 'm2', 'm1'];
    runRound.mockResolvedValue({ ended: 'handed_over', limit: 'steps', matters: 0 });
    expect((await after(HOUR)).map(([voice]) => voice)).toEqual(['chat']);
    expect(await after(HOUR)).toEqual([]);
  });

  it('puts every voice together once after the rounds, and not where no round ran', async () => {
    const { world, check, after } = setup();
    await check.tick();
    expect(world.lastPass).toHaveBeenCalledTimes(1);
    expect(world.lastPass.mock.calls[0][0]).toMatchObject({ voices: ['chat', 'acme'] });
    await after(HOUR);
    expect(world.lastPass).toHaveBeenCalledTimes(1);
  });

  it('asks no last pass of a person who switched the rounds off while they ran', async () => {
    let off = false;
    const { world, check, runRound } = setup({
      initiativeFor: async () =>
        off ? { runs: false, reason: 'person_off' } : { runs: true, ref: 'p/m', account: null },
    });
    runRound.mockImplementation(async () => {
      off = true;
    });
    await check.tick();
    expect(world.lastPass).not.toHaveBeenCalled();
  });

  /** Two voices reading one inbox through two connector entries of the same account. */
  const shared = () => {
    const inbox = (server) => ({ server, kind: 'mail', account: 'acc' });
    const sortItems = jest.fn(async ({ items }) => ({
      voices: items.map(({ subject }) => (subject.includes('m2') ? 'acme' : 'chat')),
      cost: { calls: 1, promptTokens: 10, completionTokens: 2 },
    }));
    const built = setup({
      fetchSources: async () => [
        { id: 'chat', sources: [inbox('post')] },
        { id: 'acme', sources: [inbox('copy')] },
      ],
      hasMatters: async () => false,
      sortItems,
    });
    built.world.items = { post: ['m1'], copy: ['m1'] };
    return { ...built, sortItems, inbox };
  };
  const give = (world, ids) => {
    world.items = { post: ids, copy: ids };
  };

  it('gives each new mail of a shared inbox to one voice, asked once, before any round', async () => {
    const { world, after, runRound, sortItems } = shared();
    await after(0);
    give(world, ['m3', 'm2', 'm1']);
    await after(HOUR);
    expect(sortItems).toHaveBeenCalledTimes(1);
    expect(sortItems.mock.calls[0][0].items).toEqual([
      { subject: 'about m3', from: 'a@example.com' },
      { subject: 'about m2', from: 'a@example.com' },
    ]);
    const mailOf = (id) => ({ kind: 'mail', id, from: 'mail|acc' });
    expect(
      runRound.mock.calls.map(([round]) => [round.voice.id, round.items, round.others, round.cost]),
    ).toEqual([
      ['chat', [mailOf('m3')], [mailOf('m2')], { calls: 1, promptTokens: 10, completionTokens: 2 }],
      ['acme', [mailOf('m2')], [mailOf('m3')], undefined],
    ]);
  });

  it('asks no round of a voice with nothing left to it', async () => {
    const { world, after } = shared();
    await after(0);
    give(world, ['m3', 'm1']);
    expect(await after(HOUR)).toEqual([['chat', 'new', [{ kind: 'mail', count: 1 }]]]);
  });

  it('counts a voice among a box’s only once its own read worked', async () => {
    const { world, after, sortItems } = shared();
    world.down.add('copy');
    await after(0);
    give(world, ['m2', 'm1']);
    expect(await after(HOUR)).toEqual([['chat', 'new', [{ kind: 'mail', count: 1 }]]]);
    expect(sortItems).not.toHaveBeenCalled();
  });

  it('tells a voice that shares nothing no item, and asks the sorting of none', async () => {
    const { world, after, runRound } = setup();
    await after(0);
    world.items.post = ['m2', 'm1'];
    await after(HOUR);
    expect(runRound.mock.calls[0][0]).toMatchObject({
      items: [{ kind: 'mail', id: 'm2', quiet: true }],
      others: [],
      shared: {},
    });
  });

  it('describes the new items through the voice of the box that may read their headers', async () => {
    const { world, after, inbox, sortItems, read } = shared();
    const head = { tool: 'batch' };
    const heads = read.heads;
    read.heads = jest.fn(heads);
    const built = setup({
      fetchSources: async () => [
        { id: 'chat', sources: [{ ...inbox('post'), head }] },
        { id: 'acme', sources: [inbox('copy')] },
      ],
      readerFor: async () => built.read,
      hasMatters: async () => false,
      sortItems,
    });
    built.read.heads = jest.fn(built.read.heads);
    built.world.items = { post: ['m1'], copy: ['m1'] };
    await built.after(0);
    give(built.world, ['m2', 'm1']);
    await built.after(HOUR);
    expect(built.read.heads.mock.calls[0][0]).toMatchObject({ server: 'post', head });
    expect(world).toBeDefined();
  });

  it('gives what a round at its limit never looked at back to one later check, never again', async () => {
    const { world, after, runRound } = shared();
    await after(0);
    give(world, ['m3', 'm1']);
    runRound.mockImplementation(async (round) => ({
      ended: 'handed_over',
      limit: 'tokens',
      unseen: round.items,
    }));
    await after(HOUR);
    await after(HOUR);
    expect(runRound.mock.calls.map(([round]) => round.items)).toEqual([
      [{ kind: 'mail', id: 'm3', from: 'mail|acc', again: true }],
    ]);
    expect(await after(HOUR)).toEqual([]);
  });

  it('gives nothing back of what a round within its limits left unread', async () => {
    const { world, after, runRound } = shared();
    await after(0);
    give(world, ['m3', 'm1']);
    runRound.mockImplementation(async (round) => ({ ended: 'handed_over', unseen: round.items }));
    await after(HOUR);
    expect(await after(HOUR)).toEqual([]);
  });

  it('keeps the flag of an item waiting to be given back when it is new again', async () => {
    let held = [];
    const { after, runRound } = setup({
      fetchSources: async () => [{ id: 'chat', sources: [{ server: 'board', kind: 'tracker' }] }],
      readerFor: async () => async (_voice, source) => (source.kind === 'chats' ? [] : held),
      hasMatters: async () => false,
    });
    await after(0);
    runRound.mockImplementation(async (round) => ({
      ended: 'handed_over',
      limit: 'tokens',
      unseen: round.items,
    }));
    held = [{ hash: 'h1', id: 'c1' }];
    await after(HOUR);
    held = [{ hash: 'h2', id: 'c1' }, ...held];
    await after(HOUR);
    expect(runRound.mock.calls[0][0].items).toEqual([
      { kind: 'tracker', id: 'c1', from: 'tracker|board', quiet: true, again: true },
    ]);
    expect(await after(HOUR)).toEqual([]);
  });

  it('drops a chat answered before its round, and gives one of two voices on an account each message', async () => {
    const box = (server) => ({ server, kind: 'whatsapp', account: 'one' });
    let held = [];
    const sortItems = jest.fn(async ({ items }) => ({
      voices: items.map(() => 'acme'),
      cost: { calls: 1, promptTokens: 1, completionTokens: 1 },
    }));
    const { after, runRound } = setup({
      fetchSources: async () => [
        { id: 'chat', sources: [box('a')] },
        { id: 'acme', sources: [box('b')] },
      ],
      readerFor: async () => {
        const read = async (_voice, source) => (source.kind === 'chats' ? [] : held);
        read.heads = async () => new Map();
        return read;
      },
      hasMatters: async () => false,
      sortItems,
    });
    await after(0);
    held = [{ hash: 'h1', id: 'c1', subject: 'Sam: hello' }];
    runRound.mockResolvedValueOnce({
      ended: 'handed_over',
      limit: 'tokens',
      unseen: [{ kind: 'whatsapp', id: 'c1' }],
    });
    await after(HOUR);
    expect(runRound.mock.calls.map(([round]) => round.voice.id)).toEqual(['acme']);
    expect(sortItems.mock.calls[0][0].items).toEqual([{ subject: 'Sam: hello' }]);
    /** Not seen this time is not answered: it stays. Seen with nothing waiting, it goes. */
    held = Object.assign([], { answered: ['c1'] });
    expect(await after(HOUR)).toEqual([]);
  });

  it('starts a round of a chat that keeps failing no third time', async () => {
    let held = [];
    const { after, runRound } = setup({
      fetchSources: async () => [{ id: 'chat', sources: [{ server: 'wa', kind: 'whatsapp' }] }],
      readerFor: async () => async (_voice, source) => (source.kind === 'chats' ? [] : held),
      hasMatters: async () => false,
    });
    await after(0);
    held = [{ hash: 'h1', id: 'c1' }];
    runRound.mockRejectedValue(new Error('down'));
    await after(HOUR);
    await after(HOUR);
    expect(runRound).toHaveBeenCalledTimes(1);
    expect(await after(HOUR)).toEqual([]);
  });

  it('keeps a chat that waits when it was not read this time', async () => {
    let held = [];
    const { after, runRound } = setup({
      fetchSources: async () => [{ id: 'chat', sources: [{ server: 'wa', kind: 'whatsapp' }] }],
      readerFor: async () => async (_voice, source) => (source.kind === 'chats' ? [] : held),
      hasMatters: async () => false,
    });
    await after(0);
    held = [{ hash: 'h1', id: 'c1' }];
    runRound.mockResolvedValueOnce({
      ended: 'handed_over',
      limit: 'tokens',
      unseen: [{ kind: 'whatsapp', id: 'c1' }],
    });
    await after(HOUR);
    held = [];
    expect(await after(HOUR)).toEqual([['chat', 'new', [{ kind: 'whatsapp', count: 1 }]]]);
  });

  it('keeps the chats of an account it cannot reach, and goes on with the others', async () => {
    let down = false;
    let held = { post: ['m1'], wa: [] };
    const { after, runRound } = setup({
      fetchSources: async () => [
        {
          id: 'chat',
          sources: [
            { server: 'post', kind: 'mail' },
            { server: 'wa', kind: 'whatsapp' },
          ],
        },
      ],
      readerFor: async () => async (_voice, source) => {
        if (source.kind === 'chats') {
          return [];
        }
        if (down && source.server === 'wa') {
          throw new Error('unreachable');
        }
        return held[source.server].map((id) => ({ hash: id, id }));
      },
      hasMatters: async () => false,
    });
    await after(0);
    down = true;
    held = { post: ['m2', 'm1'], wa: ['c1'] };
    await after(HOUR);
    expect(runRound.mock.calls.map(([round]) => round.news)).toEqual([
      [{ kind: 'mail', count: 1 }],
    ]);
    /** Its cursor was kept, so what arrived while it was down is news when it answers again. */
    down = false;
    runRound.mockClear();
    await after(HOUR);
    expect(runRound.mock.calls.map(([round]) => round.news)).toEqual([
      [{ kind: 'whatsapp', count: 1 }],
    ]);
  });

  it('compares a voice with no other once it also reads a second source of the kind', async () => {
    const built = setup({
      fetchSources: async () => [
        { id: 'chat', sources: [{ server: 'post', kind: 'tracker', account: 'a' }] },
        {
          id: 'acme',
          sources: [
            { server: 'copy', kind: 'tracker', account: 'a' },
            { server: 'own', kind: 'tracker', account: 'b' },
          ],
        },
        { id: 'rebase', sources: [{ server: 'twin', kind: 'tracker', account: 'a' }] },
      ],
      hasMatters: async () => true,
      sortItems: async () => ({ voices: [], cost: {} }),
    });
    built.world.items = { post: [], copy: [], own: [], twin: [] };
    await built.after(0);
    const shared = Object.fromEntries(
      built.runRound.mock.calls.map(([round]) => [round.voice.id, round.shared]),
    );
    expect(shared).toEqual({
      chat: { tracker: ['rebase'] },
      acme: {},
      rebase: { tracker: ['chat'] },
    });
  });

  it('gives what a round cited of another voice’s to that voice’s round, of this check or the next', async () => {
    const { world, after, runRound } = shared();
    await after(0);
    give(world, ['m2', 'm1']);
    runRound.mockImplementation(async (round) =>
      round.voice.id === 'acme'
        ? {
            ended: 'handed_over',
            handed: [{ voice: 'chat', items: [{ kind: 'mail', id: 'old-1' }] }],
          }
        : { ended: 'handed_over' },
    );
    await after(HOUR);
    await after(HOUR);
    expect(runRound.mock.calls.map(([round]) => [round.voice.id, round.items])).toEqual([
      ['chat', [{ kind: 'mail', id: 'old-1' }]],
    ]);
  });

  it('sorts for a round only the cited items its shared box can describe', async () => {
    const inbox = (server) => ({ server, kind: 'mail', account: 'acc', head: { tool: 'batch' } });
    const sortItems = jest.fn(async ({ items }) => ({
      voices: items.map(() => 'chat'),
      cost: { calls: 1, promptTokens: 1, completionTokens: 1 },
    }));
    const built = setup({
      fetchSources: async () => [
        { id: 'chat', sources: [inbox('post')] },
        { id: 'acme', sources: [inbox('copy')] },
      ],
      readerFor: async () => built.read,
      hasMatters: async (_person, voice) => voice === 'acme',
      sortItems,
    });
    built.read.heads = async (_source, ids) =>
      new Map(ids.filter((id) => id !== 'foreign').map((id) => [id, { subject: id }]));
    built.world.items = { post: [], copy: [] };
    let sorted;
    built.runRound.mockImplementation(async (round) => {
      sorted = await round.sortCited([
        { kind: 'mail', id: 'here' },
        { kind: 'mail', id: 'foreign' },
      ]);
    });
    await built.after(0);
    /* Handed between voices, an item still names the box it came from, so a waiting round can drop it. */
    expect(sorted.others).toEqual([
      { voice: 'chat', items: [{ kind: 'mail', id: 'here', from: 'mail|acc' }] },
    ]);
  });

  it('looks at what cannot wait at every check, rounds or not', async () => {
    const pushUrgent = jest.fn().mockRejectedValue(new Error('unreachable'));
    const { make, world } = setup({ pushUrgent });
    const check = make();
    await check.tick();
    world.t += 61 * 60 * 1000;
    await check.tick();
    expect(pushUrgent).toHaveBeenCalledTimes(2);
    expect(pushUrgent).toHaveBeenLastCalledWith({ person, voices: VOICES.map(({ id }) => id) });
  });

  it('looks at what cannot wait while the plan window holds the rounds', async () => {
    const pushUrgent = jest.fn();
    const { make } = setup({
      pushUrgent,
      initiativeFor: async () => ({ runs: false, reason: 'window' }),
    });
    await make().tick();
    expect(pushUrgent).toHaveBeenCalledTimes(1);
  });
});
