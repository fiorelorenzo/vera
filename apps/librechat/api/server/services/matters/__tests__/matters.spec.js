const mongoose = require('mongoose');
const { MongoMemoryServer } = require('mongodb-memory-server');
const { createModels } = require('@librechat/data-schemas');
const db = require('~/models');
const {
  RETENTION_MS,
  matterKey,
  openFindings,
  unansweredFindings,
  closedKeys,
  noteMatter,
  setMatterState,
  answerMatter,
  clearMatters,
} = require('..');

const DAY = 24 * 60 * 60 * 1000;
const NOW = Date.parse('2026-01-10T08:00:00Z');
const ALICE = 'alice';
const BOB = 'bob';

let server;
let matters;

beforeAll(async () => {
  server = await MongoMemoryServer.create();
  await mongoose.connect(server.getUri());
  createModels(mongoose);
  await mongoose.models.Matter.init();
  matters = mongoose.connection.collection('matters');
});

afterAll(async () => {
  await mongoose.disconnect();
  await server.stop();
});

beforeEach(() => matters.deleteMany({}));

const finding = (version = 'as it was', voice = 'vera') => ({
  voice,
  sources: [
    { kind: 'topic', ref: 'c-1', version },
    { kind: 'memory', ref: 'm-1' },
  ],
});
const matter = (version, voice) => ({ ...finding(version, voice), title: 'The invoice' });
const proposable = async (found = finding(), at = NOW + DAY) =>
  (await openFindings(ALICE, [found], at)).length === 1;

describe('what the person says of a matter', () => {
  it('reopens nothing refused or settled, whatever an older list asks', async () => {
    const key = await noteMatter(ALICE, {
      voice: 'acme',
      sources: [{ kind: 'mail', ref: 'm-old' }],
      title: 'Old',
    });
    await answerMatter(ALICE, key, 'refused', {}, NOW);
    expect(await answerMatter(ALICE, key, 'put_off', { returnAt: new Date(NOW + DAY) }, NOW)).toBe(
      true,
    );
    expect((await closedKeys(ALICE, [key], NOW + 2 * DAY)).has(key)).toBe(true);
    expect(await answerMatter(BOB, key, 'used', {}, NOW)).toBe(false);
  });
});

describe('what the person answered, found again with other sources', () => {
  const mail = (...refs) => ({
    voice: 'acme',
    sources: refs.map((ref) => ({ kind: 'mail', ref })),
    title: 'The invoice',
  });
  const left = async (found, at = NOW + 1000, user = ALICE) =>
    (await unansweredFindings(user, 'acme', [found], at)).length === 1;

  it.each(['used', 'refused'])(
    'is not news once %s, unless it says what sets it apart',
    async (state) => {
      const key = await noteMatter(ALICE, mail('m-1'), NOW);
      expect(await left(mail('m-1', 'm-2'))).toBe(true);
      await setMatterState(ALICE, key, state, {}, NOW);
      expect(await left(mail('m-1', 'm-2'))).toBe(false);
      expect(await left({ ...mail('m-1', 'm-2'), unlikeClosed: '' })).toBe(false);
      expect(await left(mail('m-2'))).toBe(true);
      expect(await left({ ...mail('m-1', 'm-2'), unlikeClosed: 'a second invoice' })).toBe(true);
      expect(await left(mail('m-1', 'm-2'), NOW + 1000, BOB)).toBe(true);
    },
  );

  it('stays away until its return when put off, and then may be found again', async () => {
    const key = await noteMatter(ALICE, mail('m-1'), NOW);
    await setMatterState(ALICE, key, 'put_off', { returnAt: new Date(NOW + DAY) }, NOW);
    expect(await left(mail('m-1', 'm-2'))).toBe(false);
    expect(await left(mail('m-1', 'm-2'), NOW + 2 * DAY)).toBe(true);
  });

  it('lets a matter already open be brought up to date without saying again what sets it apart', async () => {
    const key = await noteMatter(ALICE, mail('m-1'), NOW);
    await setMatterState(ALICE, key, 'refused', {}, NOW);
    await noteMatter(ALICE, mail('m-1', 'm-2'), NOW);
    expect(await left(mail('m-1', 'm-2'))).toBe(true);
  });

  it('is remembered for as long as it keeps being found', async () => {
    const key = await noteMatter(ALICE, mail('m-1'), NOW);
    await setMatterState(ALICE, key, 'refused', {}, NOW);
    await left(mail('m-1', 'm-2'), NOW + 80 * DAY);
    expect((await matters.findOne({ key })).expiresAt.getTime()).toBe(
      NOW + 80 * DAY + RETENTION_MS,
    );
  });
});

