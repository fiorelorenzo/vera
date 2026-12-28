/**
 * TENANT-ONLY. Never goes upstream: see docs/administer/mail.md.
 *
 * The one place that sends mail for accounts, over the SMTP server the installation's tenant file names (`mail`, rendered into the head's
 * environment as `TENANT_MAIL`, its password as `TENANT_MAIL_PASSWORD_B64`). Without it, or without a public address to build links from
 * (`DOMAIN_CLIENT`, never a request's host), mail is off and every caller goes on as before.
 *
 * Each send is counted against a limit for the address and two for the installation before anything leaves, and what became of it is kept
 * for a month (`TenantMailSend`), so the page that made an invitation can say that the server refused it or the address bounced. Only what
 * the server says while the message is handed over is known: a bounce that comes back later lands in the sender's own mailbox.
 * Nothing here logs an address, a link or a password.
 */
const fs = require('node:fs');
const path = require('node:path');
const mongoose = require('mongoose');
const { tenantSchema } = require('./tenantScope');
const nodemailer = require('nodemailer');
const { logger, installationWork } = require('@librechat/data-schemas');
const paths = require('~/config/paths');
const { MARK_CID, composeMail } = require('./tenantMailTexts');

/** Sends of one kind to one address in an hour; `default` is every kind not named. */
const PER_ADDRESS = Object.freeze({ reset: 3, default: 5 });
/** Sends of one kind to one address in a day, where an hourly limit alone adds up: a browser with no cookie is a new device every time. */
const PER_ADDRESS_DAY = Object.freeze({ device: 5, device_company: 5 });
/** Mails one person may cause to guests in a day, invitations and endings together: the address is whatever they type. */
const PER_SENDER_DAY = 20;
/**
 * Sends of the whole installation in an hour and in a day. A password link is outside both: it goes only to an account that exists and
 * is limited by its address, so nobody using up the installation's mail stops someone getting back in.
 */
const PER_HOUR = 100;
const PER_DAY = 500;
const KEPT_SECONDS = 30 * 24 * 60 * 60;
/** One address and nothing else: a mail library reads `name<other@host>` or a list as somebody else than what is stored. */
const BARE_ADDRESS = /^[^\s@<>()[\]\\,;:"]{1,64}@[^\s@<>()[\]\\,;:"]{1,255}$/;
/** The kinds an invitation's row reports on. */
const INVITATION_KINDS = Object.freeze([
  'invite',
  'invite_company',
  'invite_join',
  'guest',
  'reset',
  'verify',
]);
const HOUR_MS = 60 * 60 * 1000;

const normalizeEmail = (email) => (typeof email === 'string' ? email.trim().toLowerCase() : '');

/** The saved SMTP settings, or null where mail is off. */
function mailSettings(env = process.env) {
  if (!env.TENANT_MAIL) {
    return null;
  }
  try {
    const { host, port = 587, security = 'starttls', from, user } = JSON.parse(env.TENANT_MAIL);
    if (!host || !from) {
      return null;
    }
    const password = user
      ? Buffer.from(env.TENANT_MAIL_PASSWORD_B64 ?? '', 'base64').toString('utf8')
      : undefined;
    return { host, port, security, from, ...(user ? { user, password } : {}) };
  } catch {
    return null;
  }
}

/** The installation's public address, which every link is built from. */
function publicUrl(env = process.env) {
  const value = (env.DOMAIN_CLIENT ?? '').trim().replace(/\/+$/, '');
  return /^https?:\/\//i.test(value) ? value : null;
}

const mailOn = () => mailSettings() !== null && publicUrl() !== null;

const appName = () => process.env.APP_TITLE || 'Vera';

/** The installation's mark, read once: the icon stamped with the tenant's brand, else the one in the sources. */
let mark;
function readMark() {
  if (mark !== undefined) {
    return mark;
  }
  mark = null;
  for (const file of [
    path.join(paths.dist, 'assets', 'apple-touch-icon-180x180.png'),
    path.join(paths.assets, 'apple-touch-icon-180x180.png'),
  ]) {
    try {
      mark = fs.readFileSync(file);
      break;
    } catch {
      // The next place.
    }
  }
  return mark;
}

