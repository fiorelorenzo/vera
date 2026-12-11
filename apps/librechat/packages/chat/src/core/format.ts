/**
 * The one place the head writes a date, a time, a number or an amount (LOR-1037). Everything is `Intl` in the language the
 * person reads the head in (never the browser's own locale, which can differ), and one kind of value has one format:
 *
 * | what      | rule                  | example     |
 * | --------- | --------------------- | ----------- |
 * | today     | the word, the time    | oggi 14:32  |
 * | yesterday | the word, the time    | ieri 09:10  |
 * | this year | day and month         | 2 nov       |
 * | any other | day, month, year      | 2 nov 2025  |
 * | numbers   | a point every 3 digits| 1.000.000   |
 * | amounts   | comma, currency after | 1.500,00 €  |
 *
 * The day words (and tomorrow) come from `Intl.RelativeTimeFormat`, so they are in the person's language without a string
 * of ours. A product component never builds an `Intl` formatter or calls `toLocale*String` itself: `format.guard.spec.ts`
 * fails when one does.
 */

export type DateInput = Date | string | number | null | undefined;

interface DateOptions {
  /** The moment "today" is measured from; tests state it. */
  now?: Date;
  /** The person's clock preference (12 or 24 hours) where they set one; absent, the language decides. */
  hour12?: boolean;
}

interface DayOptions extends DateOptions {
  /** `always` writes the year even for this year's days, where two days side by side (a range) are ambiguous without it. */
  year?: 'always';
}

const MS_PER_DAY = 86_400_000;

const formatters = new Map<
  string,
  Intl.DateTimeFormat | Intl.NumberFormat | Intl.RelativeTimeFormat
>();

/** A language tag Intl can use, else undefined (its own default): `i18n.language` can be anything a bundle was named. */
function safeLocale(lang: string | undefined): string | undefined {
  if (!lang) {
    return undefined;
  }
  try {
    return Intl.getCanonicalLocales(lang)[0];
  } catch {
    return undefined;
  }
}

function build(kind: 'date' | 'number' | 'relative', locale: string | undefined, options: object) {
  if (kind === 'date') {
    return new Intl.DateTimeFormat(locale, options);
  }
  if (kind === 'number') {
    return new Intl.NumberFormat(locale, options);
  }
  return new Intl.RelativeTimeFormat(locale, options);
}

function cached<T extends Intl.DateTimeFormat | Intl.NumberFormat | Intl.RelativeTimeFormat>(
  kind: 'date' | 'number' | 'relative',
  lang: string | undefined,
  options: object,
): T {
  const locale = safeLocale(lang);
  const key = `${kind}|${locale ?? ''}|${JSON.stringify(options)}`;
  let formatter = formatters.get(key);
  if (formatter == null) {
    formatter = build(kind, locale, options);
    formatters.set(key, formatter);
  }
  return formatter as T;
}

/** A value as a valid date, or null (an empty field, a malformed string). */
export function toDate(value: DateInput): Date | null {
  if (value == null || value === '') {
    return null;
  }
  const date = value instanceof Date ? value : new Date(value);
  return Number.isNaN(date.getTime()) ? null : date;
}

const startOfDay = (date: Date) =>
  new Date(date.getFullYear(), date.getMonth(), date.getDate()).getTime();

/** Whole calendar days from `now` to `date` in the person's time zone: 0 today, -1 yesterday, 1 tomorrow. */
function dayOffset(date: Date, now: Date): number {
  return Math.round((startOfDay(date) - startOfDay(now)) / MS_PER_DAY);
}

/** The time of day: "14:32" (a 12-hour language writes its own meridiem). */
export function formatTime(
  value: DateInput,
  lang: string | undefined,
  options: DateOptions = {},
): string {
  const date = toDate(value);
  if (date == null) {
    return '';
  }
  return cached<Intl.DateTimeFormat>('date', lang, {
    hour: '2-digit',
    minute: '2-digit',
    ...(options.hour12 != null && { hour12: options.hour12 }),
  }).format(date);
}

/** The calendar day alone: "2 nov" this year, "2 nov 2025" any other; with `year: 'always'`, always with the year. */
export function formatDay(
  value: DateInput,
  lang: string | undefined,
  options: DayOptions = {},
): string {
  const date = toDate(value);
  if (date == null) {
    return '';
  }
  const now = options.now ?? new Date();
  return cached<Intl.DateTimeFormat>('date', lang, {
    day: 'numeric',
    month: 'short',
    ...((options.year === 'always' || date.getFullYear() !== now.getFullYear()) && {
      year: 'numeric',
    }),
  }).format(date);
}

