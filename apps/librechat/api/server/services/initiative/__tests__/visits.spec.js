/**
 * The daily visits: once a local day, news only where a line is new, a person on the profile, a sign-in lost and back. Which
 * service and voice is visited is the Settings service's answer (`src/services/settings/initiative-sources.test.mjs`).
 */
const { pageLines, pageOutcome, runVisits } = require('../visits');

const person = { id: 'alice' };
const DAY = 24 * 60 * 60 * 1000;
const START = Date.parse('2026-03-02T08:00:00Z');

const tree = (...lines) =>
  [
    'uid=1_0 RootWebArea "Buffer" url="https://publish.buffer.com/"',
    ...lines.map((line, at) => `  uid=1_${at + 1} StaticText "${line}"`),
  ].join('\n');
const PAGE = tree('Queue', '3 posts scheduled', 'Spring offer', 'Sent 3 min ago', 'Next at 10:30');

const buffer = {
  key: 'work|buffer',
  server: 'browser-work',
  voice: 'acme',
  profile: 'work',
  name: 'Buffer',
  signedIn: true,
  stamp: 'a',
};

function world() {
  const state = { t: START, kept: [], page: PAGE, answer: null, matterDone: false };
  const signIn = {
    ask: jest.fn(async () => 'matter-1'),
    settle: jest.fn(),
    done: jest.fn(async () => state.matterDone),
  };
  const visit = jest.fn(async () =>
    pageOutcome(state.answer ?? { text: state.page, isError: false }),
  );
  const run = async (visits = [buffer], after = 0, hour = 9) => {
    state.t += after;
    const day = new Date(state.t).toISOString().slice(0, 10);
    const result = await runVisits({
      person,
      visits,
      before: state.kept,
      local: { day, hour },
      visit,
      signIn,
      now: () => state.t,
    });
    state.kept = result.kept;
    return result.changed.map(({ key }) => key);
  };
  return { state, signIn, visit, run };
}

test('a page is visited once a local day, from the morning on', async () => {
  const { visit, run } = world();
  await run([buffer], 0, 2);
  expect(visit).not.toHaveBeenCalled();
  await run();
  await run([buffer], 60 * 60 * 1000);
  expect(visit).toHaveBeenCalledTimes(1);
  await run([buffer], DAY);
  expect(visit).toHaveBeenCalledTimes(2);
});

test('the first visit is the baseline, the same page with other times is no news, a new line is', async () => {
  const { state, run } = world();
  expect(await run()).toEqual([]);
  state.page = tree(
    'Queue',
    '3 posts scheduled',
    'Spring offer',
    'Sent 2 hours ago',
    'Next at 18:00',
  );
  expect(await run([buffer], DAY)).toEqual([]);
  state.page = tree('Queue', '3 posts scheduled', 'A post failed to publish', 'Sent 1 day ago');
  expect(await run([buffer], DAY)).toEqual(['work|buffer']);
  expect(await run([buffer], DAY)).toEqual([]);
  expect(JSON.stringify(state.kept)).not.toContain('Spring offer');
});

test('dates, counts, percentages and times are no news; a short status is read with the line before it', () => {
  const news = (before, after) => {
    const known = new Set(pageLines(tree(...before)));
    return pageLines(tree(...after)).some((line) => line.startsWith('+') && !known.has(line));
  };
  expect(news(['Reach of the last post 1,204 views'], ['Reach of the last post 1,219 views'])).toBe(
    false,
  );
  expect(news(['Spring offer goes out Sat 14:32'], ['Spring offer goes out Sat 12/26'])).toBe(
    false,
  );
  expect(news(['Page performance December 27'], ['Page performance December 28'])).toBe(false);
  expect(
    news(['Spring offer for members', '2 days ago'], ['Spring offer for members', 'an hour ago']),
  ).toBe(false);
  expect(news(['Engagement went up by 4%', '12'], ['Engagement went up by 7.5%', '31'])).toBe(
    false,
  );
  expect(news(['Queue'], ['Queue', 'Drafts'])).toBe(false);
  expect(news(['Queue'], ['Queue', 'A new post waits'])).toBe(true);
  expect(
    news(
      ['Spring offer for members', 'Scheduled', '09:00'],
      ['Spring offer for members', 'Failed', '09:00'],
    ),
  ).toBe(true);
  expect(news(['Spring offer is scheduled for Tuesday'], ['Spring offer failed to publish'])).toBe(
    true,
  );
});

