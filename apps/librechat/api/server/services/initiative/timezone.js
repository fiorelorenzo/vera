/**
 * TENANT-ONLY. Never goes upstream: see docs/develop/head/new-chat.md ("Initiative").
 *
 * The time zone the person's browser sends with a message and the language they read the page in are kept on their record when
 * they change, so the start of their day is theirs and what is written for them is in their language. Nothing waits on the write.
 */
const { logger } = require('@librechat/data-schemas');
const { personLanguage } = require('@librechat/api');
const db = require('~/models');
/** The person's local hour from which their day has started. */
const MORNING_HOUR = 6;

/** The person's local day (`YYYY-MM-DD`), hour and minute at `at`, in `zone`. */
function localTime(zone, at) {
  const parts = Object.fromEntries(
    new Intl.DateTimeFormat('en-CA', {
      timeZone: zone,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      hourCycle: 'h23',
    })
      .formatToParts(new Date(at))
      .map((part) => [part.type, part.value]),
  );
  return {
    day: `${parts.year}-${parts.month}-${parts.day}`,
    hour: Number(parts.hour),
    minute: Number(parts.minute),
  };
}

/** Whether `zone` is a time zone this server knows. */
function isZone(zone) {
  if (typeof zone !== 'string' || zone === '' || zone.length > 64) {
    return false;
  }
  try {
    new Intl.DateTimeFormat('en', { timeZone: zone });
    return true;
  } catch {
    return false;
  }
}

/** The language of a request that names one (the page's choice or the browser's), resolved as the head resolves it. */
function languageNamed(headers) {
  const named =
    /(?:^|;\s*)lang=/.test(headers?.cookie ?? '') || Boolean(headers?.['accept-language']);
  return named ? personLanguage(headers) : undefined;
}

/** A scheduled or woken run carries no browser of the person's: nothing of it is kept. */
function rememberLocale(req, _res, next) {
  const held = req.user?.personalization;
  const zone = req.body?.timezone;
  const language = languageNamed(req.headers);
  const changed = req._isAgentTrigger
    ? {}
    : {
        ...(zone !== held?.timezone && isZone(zone) ? { 'personalization.timezone': zone } : {}),
        ...(language && language !== held?.language
          ? { 'personalization.language': language }
          : {}),
      };
  if (req.user?.id && Object.keys(changed).length > 0) {
    Promise.resolve(db.updateUser(req.user.id, changed)).catch((error) =>
      logger.warn(`[initiative] the locale was not kept: ${error?.message ?? error}`),
    );
  }
  next();
}

/** The person's time zone: their browser's, else the installation's, else UTC. */
async function zoneOf(person) {
  const found = await db.getUserById(person.id, 'personalization.timezone');
  const own = found?.personalization?.timezone;
  const installation = (process.env.TENANT_TIMEZONE ?? '').trim();
  if (isZone(own)) {
    return own;
  }
  return isZone(installation) ? installation : 'UTC';
}

module.exports = { MORNING_HOUR, isZone, localTime, zoneOf, rememberLocale };
