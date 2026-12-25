/**
 * TENANT-ONLY. Never goes upstream: see docs/head/new-chat.md ("Initiative").
 *
 * The time zone the person's browser sends with a message is kept on their record when it changes, so the start of their day
 * is theirs. Nothing waits on the write.
 */
const { logger } = require('@librechat/data-schemas');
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

function rememberTimezone(req, _res, next) {
  const zone = req.body?.timezone;
  if (req.user?.id && zone !== req.user.personalization?.timezone && isZone(zone)) {
    Promise.resolve(db.updateUser(req.user.id, { 'personalization.timezone': zone })).catch(
      (error) => logger.warn(`[initiative] the time zone was not kept: ${error?.message ?? error}`),
    );
  }
  next();
}

module.exports = { isZone, rememberTimezone };
