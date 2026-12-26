/**
 * TENANT-ONLY. Never goes upstream: see docs/administer/mail.md.
 *
 * "Forgot password?" where mail is configured: the head's own link (single use, in the fragment, an hour) instead of upstream's reset, and
 * the same answer for every address, given before anything is looked up, so neither the words nor the time say whether an account exists.
 * Without mail, or with company sign-in, the request goes on to upstream's handler, which refuses it.
 */
const { PASSWORD_RESET_REQUEST_MESSAGE, isEnabled } = require('@librechat/api');
const { defaultAccountMail } = require('~/server/services/tenantAccountMail');
const { tenantActive } = require('~/server/services/tenantAccess');
const { mailOn } = require('~/server/services/tenantMail');

/** Whether the sign-in page offers a reset by mail. */
const mailResetOn = () => tenantActive() && mailOn() && isEnabled(process.env.ALLOW_EMAIL_LOGIN);

function createMailReset({ accountMail = defaultAccountMail } = {}) {
  return function tenantMailReset(req, res, next) {
    if (!mailResetOn()) {
      return next();
    }
    const email = req.body?.email;
    res.status(200).json({ message: PASSWORD_RESET_REQUEST_MESSAGE });
    if (typeof email === 'string' && email.length <= 320) {
      void accountMail().requestReset(email, req.headers);
    }
  };
}

module.exports = { createMailReset, mailResetOn, tenantMailReset: createMailReset() };
