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

function rememberLocale(req, _res, next) {
  const zone = req.body?.timezone;
  const language = personLanguage(req.headers);
  const held = req.user?.personalization;
  const changed = {
    ...(zone !== held?.timezone && isZone(zone) ? { 'personalization.timezone': zone } : {}),
    ...(language !== held?.language ? { 'personalization.language': language } : {}),
  };
  if (req.user?.id && Object.keys(changed).length > 0) {
    Promise.resolve(db.updateUser(req.user.id, changed)).catch((error) =>
      logger.warn(`[initiative] the locale was not kept: ${error?.message ?? error}`),
    );
  }
  next();
}

module.exports = { isZone, rememberLocale };
