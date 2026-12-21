const cookie = require('cookie');
const { logger, runAsSystem } = require('@librechat/data-schemas');
const {
  createOptionalShareFileAuth,
  clearCloudFrontCookies,
  isTwoFactorEnrollmentRequired,
  isTokenRetired,
  isEnabled,
} = require('@librechat/api');
const { getUserById, findSession } = require('~/models');
const { isAccessEnded } = require('~/server/services/accessEnded');

module.exports = createOptionalShareFileAuth({
  parseCookie: cookie.parse,
  getUserById,
  findSession,
  runAsSystem,
  clearCloudFrontCookies,
  enrollmentRequired: isTwoFactorEnrollmentRequired,
  tokenRetired: isTokenRetired,
  accessEnded: isAccessEnded,
  enabled: isEnabled,
  warn: (...args) => logger.warn(...args),
});
