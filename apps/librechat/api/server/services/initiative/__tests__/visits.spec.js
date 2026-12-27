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
  state.page = tree(
    'Queue',
    '4 posts scheduled',
    'Spring offer',
    'Sent 1 day ago',
    'Next at 10:30',
  );
  expect(await run([buffer], DAY)).toEqual(['work|buffer']);
  expect(await run([buffer], DAY)).toEqual([]);
  expect(JSON.stringify(state.kept)).not.toContain('Spring offer');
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
