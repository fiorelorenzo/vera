import { isCronCadence } from 'librechat-data-provider';
import type { TScheduleCadence } from 'librechat-data-provider';
import type { WeekStartDay } from '~/utils/clock';
import type { LocalizeFunction } from '~/common';
import { formatTime, formatWeekday } from '~/utils/format';

/** Mirrors the server's default weekly day (Monday) when a weekly cadence omits
 *  daysOfWeek, so an API-created/migrated `frequency: 'weekly'` renders as weekly. */
const WEEKLY_DEFAULT_DAY = 1;

export const UTC_TIMEZONE = 'UTC';

export const formatScheduleTime = (
  hour: number,
  minute: number,
  locale?: string,
  hour12?: boolean,
): string => formatTime(new Date(2000, 0, 1, hour, minute), locale, { hour12 });

export const formatScheduleDay = (day: number, locale?: string): string =>
  formatWeekday(day, locale, 'long');

/** The pill label, the locale's narrowest weekday form ("M", "T"). The long name is
 *  the accessible one: narrow forms repeat within a week and read poorly aloud. Narrow
 *  rather than "Mon": seven pills share one third of the dialog at `md` (the height
 *  budget keeps them to a single line there), which three-letter labels overflow. */
export const formatScheduleDayNarrow = (day: number, locale?: string): string =>
  formatWeekday(day, locale, 'narrow');

const CRON_NUMBER = /^\d{1,2}$/;

/** A day-of-week field of plain numbers, lists and ranges as the 0-6 Sunday-first indices it names, or null for anything else. */
const cronDays = (field: string): number[] | null => {
  const days = new Set<number>();
  for (const part of field.split(',')) {
    const range = /^(\d)(?:-(\d))?$/.exec(part);
    if (range == null) {
      return null;
    }
    const from = Number(range[1]);
    const to = range[2] == null ? from : Number(range[2]);
    if (from > 7 || to > 7 || to < from) {
      return null;
    }
    for (let day = from; day <= to; day += 1) {
      days.add(day % 7);
    }
  }
  return [...days].sort((a, b) => a - b);
};

/**
 * The structured cadence a five-field cron expression is exactly, when it is one of the plain ones (every hour at a minute, every day,
 * the weekdays or chosen days of the week at one time), else null. Used only to say it in words; what runs is still the expression.
 */
export const plainCadenceOfCron = (expression: string): TScheduleCadence | null => {
  const fields = expression.trim().split(/\s+/);
  if (fields.length !== 5) {
    return null;
  }
  const [minuteField, hourField, dayOfMonth, month, dayOfWeek] = fields;
  if (
    !CRON_NUMBER.test(minuteField) ||
    Number(minuteField) > 59 ||
    dayOfMonth !== '*' ||
    month !== '*'
  ) {
    return null;
  }
  const minute = Number(minuteField);
  if (hourField === '*' && dayOfWeek === '*') {
    return { frequency: 'hourly', hour: 0, minute };
  }
  if (!CRON_NUMBER.test(hourField) || Number(hourField) > 23) {
    return null;
  }
  const hour = Number(hourField);
  if (dayOfWeek === '*') {
    return { frequency: 'daily', hour, minute };
  }
  const days = cronDays(dayOfWeek);
  if (days == null || days.length === 0) {
    return null;
  }
  if (days.length === 7) {
    return { frequency: 'daily', hour, minute };
  }
  if (days.join() === '1,2,3,4,5') {
    return { frequency: 'weekdays', hour, minute };
  }
  return { frequency: 'weekly', hour, minute, daysOfWeek: days };
};

export const describeCadence = (
  cadence: TScheduleCadence,
  localize: LocalizeFunction,
  locale?: string,
  hour12?: boolean,
  weekStartsOn: WeekStartDay = 0,
): string => {
  if (isCronCadence(cadence)) {
    // The expressions a person would otherwise read as five fields and that one of the structured cadences says in a
    // sentence are said that way (LOR-729). Anything else is shown verbatim rather than guessed at: a five-field expression can
    // say things no sentence template covers, and a wrong summary of what someone typed is worse than what they already read.
    const plain = plainCadenceOfCron(cadence.expression);
    if (plain != null) {
      return describeCadence(plain, localize, locale, hour12, weekStartsOn);
    }
    return localize('com_ui_schedule_runs_cron', { expression: cadence.expression });
  }
  const { frequency, hour, minute, daysOfWeek } = cadence;
  if (frequency === 'hourly') {
    return localize('com_ui_schedule_runs_hourly', {
      minute: String(minute).padStart(2, '0'),
    });
  }

  const time = formatScheduleTime(hour, minute, locale, hour12);
  if (frequency === 'weekdays') {
    return localize('com_ui_schedule_runs_weekdays', { time });
  }
  if (frequency === 'weekly') {
    // A weekly cadence with no daysOfWeek is valid — the server fires it on the
    // default weekly day — so render it as weekly (not daily) using that same day.
    const effectiveDays =
      daysOfWeek != null && daysOfWeek.length > 0 ? daysOfWeek : [WEEKLY_DEFAULT_DAY];
    // Reads in the user's own week order (e.g. "Fri, Sat, Sun" when the week starts
    // Monday), not raw ascending Sunday-first, which would otherwise read a
    // wrap-around selection like Sat+Sun+Mon as "Sun, Mon, Sat".
    const sortedDays = [...effectiveDays].sort(
      (a, b) => ((a - weekStartsOn + 7) % 7) - ((b - weekStartsOn + 7) % 7),
    );
    const days = sortedDays.map((day) => formatScheduleDay(day, locale)).join(', ');
    return localize('com_ui_schedule_runs_weekly', { days, time });
  }
  return localize('com_ui_schedule_runs_daily', { time });
};

