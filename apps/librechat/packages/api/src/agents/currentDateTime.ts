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
