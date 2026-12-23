import { MAX_ROWS, MAX_TITLE_CHARS, cleanText, extractResultText, safeHttpsUrl } from './safe';

export interface CalendarEvent {
  title: string;
  allDay: boolean;
  /** `YYYY-MM-DD` in the event's own offset. */
  startDate: string;
  /** `HH:mm` in the event's own offset; absent for an all-day event. */
  startTime?: string;
  /** For an all-day event this is the last day shown (the API's end is exclusive). */
  endDate: string;
  endTime?: string;
  /** Epoch milliseconds of the start; absent for an all-day event. */
  startMs?: number;
  /** `+02:00`, `-05:00` or `+00:00`; absent for an all-day event. */
  offset?: string;
  /** Only set for an https Google Calendar event URL. */
  url?: string;
}

export interface CalendarDay {
  date: string;
  events: CalendarEvent[];
}

export interface CalendarCardData {
  kind: 'calendar';
  days: CalendarDay[];
  /** Events in the result, drawn or not. */
  total: number;
  shown: number;
  /** The offset of the first timed event; a row shows its own offset only when it differs. */
  baseOffset?: string;
}

const HEADER = /^Successfully retrieved (?:(\d{1,5}) events?|event) from calendar '/;
/** The stamp may be followed by its zone and weekday in square brackets, which newer servers add. */
const LINE_TAIL =
  /^\(Starts: (\S+)(?: \[[^\]]*\])?, Ends: (\S+)(?: \[[^\]]*\])?\)(?: Meeting: \S+)? ID: (.+) \| Link: (.*)$/;
/** The first line of an event in the detailed layout: the fields follow on lines of their own. */
const DETAILED_TAIL = /^\(Starts: (\S+)(?: \[[^\]]*\])?, Ends: (\S+)(?: \[[^\]]*\])?\)$/;
const DETAILED_LINK = /^ {2}ID: \S+ \| Link: (.*)$/;
const STARTS = '" (Starts: ';
const DATE_ONLY = /^(\d{4})-(\d{2})-(\d{2})$/;
const DATE_TIME =
  /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})(?::\d{2}(?:\.\d+)?)?(Z|[+-]\d{2}:\d{2})$/;

interface Stamp {
  date: string;
  time?: string;
  offset?: string;
  /** The instant, for ordering. */
  ms?: number;
}

function validDate(y: number, m: number, d: number): boolean {
  const probe = new Date(Date.UTC(y, m - 1, d));
  return probe.getUTCFullYear() === y && probe.getUTCMonth() === m - 1 && probe.getUTCDate() === d;
}

/** A calendar date or an offset date-time, read without ever converting it to another zone. */
function parseStamp(value: string): Stamp | undefined {
  const dateOnly = DATE_ONLY.exec(value);
  if (dateOnly != null) {
    return validDate(+dateOnly[1], +dateOnly[2], +dateOnly[3]) ? { date: value } : undefined;
  }
  const dateTime = DATE_TIME.exec(value);
  if (dateTime == null) {
    return undefined;
  }
  const [, y, mo, d, hh, mm, zone] = dateTime;
  if (!validDate(+y, +mo, +d) || +hh > 23 || +mm > 59) {
    return undefined;
  }
  return {
    date: `${y}-${mo}-${d}`,
    time: `${hh}:${mm}`,
    offset: zone === 'Z' ? '+00:00' : zone,
    ms: Date.parse(value),
  };
}

function previousDay(date: string): string {
  const [y, m, d] = date.split('-').map(Number);
  return new Date(Date.UTC(y, m - 1, d - 1)).toISOString().slice(0, 10);
}

function parseEvent(line: string): CalendarEvent | undefined {
  if (!line.startsWith('- "')) {
    return undefined;
  }
  const split = line.lastIndexOf(STARTS);
  if (split < 3) {
    return undefined;
  }
  const tail = LINE_TAIL.exec(line.slice(split + 2));
  if (tail == null) {
    return undefined;
  }
  return toEvent(line.slice(3, split), tail[1], tail[2], tail[4]);
}

