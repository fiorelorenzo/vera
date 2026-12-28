import { createInviteLimit } from './teamInviteLimit';

it('lets 10 through at once, then 5 a minute, and no more than 20 in an hour', () => {
  let time = 0;
  const limit = createInviteLimit(() => time);
  const take = (count: number) => Array.from({ length: count }, () => limit('ada'));

  expect(take(10)).toEqual(Array(10).fill(0));
  expect(limit('ada')).toBe(12);
  expect(limit('bob')).toBe(0);
  time = 60_000;
  expect(take(5)).toEqual(Array(5).fill(0));
  expect(limit('ada')).toBeGreaterThan(0);
  time = 120_000;
  expect(take(5)).toEqual(Array(5).fill(0));
  time = 240_000;
  /* Tokens again, but the hour is full until the first one leaves it. */
  expect(limit('ada')).toBe(3600 - 240);
  time = 3_600_000;
  expect(limit('ada')).toBe(0);
});
