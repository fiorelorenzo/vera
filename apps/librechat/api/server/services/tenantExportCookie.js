/** TENANT-ONLY. The cookie that opens a person's export for a few minutes after their proof, and what takes it away when they sign out. */
const COOKIE = 'vera_export';
const COOKIE_PATH = '/api/user/export';

/** A browser somebody signed out of keeps nothing that opens their archive. */
const forgetExportCookie = (req, res, next) => {
  res.clearCookie(COOKIE, { path: COOKIE_PATH });
  next();
};

module.exports = { COOKIE, COOKIE_PATH, forgetExportCookie };
