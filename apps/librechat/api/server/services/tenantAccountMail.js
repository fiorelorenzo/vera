/**
 * TENANT-ONLY. Never goes upstream: see docs/administer/mail.md.
 *
 * Which mail a person's account gets, and in which language: an invitation or a link an administrator made, a password asked for from the
 * sign-in page, a new address to confirm, a sign-in from a new device, access ended and data erased. Every function is a no-op where mail
 * is off (`tenantMail.js`) and none throws: the action it follows has already happened.
 *
 * A person reads the language their page had at their last message, else the one this request names, else the installation's.
 */
const crypto = require('node:crypto');
const uap = require('ua-parser-js');
const mongoose = require('mongoose');
const { tenantSchema } = require('./tenantScope');
const { logger, installationWork } = require('@librechat/data-schemas');
const { isEnabled, personLanguage, shouldUseSecureCookie } = require('@librechat/api');
const { defaultMailer, mailOn } = require('./tenantMail');
const { describeDevice, formatWhen, LANGUAGES } = require('./tenantMailTexts');
const { homeTeamName } = require('./tenantAccess');

const DEVICE_COOKIE = 'vera_device';
const DEVICE_TOKEN = /^[\w-]{32}$/;
/** A browser keeps a cookie at most this long, and a device not seen for this long is new again. */
const DEVICE_SECONDS = 400 * 24 * 60 * 60;

const passwordsOn = () => isEnabled(process.env.ALLOW_EMAIL_LOGIN);

function deviceModel() {
  if (mongoose.models.TenantSignInDevice) {
    return mongoose.models.TenantSignInDevice;
  }
  const schema = tenantSchema({
    userId: { type: String, required: true },
    hash: { type: String, required: true },
    at: { type: Date, default: Date.now, expires: DEVICE_SECONDS },
  });
  schema.index({ userId: 1, hash: 1 }, { unique: true });
  return mongoose.model('TenantSignInDevice', schema);
}

/**
 * @param {{
 *   User?: () => import('mongoose').Model<any>,
 *   Devices?: () => import('mongoose').Model<any>,
 *   mailer?: () => ReturnType<typeof defaultMailer>,
 *   invites?: () => { mintOwn: (args: { email: string, kind: 'reset' | 'verify' }) => Promise<{ token: string, expiresAt: Date } | null> },
 * }} [deps]
 */