/** One previewed occurrence, in the schedule's own zone. */
export const formatRunInstant = (
  date: Date,
  timezone: string,
  locale?: string,
  hour12?: boolean,
): string =>
  new Intl.DateTimeFormat(locale, {
    timeZone: timezone,
    weekday: 'short',
    day: 'numeric',
    month: 'short',
    hour: 'numeric',
    minute: '2-digit',
    hour12,
  }).format(date);

export const resolveLocalTimezone = (): string =>
  Intl.DateTimeFormat().resolvedOptions().timeZone || UTC_TIMEZONE;

/** The modern IANA names the runtime accepts but `supportedValuesOf` leaves out:
 *  that enumeration reports CLDR's legacy canonical forms (`Asia/Calcutta`,
 *  `Europe/Kiev`), so the name a user actually searches for would find nothing.
 *  This is tzdb's rename set, not every alias the runtime tolerates: deprecated
 *  links (`US/Eastern`, `Etc/GMT+5`) point at zones already listed under their
 *  canonical names, and offering them would duplicate each zone under a stale or
 *  sign-inverted spelling. Each entry is probed before inclusion, so an engine
 *  that rejects or already lists one simply drops it. */
const MODERN_ZONE_NAMES = [
  'Asia/Kolkata',
  'Europe/Kyiv',
  'Asia/Ho_Chi_Minh',
  'Asia/Yangon',
  'Asia/Kathmandu',
  'America/Nuuk',
  'Africa/Asmara',
  'Atlantic/Faroe',
  'Pacific/Chuuk',
  'Pacific/Pohnpei',
  'Pacific/Kanton',
  'America/Atikokan',
  'America/Argentina/Buenos_Aires',
  'America/Argentina/Catamarca',
  'America/Argentina/Cordoba',
  'America/Argentina/Jujuy',
  'America/Argentina/Mendoza',
  'America/Indiana/Indianapolis',
  'America/Kentucky/Louisville',
];

const zoneIsAccepted = (zone: string): boolean => {
  try {
    new Intl.DateTimeFormat(undefined, { timeZone: zone });
    return true;
  } catch {
    return false;
  }
};

/**
 * Every IANA zone the runtime knows, with the user's own zone and UTC pinned first.
 * `Intl.supportedValuesOf` is unavailable on older engines, so the pinned pair
 * doubles as the fallback list: a user who cannot browse zones can still keep the
 * one their schedule already uses.
 */
export const buildTimezoneOptions = (localTimezone: string, storedTimezone?: string): string[] => {
  const pinned = [localTimezone, UTC_TIMEZONE];
  if (storedTimezone != null && storedTimezone.length > 0) {
    pinned.push(storedTimezone);
  }
  const seen = new Set(pinned);
  const listed =
    typeof Intl.supportedValuesOf === 'function' ? Intl.supportedValuesOf('timeZone') : [];
  const rest = Array.from(
    new Set([
      ...listed,
      // Only when the engine could enumerate at all: the fallback list is the pinned
      // pair by design, and extra browsable names would not change that.
      ...(listed.length > 0 ? MODERN_ZONE_NAMES.filter(zoneIsAccepted) : []),
    ]),
  )
    .filter((zone) => !seen.has(zone))
    .sort();
  return [...seen, ...rest];
};

/** Keyed by locale and zone. The offsets exist to tell two similar NAMES apart, so
 *  serving one computed earlier in the session is fine even across a DST change,
 *  and it saves rebuilding ~400 `Intl.DateTimeFormat`s on every dialog open. */
const offsetCache = new Map<string, string>();

/** The zone's current offset, e.g. `GMT+2`, so two similar names are tellable apart. */
export const formatTimezoneOffset = (timezone: string, locale?: string): string => {
  const cacheKey = `${locale ?? ''}|${timezone}`;
  const cached = offsetCache.get(cacheKey);
  if (cached != null) {
    return cached;
  }
  let offset = '';
  try {
    const parts = new Intl.DateTimeFormat(locale, {
      timeZone: timezone,
      timeZoneName: 'shortOffset',
    }).formatToParts(new Date());
    offset = parts.find((part) => part.type === 'timeZoneName')?.value ?? '';
  } catch {
    offset = '';
  }
  offsetCache.set(cacheKey, offset);
  return offset;
};