/** A month's own name, capitalised ("Novembre"), with the year only when it is not this year's ("Novembre 2025"). */
export function formatMonth(
  value: DateInput,
  lang: string | undefined,
  options: DateOptions = {},
): string {
  const date = toDate(value);
  if (date == null) {
    return '';
  }
  const now = options.now ?? new Date();
  const name = cached<Intl.DateTimeFormat>('date', lang, {
    month: 'long',
    ...(date.getFullYear() !== now.getFullYear() && { year: 'numeric' }),
  }).format(date);
  return name.charAt(0).toLocaleUpperCase() + name.slice(1);
}

/**
 * A moment: "oggi 14:32", "ieri 09:10" (and tomorrow), else the day alone ("2 nov", "2 nov 2025"). An empty or unreadable
 * value gives an empty string, so a caller decides what stands in its place.
 */
export function formatWhen(
  value: DateInput,
  lang: string | undefined,
  options: DateOptions = {},
): string {
  const date = toDate(value);
  if (date == null) {
    return '';
  }
  const now = options.now ?? new Date();
  const offset = dayOffset(date, now);
  if (offset >= -1 && offset <= 1) {
    const word = cached<Intl.RelativeTimeFormat>('relative', lang, { numeric: 'auto' }).format(
      offset,
      'day',
    );
    return `${word} ${formatTime(date, lang, options)}`;
  }
  return formatDay(date, lang, { now });
}

const AGO_STEPS: Array<[Intl.RelativeTimeFormatUnit, number]> = [
  ['minute', 60_000],
  ['hour', 3_600_000],
  ['day', MS_PER_DAY],
];

/**
 * How long ago (or how far ahead), where an age is what the person wants: "3 ore fa", "tra 2 ore", "ora". Past a week it is the
 * moment itself, since "34 days ago" asks the reader to count.
 */
export function formatAgo(
  value: DateInput,
  lang: string | undefined,
  options: DateOptions = {},
): string {
  const date = toDate(value);
  if (date == null) {
    return '';
  }
  const now = options.now ?? new Date();
  const delta = date.getTime() - now.getTime();
  const span = Math.abs(delta);
  if (span >= 7 * MS_PER_DAY) {
    return formatWhen(date, lang, { ...options, now });
  }
  const relative = cached<Intl.RelativeTimeFormat>('relative', lang, { numeric: 'auto' });
  if (span < 60_000) {
    return relative.format(0, 'second');
  }
  const [unit, size] = [...AGO_STEPS].reverse().find(([, ms]) => span >= ms) ?? AGO_STEPS[0];
  return relative.format(Math.round(delta / size), unit);
}

/** A span ahead of now in one unit, always as a count ("in 5 minutes", "in 3 days"), where "tomorrow" would hide the number. */
export function formatIn(
  amount: number,
  unit: Intl.RelativeTimeFormatUnit,
  lang: string | undefined,
): string {
  return cached<Intl.RelativeTimeFormat>('relative', lang, { numeric: 'always' }).format(
    amount,
    unit,
  );
}

/** A number with a point every three digits ("1.000.000"), grouped even at four digits, which `Intl` leaves bare in Italian. */
export function formatNumber(
  value: number,
  lang: string | undefined,
  options: Intl.NumberFormatOptions = {},
): string {
  return cached<Intl.NumberFormat>('number', lang, { useGrouping: 'always', ...options }).format(
    value,
  );
}

/** An amount in a currency, the symbol where the language puts it ("1.500,00 €"). Under a cent it keeps four decimals so a few tokens do not read as zero. */
export function formatMoney(
  value: number,
  currency: string,
  lang: string | undefined,
  options: Intl.NumberFormatOptions = {},
): string {
  const small = value > 0 && value < 0.01;
  return cached<Intl.NumberFormat>('number', lang, {
    style: 'currency',
    currency,
    useGrouping: 'always',
    minimumFractionDigits: small ? 4 : 2,
    maximumFractionDigits: small ? 4 : 2,
    ...options,
  }).format(value);
}

/** A share of a whole as a percentage ("30 %" in Italian), from a fraction (0.3). */
export function formatPercent(
  fraction: number,
  lang: string | undefined,
  maximumFractionDigits = 0,
): string {
  return cached<Intl.NumberFormat>('number', lang, {
    style: 'percent',
    maximumFractionDigits,
  }).format(fraction);
}