function createAccountMail(deps = {}) {
  const User = deps.User ?? (() => mongoose.models.User);
  const Devices = deps.Devices ?? deviceModel;
  const mailer = deps.mailer ?? defaultMailer;
  const invites = deps.invites ?? (() => require('./tenantInvites').defaultInvites());

  /** What is known of who reads at `email`: their language and their time zone. */
  async function readerAt(email, headers) {
    /* TENANT-ONLY: whoever reads at an address, for the language and the hour of a mail to it. */
    const account = await installationWork('directory', () =>
      User().findOne({ email }, 'personalization.language personalization.timezone').lean(),
    );
    const saved = account?.personalization?.language;
    return {
      language: LANGUAGES.includes(saved) ? saved : personLanguage(headers),
      timeZone: account?.personalization?.timezone || process.env.TENANT_TIMEZONE,
    };
  }

  const guarded = async (what, run) => {
    try {
      return await run();
    } catch (error) {
      logger.error(`[tenant/mail] ${what}: ${error?.message ?? error}`);
      return { state: 'refused', reason: 'head' };
    }
  };

  /**
   * Mails a link an administrator or an inviter just made. Under company sign-in an invitation says to use the company account,
   * and one for a person account (`mailOnly`) says to join, since it sets no password.
   * @param {{ kind: 'invite' | 'reset' | 'guest', email: string, token: string, expiresAt: Date, guestUntil?: Date, mailOnly?: boolean, headers?: object, by?: string }} args
   *   `by` is who invited a guest, whose mails are limited
   */
  const link = ({ kind, email, token, expiresAt, guestUntil, mailOnly, headers, by }) =>
    guarded(kind, async () => {
      const { language, timeZone } = await readerAt(email, headers);
      let sent = kind;
      if (kind === 'invite' && !passwordsOn()) {
        sent = 'invite_company';
      } else if (kind === 'invite' && mailOnly) {
        sent = 'invite_join';
      }
      return mailer().send({
        to: email,
        kind: sent,
        language,
        by,
        prepare: async (url) => ({
          ...(mailOnly ? { team: homeTeamName() } : {}),
          link: `${url}/invite#${token}`,
          until: formatWhen(new Date(expiresAt), language, timeZone),
          ...(guestUntil
            ? { guestUntil: formatWhen(new Date(guestUntil), language, timeZone) }
            : {}),
        }),
      });
    });

  /** A link the head makes itself, only once the limits let it be sent, so a refused send leaves the earlier link alone. */
  const own = (kind, email, headers) =>
    guarded(kind, async () => {
      if (!mailOn()) {
        return { state: 'off' };
      }
      const { language, timeZone } = await readerAt(email, headers);
      return mailer().send({
        to: email,
        kind,
        language,
        prepare: async (url) => {
          const made = await invites().mintOwn({ email, kind });
          return made
            ? {
                link: `${url}/invite#${made.token}`,
                until: formatWhen(new Date(made.expiresAt), language, timeZone),
              }
            : null;
        },
      });
    });

  /** "Forgot password?": nothing is counted or kept for an address with no password account. */
  const requestReset = (rawEmail, headers) =>
    guarded('reset', async () => {
      const email = String(rawEmail ?? '')
        .trim()
        .toLowerCase();
      if (!mailOn() || !passwordsOn() || !email) {
        return { state: 'off' };
      }
      const account = await installationWork('sign-in', () =>
        User().findOne({ email }, '_id provider').lean(),
      );
      if (!account || (account.provider ?? 'local') !== 'local') {
        return { state: 'skipped' };
      }
      return own('reset', email, headers);
    });

  /** The address an administrator just gave a person: they confirm that mail reaches them there. */
  const verifyAddress = (email, headers) => own('verify', email, headers);

  /** `by` is who ended a guest, whose mails to guests are limited. */
  const ended = (email, by) =>
    guarded('ended', async () => {
      if (!mailOn()) {
        return { state: 'off' };
      }
      const { language } = await readerAt(email);
      return mailer().send({ to: email, kind: 'ended', language, by });
    });

  /** The language is the one noted when the erasure was asked: the account is gone by now. No record of the address is kept. */
  const erased = ({ email, language }) =>
    guarded('erased', async () =>
      mailer().send({
        to: email,
        kind: 'erased',
        language: LANGUAGES.includes(language) ? language : personLanguage(undefined),
        record: false,
      }),
    );

  /** An invitation into a team: the same link for an address with an account and one without. */
  const teamInvite = ({ email, teamName, fromName, token, expiresAt }) =>
    guarded('team_invite', async () => {
      const { language, timeZone } = await readerAt(email);
      return mailer().send({
        to: email,
        kind: 'team_invite',
        language,
        prepare: async (url) => ({
          team: teamName,
          from: fromName,
          link: `${url}/invite#${token}`,
          until: formatWhen(new Date(expiresAt), language, timeZone),
        }),
      });
    });

  /** Tells somebody a team passed to them because its owner's account was erased. */
  const teamHandedOn = (email, team) =>
    guarded('team_owner', async () => {
      if (!mailOn()) {
        return { state: 'off' };
      }
      const { language } = await readerAt(email);
      return mailer().send({
        to: email,
        kind: 'team_owner',
        language,
        prepare: async (url) => ({ team, link: url }),
      });
    });

  async function remember(user, hash, req) {
    const userId = String(user._id);
    const at = new Date();
    if (await Devices().findOneAndUpdate({ userId, hash }, { $set: { at } })) {
      return;
    }
    /* The first device an account is seen on is the one it starts with: there is nothing to tell. */
    const others = await Devices().exists({ userId });
    await Devices().updateOne({ userId, hash }, { $set: { at } }, { upsert: true });
    if (!others) {
      return;
    }
    const { language, timeZone } = await readerAt(user.email, req.headers);
    const { browser, os } = uap(req.headers['user-agent']);
    const password = passwordsOn() && (user.provider ?? 'local') === 'local';
    await mailer().send({
      to: user.email,
      kind: password ? 'device' : 'device_company',
      language,
      prepare: async (url) => ({
        device: describeDevice(language, { browser: browser.name, system: os.name }),
        when: formatWhen(at, language, timeZone),
        ...(password ? { link: `${url}/forgot-password` } : {}),
      }),
    });
  }

  /**
   * At each new session: gives the browser its device cookie and, when the account has been seen on others and not on this one, mails the
   * person. The cookie is set before this returns; the rest does not hold the sign-in.
   * @returns {Promise<void>}
   */
  function noticeSignIn(user, req, res) {
    if (!mailOn() || !user?.email || !req?.headers || typeof res?.cookie !== 'function') {
      return Promise.resolve();
    }
    let token = req.cookies?.[DEVICE_COOKIE];
    if (!DEVICE_TOKEN.test(token ?? '')) {
      token = crypto.randomBytes(24).toString('base64url');
    }
    res.cookie(DEVICE_COOKIE, token, {
      httpOnly: true,
      sameSite: 'lax',
      secure: shouldUseSecureCookie(),
      maxAge: DEVICE_SECONDS * 1000,
    });
    const hash = crypto.createHash('sha256').update(token).digest('hex');
    return remember(user, hash, req).catch((error) => {
      logger.warn(`[tenant/mail] a sign-in was not noted: ${error?.message ?? error}`);
    });
  }

  return {
    link,
    requestReset,
    verifyAddress,
    ended,
    erased,
    teamHandedOn,
    teamInvite,
    noticeSignIn,
    readerAt,
  };
}

let shared;
function defaultAccountMail() {
  shared ??= createAccountMail();
  return shared;
}

module.exports = { DEVICE_COOKIE, createAccountMail, defaultAccountMail, deviceModel };
