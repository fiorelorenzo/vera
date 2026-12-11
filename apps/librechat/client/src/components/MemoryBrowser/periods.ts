import { formatMonth } from '~/utils/format';

/** The heading a memory sits under in the list: today, yesterday, the last week, then one per month (the sheet of the memory page, LOR-1065). */
export type Period = {
  key: string;
  kind: 'today' | 'yesterday' | 'week' | 'month' | 'none';
  label?: string;
};

const startOfDay = (at: Date) => new Date(at.getFullYear(), at.getMonth(), at.getDate()).getTime();
const DAY_MS = 86_400_000;

/**
 * Which heading the day `iso` falls under, by the viewer's own calendar. Within the last seven days (today apart) is "this week", anything older is
 * its month, named with the year only when it is not this year's. A memory with no day has its own heading.
 */
export function periodOf(iso: string | null, now: Date, locale: string | undefined): Period {
  const at = iso == null ? null : new Date(iso);
  if (at == null || Number.isNaN(at.getTime())) {
    return { key: 'none', kind: 'none' };
  }
  const days = Math.floor((startOfDay(now) - startOfDay(at)) / DAY_MS);
  if (days <= 0) {
    return { key: 'today', kind: 'today' };
  }
  if (days === 1) {
    return { key: 'yesterday', kind: 'yesterday' };
  }
  if (days < 7) {
    return { key: 'week', kind: 'week' };
  }
  return {
    key: `${at.getFullYear()}-${at.getMonth()}`,
    kind: 'month',
    label: formatMonth(at, locale, { now }),
  };
}

/** The list cut into runs of one heading, in the order it came (it comes newest first, so a heading never comes back). */
export function groupByPeriod<T>(
  items: T[],
  now: Date,
  locale: string | undefined,
  dateOf: (item: T) => string | null,
): { period: Period; items: T[] }[] {
  const groups: { period: Period; items: T[] }[] = [];
  for (const item of items) {
    const period = periodOf(dateOf(item), now, locale);
    const last = groups[groups.length - 1];
    if (last != null && last.period.key === period.key) {
      last.items.push(item);
    } else {
      groups.push({ period, items: [item] });
    }
  }
  return groups;
}