function toEvent(
  rawTitle: string,
  starts: string,
  ends: string,
  link: string,
): CalendarEvent | undefined {
  const start = parseStamp(starts);
  const end = parseStamp(ends);
  if (start == null || end == null || (start.time == null) !== (end.time == null)) {
    return undefined;
  }
  const title = cleanText(rawTitle, MAX_TITLE_CHARS);
  const url = safeHttpsUrl(
    link,
    (parsed) =>
      (parsed.hostname === 'www.google.com' || parsed.hostname === 'calendar.google.com') &&
      parsed.pathname.startsWith('/calendar/'),
  );
  if (start.time == null) {
    const lastDay = end.date > start.date ? previousDay(end.date) : start.date;
    return {
      title: title || '\u2013',
      allDay: true,
      startDate: start.date,
      endDate: lastDay < start.date ? start.date : lastDay,
      url,
    };
  }
  return {
    title: title || '\u2013',
    allDay: false,
    startDate: start.date,
    startTime: start.time,
    endDate: end.date,
    endTime: end.time,
    startMs: start.ms,
    offset: start.offset,
    url,
  };
}

/**
 * The events of the detailed layout, whose descriptions are free text other people wrote. Every
 * line that carries a start must be an event's own first line, so a title or a description that
 * imitates one leaves more of them than the header counts, and the caller refuses the whole result.
 */
function parseDetailed(lines: string[]): (CalendarEvent | undefined)[] | null {
  const heads: { title: string; starts: string; ends: string; links: string[] }[] = [];
  for (const line of lines) {
    const split = line.lastIndexOf(STARTS);
    if (split >= 0) {
      const tail = DETAILED_TAIL.exec(line.slice(split + 2));
      if (!line.startsWith('- "') || split < 3 || tail == null) {
        return null;
      }
      heads.push({ title: line.slice(3, split), starts: tail[1], ends: tail[2], links: [] });
      continue;
    }
    const link = DETAILED_LINK.exec(line);
    if (link != null && heads.length > 0) {
      heads[heads.length - 1].links.push(link[1]);
    }
  }
  // The event's own link line is always there, so a second one was written by somebody: no link then.
  return heads.map(({ title, starts, ends, links }) =>
    toEvent(title, starts, ends, links.length === 1 ? links[0] : ''),
  );
}

/**
 * Reads the text `get_events` returns for a window: a header line
 * (`Successfully retrieved N events from calendar '...' for ...:`) and one
 * `- "title" (Starts: ..., Ends: ...) ID: ... | Link: ...` line per event.
 * The detailed layout puts each event's fields on lines of their own (`parseDetailed`).
 * Fails closed: a missing header, or a count that disagrees with the events, yields `null`.
 */
export function parseCalendarEvents(output: unknown): CalendarCardData | null {
  const text = extractResultText(output);
  if (text == null) {
    return null;
  }
  const lines = text.split(/\r?\n/).filter((line) => line.trim().length > 0);
  const header = HEADER.exec(lines[0] ?? '');
  if (header == null || lines.length < 2) {
    return null;
  }
  const eventLines = lines.slice(1);
  const firstStart = eventLines[0].lastIndexOf(STARTS);
  const detailed = firstStart >= 0 && DETAILED_TAIL.test(eventLines[0].slice(firstStart + 2));
  const found = detailed ? parseDetailed(eventLines) : eventLines;
  // The header and the events must agree in both forms (a count, or the single-event form).
  if (found == null || found.length !== (header[1] != null ? Number(header[1]) : 1)) {
    return null;
  }
  const events: CalendarEvent[] = [];
  for (const item of found.slice(0, MAX_ROWS)) {
    // The count still matches, so an event that cannot be read is left out and the rest
    // are drawn (it stays in the full result, which the "N more" line points to).
    const event = typeof item === 'string' ? parseEvent(item) : item;
    if (event != null) {
      events.push(event);
    }
  }
  if (events.length === 0) {
    return null;
  }
  const byDay: Record<string, CalendarEvent[]> = {};
  for (const event of events) {
    (byDay[event.startDate] ??= []).push(event);
  }
  const days = Object.keys(byDay)
    .sort()
    .map((date) => ({
      date,
      events: byDay[date]
        .map((event, order) => ({ event, order }))
        .sort(
          (a, b) =>
            Number(!a.event.allDay) - Number(!b.event.allDay) ||
            (a.event.startMs ?? 0) - (b.event.startMs ?? 0) ||
            a.order - b.order,
        )
        .map(({ event }) => event),
    }));
  return {
    kind: 'calendar',
    days,
    total: found.length,
    shown: events.length,
    baseOffset: events.find((event) => event.offset != null)?.offset,
  };
}