/** US dollars, the currency the head bills and reports in. */
export const formatUsd = (value: number, lang: string | undefined): string =>
  formatMoney(value, 'USD', lang);

/** A large count short ("1,2 Mln", "12 K") for a place too narrow for the whole number. */
export function formatCompact(value: number, lang: string | undefined): string {
  return cached<Intl.NumberFormat>('number', lang, {
    notation: 'compact',
    maximumFractionDigits: 1,
  }).format(value);
}

const BYTE_UNITS = ['byte', 'kilobyte', 'megabyte', 'gigabyte', 'terabyte'];

/** A size in bytes in the largest unit that keeps it above one ("1,4 MB"), decimal thousands as disks and downloads count. */
export function formatSize(bytes: number, lang: string | undefined): string {
  let value = Math.max(0, bytes);
  let unit = 0;
  while (value >= 1000 && unit < BYTE_UNITS.length - 1) {
    value /= 1000;
    unit += 1;
  }
  return cached<Intl.NumberFormat>('number', lang, {
    style: 'unit',
    unit: BYTE_UNITS[unit],
    maximumFractionDigits: unit === 0 ? 0 : 1,
  }).format(value);
}

/** A weekday's name; 0 is Sunday. */
export function formatWeekday(
  weekday: number,
  lang: string | undefined,
  style: 'long' | 'short' | 'narrow' = 'long',
): string {
  /** 2024-01-07 was a Sunday; UTC keeps the name from moving with the time zone. */
  return cached<Intl.DateTimeFormat>('date', lang, { weekday: style, timeZone: 'UTC' }).format(
    Date.UTC(2024, 0, 7 + weekday),
  );
}

/**
 * A calendar date the server wrote as `YYYY-MM-DD` (an all-day event, a chart's day), which names a day and no moment, so it
 * is read in UTC and never shifts with the person's time zone. `date` is the plain day ("2 nov", "2 nov 2025" in another year),
 * `short` adds the weekday ("mar 2 nov") and `long` writes it out ("martedì 2 novembre").
 */
export function formatCalendarDay(
  date: string,
  lang: string | undefined,
  style: 'date' | 'short' | 'long' = 'date',
  options: { now?: Date } = {},
): string {
  const [y, m, d] = date.split('-').map(Number);
  if (![y, m, d].every(Number.isFinite)) {
    return date;
  }
  const otherYear = y !== (options.now ?? new Date()).getFullYear();
  return cached<Intl.DateTimeFormat>('date', lang, {
    day: 'numeric',
    month: style === 'long' ? 'long' : 'short',
    ...(style !== 'date' && { weekday: style }),
    ...(style === 'date' && otherYear && { year: 'numeric' }),
    timeZone: 'UTC',
  }).format(Date.UTC(y, m - 1, d));
}

let supportedCurrencies: Set<string> | null | undefined;

/** True only for codes recognized as ISO-4217. `Intl.NumberFormat` accepts any well-formed three-letter code (`EUU`, `RMB`) without
 *  throwing, so the ISO-4217 set is the real guard against typo'd or non-ISO codes. */
export function isCurrencyCode(code: unknown): code is string {
  if (typeof code !== 'string' || code.length === 0) {
    return false;
  }
  const upper = code.toUpperCase();
  if (supportedCurrencies === undefined) {
    const supportedValuesOf = (
      Intl as typeof Intl & { supportedValuesOf?: (key: string) => string[] }
    ).supportedValuesOf;
    supportedCurrencies =
      typeof supportedValuesOf === 'function' ? new Set(supportedValuesOf('currency')) : null;
  }
  if (supportedCurrencies != null) {
    return supportedCurrencies.has(upper);
  }
  /** Older runtime without `supportedValuesOf`: accept any code Intl can build. */
  try {
    new Intl.NumberFormat(undefined, { style: 'currency', currency: upper });
    return true;
  } catch {
    return false;
  }
}

const digitsByCurrency = new Map<string, number>();

/** A currency's own minor unit as decimal places: USD and EUR 2, JPY 0, KWD 3. */
export function currencyDigits(code: string): number {
  let digits = digitsByCurrency.get(code);
  if (digits === undefined) {
    digits =
      cached<Intl.NumberFormat>('number', undefined, {
        style: 'currency',
        currency: code,
      }).resolvedOptions().maximumFractionDigits ?? 2;
    digitsByCurrency.set(code, digits);
  }
  return digits;
}
