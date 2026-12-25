/**
 * TENANT-ONLY. Never goes upstream: see docs/head/new-chat.md ("Initiative").
 *
 * The time zone the person's browser sends with a message and the language they read the page in are kept on their record when
 * they change, so the start of their day is theirs and what is written for them is in their language. Nothing waits on the write.
 */
const { logger } = require('@librechat/data-schemas');
const { personLanguage } = require('@librechat/api');
const db = require('~/models');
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

/** The language a request names itself: the page's choice or the browser's. The installation's default is not the person's. */
function languageNamed(headers) {
  const named =
    /(?:^|;\s*)lang=/.test(headers?.cookie ?? '') || Boolean(headers?.['accept-language']);
  return named ? personLanguage(headers, '') : undefined;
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

module.exports = { isZone, rememberLocale };
