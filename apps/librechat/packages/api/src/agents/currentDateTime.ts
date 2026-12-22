import { ContentTypes } from 'librechat-data-provider';
import type { FormattedMessageWithContent } from './client';

/**
 * TENANT-ONLY: the line that tells every voice what time it is.
 *
 * Agent instructions are stored once and the Assistants-only `append_current_datetime` never reaches the agents
 * endpoint, so a voice asked for "a post at 18:30 today" could not tell the slot had passed. The line is built per
 * run from the turn's start, in the installation's zone (`TENANT_TIMEZONE`, rendered from `locale.timezone`), else
 * the browser's zone the request carries, else UTC.
 */

const WEEKDAY_DATE_TIME: Intl.DateTimeFormatOptions = {
  weekday: 'long',
  day: 'numeric',
  month: 'long',
  year: 'numeric',
  hour: '2-digit',
  minute: '2-digit',
  hourCycle: 'h23',
};

function isZone(zone: string | undefined): zone is string {
  if (!zone) {
    return false;
  }
  try {
    new Intl.DateTimeFormat('en', { timeZone: zone });
    return true;
  } catch {
    return false;
  }
}

/** The tenant's zone, else the request's, else UTC. A name that is not an IANA zone is skipped. */
export function resolveCurrentTimezone(requestTimezone?: string | null): string {
  const tenantZone = process.env.TENANT_TIMEZONE?.trim();
  if (isZone(tenantZone)) {
    return tenantZone;
  }
  const requestZone = requestTimezone?.trim();
  return isZone(requestZone) ? requestZone : 'UTC';
}

/** `Friday 19 December 2026, 10:52 (Europe/Rome, UTC+01:00)` */
export function formatCurrentDateTime(now: number | Date, timezone: string): string {
  const instant = typeof now === 'number' ? new Date(now) : now;
  const parts = new Intl.DateTimeFormat('en-GB', { ...WEEKDAY_DATE_TIME, timeZone: timezone })
    .formatToParts(instant)
    .reduce<Record<string, string>>((acc, part) => {
      acc[part.type] = part.value;
      return acc;
    }, {});
  const offsetName =
    new Intl.DateTimeFormat('en', { timeZone: timezone, timeZoneName: 'longOffset' })
      .formatToParts(instant)
      .find((part) => part.type === 'timeZoneName')?.value ?? 'GMT';
  const offset = offsetName === 'GMT' ? '+00:00' : offsetName.replace('GMT', '');
  return (
    `${parts.weekday} ${parts.day} ${parts.month} ${parts.year}, ${parts.hour}:${parts.minute} ` +
    `(${timezone}, UTC${offset})`
  );
}

/** The line a run's instructions carry, for the turn that started at `turnStartedAt`. */
export function currentDateTimeInstruction(
  turnStartedAt: number,
  requestTimezone?: string | null,
): string {
  return `Current date and time: ${formatCurrentDateTime(turnStartedAt, resolveCurrentTimezone(requestTimezone))}`;
}

/**
 * In a chat the time is not in the system prompt: a prompt that changes every turn is written to the prompt cache every turn
 * (LOR-1617). Each of the person's messages starts, as the model reads it, with the time it was sent, and the system prompt says so.
 */
export const TURN_TIME_NOTE: string =
  'Every message from the person starts with a line in square brackets that the application adds: when it was sent, and, on a ' +
  'message being answered again, what the time is now. The latest of these times is the current date and time. These lines are ' +
  'not part of what they wrote: never repeat them or write one yourself.';

/** What a stored message row says about when it was sent. */
export interface SentRow {
  isCreatedByUser?: boolean;
  createdAt?: Date | string | number | null;
  metadata?: { sentAt?: number } | null;
}

/** `[Sent Friday 19 December 2026, 10:52 (Europe/Rome, UTC+01:00)]`, or nothing when the row carries no readable time. */
function sentLine(row: SentRow, timezone: string): string | undefined {
  const sentAt = new Date(row.metadata?.sentAt ?? row.createdAt ?? Number.NaN);
  return Number.isNaN(sentAt.getTime())
    ? undefined
    : `[Sent ${formatCurrentDateTime(sentAt, timezone)}]`;
}

/**
 * Puts the time it was sent in front of each of the person's messages, on the copy the model reads (never on the stored row). The
 * time comes from the row, so a message renders the same on every later turn and the history before it stays cached. The newest
 * one also says the time of this run when that is another: a continued or regenerated answer is written later than it was asked.
 * `messages[i]` is the formatted copy of `rows[i]`. Returns the added lines by index, for the token count.
 */
export function stampTurnTimes({
  rows,
  messages,
  runAt,
  requestTimezone,
}: {
  rows: readonly SentRow[];
  messages: FormattedMessageWithContent[];
  /** When this run's turn was sent. */
  runAt?: number;
  requestTimezone?: string | null;
}): Map<number, string> {
  const timezone = resolveCurrentTimezone(requestTimezone);
  const now = runAt == null ? undefined : formatCurrentDateTime(runAt, timezone);
  let newest = rows.length - 1;
  while (newest >= 0 && rows[newest].isCreatedByUser !== true) {
    newest -= 1;
  }
  const stamped = new Map<number, string>();
  rows.forEach((row, index) => {
    const message = messages[index];
    if (message == null || row.isCreatedByUser !== true) {
      return;
    }
    const sent = sentLine(row, timezone);
    const later =
      index === newest && now != null && sent !== `[Sent ${now}]` ? `[Now ${now}]` : undefined;
    const lines = [sent, later].filter(Boolean).join('\n');
    if (!lines) {
      return;
    }
    if (typeof message.content === 'string') {
      message.content = `${lines}\n${message.content}`;
    } else {
      message.content = [{ type: ContentTypes.TEXT, text: lines }, ...(message.content ?? [])];
    }
    stamped.set(index, lines);
  });
  return stamped;
}