describe('the matters of a person', () => {
  it('removes with a deleted chat what rests on it alone, and nothing of anyone else', async () => {
    const conversations = mongoose.connection.collection('conversations');
    await conversations.insertMany([
      { user: ALICE, conversationId: 'c-1' },
      { user: ALICE, conversationId: 'c-2' },
    ]);
    const alone = (ref) => ({ voice: 'vera', title: 'A chat', sources: [{ kind: 'topic', ref }] });
    await noteMatter(ALICE, alone('c-1'), NOW);
    const kept = [
      await noteMatter(ALICE, alone('c-2'), NOW),
      await noteMatter(ALICE, matter(), NOW),
      await noteMatter(BOB, alone('c-1'), NOW),
    ];
    await db.deleteConvos(ALICE, { conversationId: 'c-1' });
    expect((await matters.find().toArray()).map((m) => m.key).sort()).toEqual(kept.sort());
  });

  it('keeps one record for the same matter found twice, whatever order its sources come in', async () => {
    const key = await noteMatter(ALICE, matter(), NOW);
    const again = matter();
    again.sources.reverse();
    expect(await noteMatter(ALICE, again, NOW + 1000)).toBe(key);
    expect(await matters.countDocuments()).toBe(1);
  });

  it('keeps a refused matter refused while its sources say the same, and reopens it when they change', async () => {
    const key = await noteMatter(ALICE, matter(), NOW);
    await setMatterState(ALICE, key, 'refused', {}, NOW);
    expect(await proposable()).toBe(false);
    await noteMatter(ALICE, matter(), NOW + DAY);
    expect(await proposable()).toBe(false);
    expect(await setMatterState(ALICE, key, 'shown', {}, NOW + DAY)).toBe(false);
    expect(await proposable(finding('the bank answered'))).toBe(true);
    await noteMatter(ALICE, matter('the bank answered'), NOW + DAY);
    expect(await matters.findOne({ key })).toMatchObject({ state: 'open' });
  });

  it('keeps a refused matter for as long as it keeps being found', async () => {
    const key = await noteMatter(ALICE, matter(), NOW);
    await setMatterState(ALICE, key, 'refused', {}, NOW);
    expect(await proposable(finding(), NOW + 80 * DAY)).toBe(false);
    expect((await matters.findOne({ key })).expiresAt.getTime()).toBe(
      NOW + 80 * DAY + RETENTION_MS,
    );
  });

  it('makes one record of a matter writers create at once', async () => {
    // Many rounds: a single burst on a cold connection pool is served one write after another.
    for (let round = 0; round < 25; round += 1) {
      const sources = [{ kind: 'topic', ref: `c-${round}` }];
      await Promise.all(
        Array.from({ length: 8 }, () => noteMatter(ALICE, { ...matter(), sources }, NOW)),
      );
    }
    expect(await matters.countDocuments()).toBe(25);
  });

  it('holds a matter put off until its return time, whatever changes meanwhile', async () => {
    const key = await noteMatter(ALICE, matter(), NOW);
    await setMatterState(ALICE, key, 'put_off', { returnAt: new Date(NOW + 2 * DAY) }, NOW);
    await noteMatter(ALICE, matter('changed'), NOW + DAY);
    expect(await proposable(finding('changed'), NOW + DAY)).toBe(false);
    expect(await proposable(finding('changed'), NOW + 3 * DAY)).toBe(true);
    await expect(setMatterState(ALICE, key, 'put_off', {}, NOW)).rejects.toThrow('return time');
  });

  it('drops what was prepared when the matter changes, and keeps it when it does not', async () => {
    const prepared = [{ kind: 'draft', text: 'Dear bank' }];
    const key = await noteMatter(ALICE, { ...matter(), prepared }, NOW);
    await noteMatter(ALICE, matter(), NOW + 1000);
    expect((await matters.findOne({ key })).prepared).toEqual(prepared);
    await noteMatter(ALICE, matter('changed'), NOW + 2000);
    expect(await matters.findOne({ key })).not.toHaveProperty('prepared');
  });

  it("keeps a person's matter out of another person's reach", async () => {
    const key = await noteMatter(ALICE, matter(), NOW);
    expect(await setMatterState(BOB, key, 'refused', {}, NOW)).toBe(false);
    expect(await closedKeys(BOB, [key], NOW)).toEqual(new Set());
    expect(await db.getVoiceMatters(BOB, 'vera')).toEqual([]);
    await clearMatters(BOB);
    expect(await matters.countDocuments()).toBe(1);
  });

  it('gives a voice its own matters only, and refuses a read with no voice', async () => {
    await noteMatter(ALICE, matter('a', 'vera'), NOW);
    await noteMatter(ALICE, matter('a', 'acme'), NOW);
    expect(matterKey('vera', finding().sources)).not.toBe(matterKey('acme', finding().sources));
    expect((await db.getVoiceMatters(ALICE, 'acme')).map((m) => m.voice)).toEqual(['acme']);
    await expect(db.getVoiceMatters(ALICE)).rejects.toThrow('agent');
  });

  it('dates the record for removal after it was last found, or after it returns', async () => {
    const key = await noteMatter(ALICE, matter(), NOW);
    expect((await matters.findOne({ key })).expiresAt.getTime()).toBe(NOW + RETENTION_MS);
    await setMatterState(ALICE, key, 'put_off', { returnAt: new Date(NOW + 100 * DAY) }, NOW);
    await noteMatter(ALICE, matter(), NOW + DAY);
    expect((await matters.findOne({ key })).expiresAt.getTime()).toBe(
      NOW + 100 * DAY + RETENTION_MS,
    );
  });
});
