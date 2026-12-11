import {
  formatAgo,
  formatSize,
  formatCalendarDay,
  formatCompact,
  formatUsd,
  formatWeekday,
  formatDay,
  formatMoney,
  formatNumber,
  formatPercent,
  formatTime,
  formatWhen,
} from './format';

/** The reference sheet's table, in both languages the head ships. */
const NOW = new Date(2026, 11, 1, 15, 0);
const at = (y: number, m: number, d: number, h = 0, min = 0) => new Date(y, m - 1, d, h, min);

describe('dates', () => {
  beforeAll(() => {
    jest.useFakeTimers().setSystemTime(NOW);
  });
  afterAll(() => {
    jest.useRealTimers();
  });

  it('writes the year of a day on request, even this year', () => {
    expect(formatDay(at(2026, 11, 2), 'it', { now: NOW, year: 'always' })).toBe('2 nov 2026');
  });

  it('writes today and yesterday as the word and the time', () => {
    expect(formatWhen(at(2026, 12, 1, 14, 32), 'it', { now: NOW })).toBe('oggi 14:32');
    expect(formatWhen(at(2026, 11, 30, 9, 10), 'it', { now: NOW })).toBe('ieri 09:10');
    expect(formatWhen(at(2026, 12, 1, 14, 32), 'en', { now: NOW })).toMatch(/^today 02:32/i);
    expect(formatWhen(at(2026, 11, 30, 9, 10), 'en', { now: NOW })).toMatch(/^yesterday 09:10/i);
  });

  it('measures days on the calendar, not in 24 hour spans', () => {
    const late = at(2026, 12, 1, 0, 30);
    const earlier = at(2026, 11, 30, 23, 50);
    expect(formatWhen(earlier, 'it', { now: late })).toBe('ieri 23:50');
  });

  it('writes this year as day and month and any other year with the year', () => {
    expect(formatWhen(at(2026, 11, 2, 20, 1), 'it', { now: NOW })).toBe('2 nov');
    expect(formatWhen(at(2025, 11, 2, 20, 1), 'it', { now: NOW })).toBe('2 nov 2025');
    expect(formatDay(at(2025, 11, 2), 'it', { now: NOW })).toBe('2 nov 2025');
    expect(formatDay(at(2026, 11, 2), 'it', { now: NOW })).toBe('2 nov');
  });

  it("takes the person's own clock preference when they set one", () => {
    expect(formatTime(at(2026, 12, 1, 14, 32), 'it', { hour12: true })).toMatch(/02:32/);
    expect(formatTime(at(2026, 12, 1, 14, 32), 'en', { hour12: false })).toBe('14:32');
  });

  it('gives an empty string for a value that is not a date, so the caller picks the stand-in', () => {
    expect(formatWhen('not a date', 'it')).toBe('');
    expect(formatWhen(null, 'it')).toBe('');
    expect(formatDay(undefined, 'it')).toBe('');
  });

  it('falls back to the runtime default for a language tag Intl cannot read', () => {
    expect(formatWhen(at(2025, 11, 2), 'not a locale!!', { now: NOW })).toMatch(/2025/);
  });

  it('writes an age as a relative phrase inside a week and as the moment past it', () => {
    expect(formatAgo(new Date(NOW.getTime() - 3 * 3_600_000), 'it', { now: NOW })).toBe('3 ore fa');
    expect(formatAgo(new Date(NOW.getTime() + 2 * 3_600_000), 'it', { now: NOW })).toBe(
      'tra 2 ore',
    );
    expect(formatAgo(new Date(NOW.getTime() - 20_000), 'it', { now: NOW })).toBe('ora');
    expect(formatAgo(at(2026, 10, 1), 'it', { now: NOW })).toBe('1 ott');
  });
});

describe('numbers and amounts', () => {
  it('puts a point every three digits, four digit numbers included', () => {
    expect(formatNumber(1_000_000, 'it')).toBe('1.000.000');
    expect(formatNumber(1500, 'it')).toBe('1.500');
    expect(formatNumber(1_000_000, 'en')).toBe('1,000,000');
  });

  it('writes an amount with the comma and the currency after it', () => {
    expect(formatMoney(1500, 'EUR', 'it').replace(/\s/g, ' ')).toBe('1.500,00 €');
    expect(formatMoney(0.3, 'USD', 'it').replace(/\s/g, ' ')).toBe('0,30 USD');
  });

  it('keeps four decimals under a cent so a few tokens do not read as zero', () => {
    expect(formatMoney(0.0042, 'USD', 'en')).toBe('$0.0042');
    expect(formatMoney(0, 'USD', 'en')).toBe('$0.00');
  });

  it('writes a fraction as a percentage', () => {
    expect(formatPercent(0.3, 'en')).toBe('30%');
  });
});

describe('units, weekdays and calendar days', () => {
  it('writes a size in the unit that keeps it above one', () => {
    expect(formatSize(512, 'en')).toBe('512 byte');
    expect(formatSize(1_400_000, 'en')).toBe('1.4 MB');
  });

  it('writes a short count and the dollar amount the head bills in', () => {
    expect(formatCompact(1_200_000, 'en')).toBe('1.2M');
    expect(formatUsd(1500, 'en')).toBe('$1,500.00');
  });

  it('names a weekday without the time zone moving it', () => {
    expect(formatWeekday(0, 'en')).toBe('Sunday');
    expect(formatWeekday(2, 'it')).toBe('martedì');
  });

  it('reads a server calendar day as that day, whatever the zone', () => {
    expect(formatCalendarDay('2026-11-02', 'it', 'long')).toBe('lunedì 2 novembre');
    expect(formatCalendarDay('2026-11-02', 'en', 'short')).toBe('Mon, Nov 2');
    expect(formatCalendarDay('2026-11-02', 'it', 'date', { now: NOW })).toBe('2 nov');
    expect(formatCalendarDay('2025-11-02', 'it', 'date', { now: NOW })).toBe('2 nov 2025');
    expect(formatCalendarDay('soon', 'en')).toBe('soon');
  });
});
