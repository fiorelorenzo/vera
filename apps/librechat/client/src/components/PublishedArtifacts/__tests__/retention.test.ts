import { lifetimeOf } from '../retention';

const DAY = 24 * 60 * 60 * 1000;
const CREATED = '2026-10-01T10:00:00.000Z';
const at = (days: number, extraMs = 0) => Date.parse(CREATED) + days * DAY + extraMs;
const SETTINGS = { retentionDays: 14, noticeDays: 10 };
const LEGACY = { createdAt: CREATED };

describe('lifetimeOf', () => {
  it('has no lifetime for an artifact that never expires', () => {
    expect(lifetimeOf({ createdAt: CREATED, expiresAt: null }, SETTINGS, at(400))).toBeNull();
  });

  it('works from the artifact’s own date', () => {
    const own = { createdAt: CREATED, expiresAt: new Date(at(2)).toISOString() };
    expect(lifetimeOf(own, SETTINGS, at(0, 60_000))).toMatchObject({
      expiresAtMs: at(2),
      daysLeft: 2,
      warn: true,
    });
    const month = { createdAt: CREATED, expiresAt: new Date(at(30)).toISOString() };
    expect(lifetimeOf(month, SETTINGS, at(1))).toMatchObject({ daysLeft: 29, warn: false });
  });

  it('falls back to createdAt plus the retention days when the field is absent', () => {
    expect(lifetimeOf(LEGACY, SETTINGS, at(0, 60_000))).toMatchObject({
      expiresAtMs: at(14),
      daysLeft: 14,
      warn: false,
    });
  });

  it('warns from day 10 of a default artifact and counts down to the deletion at 14', () => {
    expect(lifetimeOf(LEGACY, SETTINGS, at(9, 3_600_000))).toMatchObject({ warn: false });
    expect(lifetimeOf(LEGACY, SETTINGS, at(10))).toMatchObject({ daysLeft: 4, warn: true });
    expect(lifetimeOf(LEGACY, SETTINGS, at(13, 3_600_000))).toMatchObject({
      daysLeft: 1,
      warn: true,
    });
    expect(lifetimeOf(LEGACY, SETTINGS, at(14))).toMatchObject({ daysLeft: 0, warn: true });
  });

  it('never goes below zero days left, whatever the clock says', () => {
    expect(lifetimeOf(LEGACY, SETTINGS, at(30))?.daysLeft).toBe(0);
  });

  it('follows the deployment’s own days', () => {
    const custom = { retentionDays: 30, noticeDays: 21 };
    expect(lifetimeOf(LEGACY, custom, at(20))).toMatchObject({ warn: false, daysLeft: 10 });
    expect(lifetimeOf(LEGACY, custom, at(21))).toMatchObject({ warn: true, daysLeft: 9 });
  });
});