/** What became of a send, from what nodemailer says went wrong. */
function outcomeOf(error) {
  const code = typeof error?.responseCode === 'number' ? error.responseCode : undefined;
  const coded = (state, reason) => ({ state, reason, ...(code ? { code } : {}) });
  if (error?.code === 'EAUTH') {
    return coded('refused', 'auth');
  }
  if (error?.code === 'ETLS' || /certificate|SSL|TLS/i.test(error?.message ?? '')) {
    return coded('refused', 'tls');
  }
  if (error?.command === 'RCPT TO' && code >= 500) {
    return coded('bounced', 'recipient');
  }
  if (error?.command === 'MAIL FROM') {
    return coded('refused', 'sender');
  }
  return code ? coded('refused', 'server') : coded('unreachable', 'network');
}

/**
 * Hands one message to the SMTP server of `settings`. Never throws; `detail` is what the server answered, for the person testing.
 * @returns {Promise<{ state: 'sent' | 'bounced' | 'refused' | 'unreachable', reason?: string, code?: number, detail?: string }>}
 */
async function transmit(settings, { to, subject, text, html, attachments }) {
  const { host, port, security, from, user, password } = settings;
  const transport = nodemailer.createTransport({
    host,
    port,
    secure: security === 'tls',
    requireTLS: security === 'starttls',
    ignoreTLS: security === 'none',
    ...(user ? { auth: { user, pass: password } } : {}),
    connectionTimeout: 10_000,
    greetingTimeout: 10_000,
    socketTimeout: 20_000,
  });
  try {
    await transport.sendMail({
      from: { name: appName(), address: from },
      to,
      subject,
      text,
      html,
      attachments,
      headers: { 'Auto-Submitted': 'auto-generated' },
    });
    return { state: 'sent' };
  } catch (error) {
    const detail = String(error?.response ?? '').slice(0, 200);
    return { ...outcomeOf(error), ...(detail ? { detail } : {}) };
  } finally {
    transport.close();
  }
}

/** The message of a kind, with the installation's name, mark and nothing fetched from outside. */
function messageOf(kind, language, values) {
  const image = readMark();
  return {
    ...composeMail(kind, language, { app: appName(), mark: image !== null, ...values }),
    attachments: image
      ? [{ filename: 'mark.png', content: image, cid: MARK_CID, contentType: 'image/png' }]
      : [],
  };
}

function sendModel() {
  if (mongoose.models.TenantMailSend) {
    return mongoose.models.TenantMailSend;
  }
  const schema = tenantSchema({
    to: { type: String, required: true },
    kind: { type: String, required: true },
    state: { type: String, required: true },
    reason: { type: String },
    code: { type: Number },
    /** Who caused a guest's mail, for the limit of one sender. */
    by: { type: String },
    at: { type: Date, default: Date.now, expires: KEPT_SECONDS },
  });
  schema.index({ to: 1, at: -1 });
  return mongoose.model('TenantMailSend', schema);
}

/**
 * @param {{ Sends?: () => import('mongoose').Model<any>, now?: () => number }} [deps]
 */