test('a start refused for lack of memory costs no day, and one check wakes two profiles at most', async () => {
  const { state, visit, run } = world();
  state.answer = { isError: true, text: 'Not opened: the browser profile could not be started.' };
  await run();
  await run([buffer], 60 * 60 * 1000);
  expect(visit).toHaveBeenCalledTimes(2);
  state.answer = null;
  const on = (profile, name) => ({ ...buffer, key: `${profile}|${name}`, profile });
  const all = [on('a', 'buffer'), on('a', 'meta'), on('b', 'buffer'), on('c', 'buffer')];
  visit.mockClear();
  await run(all, DAY);
  expect(visit.mock.calls.map(([of]) => of.key)).toEqual(['a|buffer', 'a|meta', 'b|buffer']);
  await run(all, 60 * 60 * 1000);
  expect(visit.mock.calls.at(-1)[0].key).toBe('c|buffer');
});

test('a failed visit after a new sign-in keeps the old stamp, so it is tried the next day', async () => {
  const { state, visit, run } = world();
  await run();
  state.answer = { isError: true, text: 'signed_out: this profile is not signed in there' };
  await run([buffer], DAY);
  state.answer = { isError: true, text: 'Not opened: the page redirected off the site.' };
  await run([{ ...buffer, stamp: 'b' }], DAY);
  state.answer = null;
  await run([{ ...buffer, stamp: 'b' }], DAY);
  expect(visit).toHaveBeenCalledTimes(4);
  expect(state.kept[0].out).toBe(false);
});

test('profiles held all day take turns with the ones after them', async () => {
  const { state, visit, run } = world();
  state.answer = { isError: true, text: "Not read: a person holds this browser's screen" };
  const all = ['a', 'b', 'c'].map((profile) => ({ ...buffer, key: `${profile}|buffer`, profile }));
  await run(all);
  await run(all, 60 * 60 * 1000);
  expect(visit.mock.calls.map(([of]) => of.profile)).toEqual(['a', 'b', 'c', 'a']);
});

test('a session that rolls its cookie while dead is tried once a day and settles nothing', async () => {
  const { state, signIn, visit, run } = world();
  await run();
  state.answer = { isError: true, text: 'signed_out: this profile is not signed in there' };
  await run([buffer], DAY);
  for (const stamp of ['b', 'c', 'd']) {
    await run([{ ...buffer, stamp }], 60 * 60 * 1000);
  }
  expect(visit).toHaveBeenCalledTimes(2);
  await run([{ ...buffer, stamp: 'e' }], DAY);
  expect(visit).toHaveBeenCalledTimes(3);
  expect(signIn.ask).toHaveBeenCalledTimes(1);
  expect(signIn.settle).not.toHaveBeenCalled();
});

test('a person holding the profile costs no day: the next check tries again; a failure counts', async () => {
  const { state, visit, run } = world();
  state.answer = { isError: true, text: "Not read: a person holds this browser's screen" };
  await run();
  await run([buffer], 60 * 60 * 1000);
  expect(visit).toHaveBeenCalledTimes(2);
  state.answer = { isError: true, text: 'Not opened: the page redirected off the site.' };
  await run([buffer], 60 * 60 * 1000);
  await run([buffer], 60 * 60 * 1000);
  expect(visit).toHaveBeenCalledTimes(3);
  expect(state.kept[0].outcome).toBe('failed');
});

test('signed out asks once and nothing is retried until the sign-in is back', async () => {
  const { state, signIn, visit, run } = world();
  await run();
  state.answer = { isError: true, text: 'signed_out: this profile is not signed in there' };
  await run([buffer], DAY);
  await run([buffer], DAY);
  expect(signIn.ask).toHaveBeenCalledTimes(1);
  expect(visit).toHaveBeenCalledTimes(2);
  state.answer = null;
  await run([{ ...buffer, stamp: 'b' }], DAY);
  expect(state.kept[0].out).toBe(false);
  expect(signIn.settle).toHaveBeenCalledWith(person, 'matter-1');
  expect(visit).toHaveBeenCalledTimes(3);
});

test('a sign-in the detector no longer sees asks once, and one never used asks nothing', async () => {
  const { signIn, visit, run } = world();
  const gone = { ...buffer, signedIn: false };
  await run([gone]);
  expect(signIn.ask).not.toHaveBeenCalled();
  await run();
  await run([gone], DAY);
  await run([gone], DAY);
  expect(signIn.ask).toHaveBeenCalledTimes(1);
  await run([buffer], DAY);
  expect(signIn.settle).toHaveBeenCalledTimes(1);
  expect(visit).toHaveBeenCalledTimes(2);
});

test('a page with next to nothing on it did not load, and what was left out is no line of it', () => {
  expect(pageOutcome({ text: tree('Loading'), isError: false }).outcome).toBe('failed');
  const cut = `${PAGE}\n[left out: the last 900 lines (500000 characters) of this page were not read.]`;
  expect(pageLines(cut)).toEqual(pageLines(PAGE));
});
