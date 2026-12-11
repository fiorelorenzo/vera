import { alertsProblem, fractionsOf, percentsOf, periodRange, windowState } from '../usage/model';

describe('periods', () => {
  const now = Date.parse('2026-10-22T15:00:00Z');
  it('counts today as the last day of 7 and 30 days', () => {
    expect(periodRange({ id: '7d', from: '', to: '' }, now)).toEqual({
      from: '2026-10-16',
      to: '2026-10-22',
    });
    expect(periodRange({ id: '30d', from: '', to: '' }, now)).toEqual({
      from: '2026-09-23',
      to: '2026-10-22',
    });
  });
  it('starts this month on its first day', () => {
    expect(periodRange({ id: 'month', from: '', to: '' }, now)).toEqual({
      from: '2026-10-01',
      to: '2026-10-22',
    });
  });
  it('refuses a custom range that is incomplete or runs backwards, and accepts one day', () => {
    expect(periodRange({ id: 'custom', from: '', to: '' }, now)).toBeNull();
    expect(periodRange({ id: 'custom', from: '2026-10-05', to: '2026-10-01' }, now)).toBeNull();
    expect(periodRange({ id: 'custom', from: '2026-10-05', to: '2026-10-05' }, now)).toEqual({
      from: '2026-10-05',
      to: '2026-10-05',
    });
  });
});

describe('a window state follows the alert thresholds', () => {
  it('warns at the first and errors at the second', () => {
    expect(windowState(0.79, [0.8, 0.95])).toBe('ok');
    expect(windowState(0.8, [0.8, 0.95])).toBe('warning');
    expect(windowState(0.95, [0.8, 0.95])).toBe('error');
  });
  it('with one threshold, errors only when the window is spent', () => {
    expect(windowState(0.9, [0.7])).toBe('warning');
    expect(windowState(1, [0.7])).toBe('error');
  });
});

describe('the alert thresholds an administrator may set', () => {
  it('accepts one to four ascending whole percents from 1 to 100', () => {
    expect(alertsProblem([80, 95])).toBeNull();
    expect(alertsProblem([100])).toBeNull();
    expect(alertsProblem([10, 20, 30, 40])).toBeNull();
  });
  it('refuses empty, too many, out of range, not a number, and not ascending', () => {
    expect(alertsProblem([])).toBe('empty');
    expect(alertsProblem([10, 20, 30, 40, 50])).toBe('max');
    expect(alertsProblem([0])).toBe('range');
    expect(alertsProblem([101])).toBe('range');
    expect(alertsProblem([Number.NaN])).toBe('range');
    expect(alertsProblem([95, 80])).toBe('order');
    expect(alertsProblem([80, 80])).toBe('order');
  });
  it('turns percents into the tenant fractions without float noise', () => {
    expect(fractionsOf([80, 95, 7])).toEqual([0.8, 0.95, 0.07]);
    expect(percentsOf([0.8, 0.95])).toEqual([80, 95]);
  });
});