function createMailer(deps = {}) {
  const Sends = deps.Sends ?? sendModel;
  const now = deps.now ?? Date.now;

  /** Counts this send before it leaves: the record's id, or null when a limit is reached. The record is written first, so two at once both count. */
  async function reserve(to, kind, by) {
    const at = now();
    const record = await Sends().create({ to, kind, by, state: 'sending', at: new Date(at) });
    const counted = { state: { $ne: 'limited' } };
    const hourAgo = { $gt: new Date(at - HOUR_MS) };
    const dayAgo = { $gt: new Date(at - 24 * HOUR_MS) };
    const shared = kind !== 'reset';
    const count = (limited, filter) =>
      limited ? Sends().countDocuments({ ...counted, ...filter }) : 0;
    const [address, addressDay, sender, hour, day] = await Promise.all([
      count(true, { to, kind, at: hourAgo }),
      count(PER_ADDRESS_DAY[kind] !== undefined, { to, kind, at: dayAgo }),
      count(by !== undefined, { by, at: dayAgo }),
      count(shared, { kind: { $ne: 'reset' }, at: hourAgo }),
      count(shared, { kind: { $ne: 'reset' }, at: dayAgo }),
    ]);
    if (
      address > (PER_ADDRESS[kind] ?? PER_ADDRESS.default) ||
      addressDay > PER_ADDRESS_DAY[kind] ||
      sender > PER_SENDER_DAY ||
      hour > PER_HOUR ||
      day > PER_DAY
    ) {
      await Sends().updateOne({ _id: record._id }, { $set: { state: 'limited' } });
      return null;
    }
    return record._id;
  }

  /**
   * Sends one mail. `prepare` makes what the text needs (a new link among it) only once the limits let the send through, so a refused
   * send replaces no link; it answers null to send nothing. `record: false` keeps no trace of the address (an erasure's own notice).
   * `draft` sends over a server that is not saved yet (the test), and then the answer carries what that server said. `by` is who
   * caused a guest's mail. Anything that is not one bare address is refused before it is counted. Never throws.
   * @param {{ to: string, kind: string, language: string, values?: object, prepare?: (url: string) => Promise<object | null>, record?: boolean, draft?: object, by?: string }} args
   * @returns {Promise<{ state: 'off' | 'skipped' | 'limited' | 'sent' | 'bounced' | 'refused' | 'unreachable', reason?: string, code?: number, detail?: string }>}
   */
  async function send(args) {
    const { to: rawTo, kind, language, values = {}, prepare, record = true, draft, by } = args;
    const settings = draft ?? mailSettings();
    const url = publicUrl();
    const to = normalizeEmail(rawTo);
    if (!settings || !url || !to) {
      return { state: 'off' };
    }
    if (!BARE_ADDRESS.test(to)) {
      return { state: 'bounced', reason: 'recipient' };
    }
    try {
      /* TENANT-ONLY: the send log is the installation's: its limits count every address. */
      const logged = (work) => installationWork('installation-record', work);
      const reserved = record ? await logged(() => reserve(to, kind, by)) : undefined;
      if (reserved === null) {
        logger.warn(`[tenant/mail] ${kind}: not sent, a limit was reached`);
        return { state: 'limited' };
      }
      const prepared = prepare ? await prepare(url) : {};
      if (prepared === null) {
        if (reserved) {
          await logged(() => Sends().deleteOne({ _id: reserved }));
        }
        return { state: 'skipped' };
      }
      const { detail, ...outcome } = await transmit(settings, {
        to,
        ...messageOf(kind, language, { ...values, ...prepared }),
      });
      if (reserved) {
        await logged(() => Sends().updateOne({ _id: reserved }, { $set: outcome }));
      }
      if (outcome.state === 'sent') {
        logger.info(`[tenant/mail] ${kind}: sent`);
      } else {
        logger.warn(
          `[tenant/mail] ${kind}: ${outcome.state} (${outcome.reason}${outcome.code ? ` ${outcome.code}` : ''})`,
        );
      }
      return draft && detail ? { ...outcome, detail } : outcome;
    } catch (error) {
      logger.error(`[tenant/mail] ${kind}: not sent: ${error?.message ?? error}`);
      return { state: 'refused', reason: 'head' };
    }
  }

  /**
   * The last invitation or link mailed to each of `addresses`, for the page that shows the invitations.
   * @returns {Promise<Record<string, { kind: string, state: string, reason?: string, code?: number, at: Date }>>}
   */
  async function lastSends(addresses) {
    const wanted = [...new Set(addresses.map(normalizeEmail).filter(Boolean))];
    if (wanted.length === 0) {
      return {};
    }
    const records = await Sends()
      .find({ to: { $in: wanted }, kind: { $in: INVITATION_KINDS } })
      .sort({ at: -1 })
      .lean();
    const last = {};
    for (const { to, kind, state, reason, code, at } of records) {
      last[to] ??= { kind, state, ...(reason ? { reason } : {}), ...(code ? { code } : {}), at };
    }
    return last;
  }

  return { send, lastSends };
}

let shared;
function defaultMailer() {
  shared ??= createMailer();
  return shared;
}

module.exports = {
  BARE_ADDRESS,
  INVITATION_KINDS,
  PER_ADDRESS,
  PER_ADDRESS_DAY,
  PER_SENDER_DAY,
  PER_HOUR,
  PER_DAY,
  appName,
  createMailer,
  defaultMailer,
  mailOn,
  mailSettings,
  messageOf,
  publicUrl,
  sendModel,
  transmit,
};
