/**
 * TENANT-ONLY. Never goes upstream: see docs/develop/fork.md.
 *
 * What a guest session may reach: a list of what it may, and 403 for every other request. Never a list of what it may not:
 * the head's route surface is mostly upstream's and grows with every merge, so a route nobody thought about is refused by
 * default (`guestSession.spec.js` walks every route the booted head registers and fails on one outside this list that answers anything
 * but 403). The role itself, `GUEST`, has every permission off, but that is not what keeps a guest out: a route that checks no
 * permission would let it in.
 *
 * Mounted once, ahead of every router. It reads the request's bearer token by every strategy a route's own sign-in check may
 * accept it with (`jwt`, and `openidJwt` for a company sign-in under `OPENID_REUSE_TOKENS`). A request with no token, or one
 * that is not a guest's, passes through untouched and the route's own check judges it: an ended or deleted account, a retired
 * token, a bad signature, a machine's key. A company session neither strategy reads is answered 401 outside the list.
 *
 * What is on the list, and why each is safe for a person who holds nothing:
 *   - the configuration (`GET /api/config`), the guest's own sign-in and session (`/api/auth/`: login, logout, refresh, the password
 *     reset, and its own passkeys; not register, two-factor, the CloudFront and Graph token routes) and the account's own record, its terms
 *     and its deletion: they act on the caller's own account and never on anyone's data;
 *   - the head's reading of its own role (`GET /api/roles/GUEST`), which the client reads to know what to draw;
 *   - a chat shared with the guest: the shared link's view, its configuration and its files, read only (`GET /api/share/:shareId...`;
 *     whether this link reaches this guest is the link's own access list, `canAccessSharedLink`);
 *   - an artifact shared with the guest: its list, its thumbnail and its ticket (`/api/artifacts/items...`, which list and open only what
 *     the artifact's share names), and the ticketed or public files of one (`/api/artifacts/view/...`, `/api/artifacts/public/...`), which
 *     take no session at all.
 * A guest holds no capability, so it cannot share, write, answer or close anything: those routes are not on the list.
 *
 * Paths are matched as they arrive, case sensitive, with at most one trailing slash. Express routes without regard to case and to
 * doubled slashes, so a path spelled in an unusual way is refused here even where a router would have served it: the list errs to refusing.
 */
const cookies = require('cookie');
const passport = require('passport');
const { isEnabled } = require('@librechat/api');
const { isGuest } = require('~/server/services/guestRole');

/** One segment of a path: anything but a slash (`req.path` is not decoded, so an encoded slash stays inside it). */
const SEG = '[^/]+';

/** `[method, path]` pairs a guest may call. A method is `GET` (which also lets `HEAD` through) or `*` for every method. */
const ALLOWED = [
  ['GET', new RegExp('^/api/config$')],
  /* the guest's own sign-in: password, reset and an optional passkey; never register, two-factor, the cloud and OBO token routes */
  ['POST', new RegExp('^/api/auth/(login|logout|refresh|requestPasswordReset|resetPassword)$')],
  ['POST', new RegExp('^/api/auth/passkey/(login|register)/(options|verify)$')],
  ['GET', new RegExp('^/api/auth/passkey$')],
  ['PATCH', new RegExp(`^/api/auth/passkey/${SEG}$`)],
  ['DELETE', new RegExp(`^/api/auth/passkey/${SEG}$`)],
  ['GET', new RegExp('^/api/user$')],
  ['GET', new RegExp('^/api/user/terms$')],
  ['POST', new RegExp('^/api/user/terms/accept$')],
  ['DELETE', new RegExp('^/api/user/delete$')],
  ['GET', new RegExp('^/api/roles/GUEST$')],
  ['GET', new RegExp(`^/api/share/${SEG}$`)],
  ['GET', new RegExp(`^/api/share/${SEG}/config$`)],
  ['GET', new RegExp(`^/api/share/${SEG}/files/${SEG}$`)],
  ['GET', new RegExp(`^/api/share/${SEG}/files/${SEG}/(preview|download)$`)],
  ['GET', new RegExp('^/api/artifacts/items$')],
  ['GET', new RegExp(`^/api/artifacts/items/${SEG}/(thumb|ticket)$`)],
  ['GET', new RegExp(`^/api/artifacts/view/${SEG}(/.*)?$`)],
  ['GET', new RegExp(`^/api/artifacts/public/${SEG}/${SEG}(/.*)?$`)],
];

/**
 * Whether a guest may make this request.
 * @param {string} method the request's method
 * @param {string} path the request's path, without its query
 */
function isGuestAllowed(method, path) {
  const verb = method === 'HEAD' ? 'GET' : method;
  const bare = path.length > 1 && path.endsWith('/') ? path.slice(0, -1) : path;
  return ALLOWED.some(
    ([allowed, pattern]) => (allowed === '*' || allowed === verb) && pattern.test(bare),
  );
}

const hasBearer = (req) => /^Bearer\s+\S/i.test(String(req.headers.authorization ?? ''));

const hasStrategy = (name) =>
  typeof passport._strategy === 'function' && passport._strategy(name) != null;

/** Whether the request says its session is the company sign-in's own token (`OPENID_REUSE_TOKENS`). */
const openIdSession = (req) =>
  isEnabled(process.env.OPENID_REUSE_TOKENS) &&
  hasStrategy('openidJwt') &&
  cookies.parse(String(req.headers.cookie ?? '')).token_provider === 'openid';

/** The user a strategy reads in the request's bearer token, or null. A strategy that errors rejects. */
function userBy(strategy, req, res) {
  return new Promise((resolve, reject) => {
    passport.authenticate(strategy, { session: false }, (err, user) =>
      err ? reject(err) : resolve(user || null),
    )(req, res, reject);
  });
}

/**
 * Who the request's session stands for, by every strategy a route's own check may accept it with (`requireJwtAuth`,
 * `optionalJwtAuth`): a guest by any of them is a guest here.
 */
async function sessionUser(req, res) {
  const first = openIdSession(req) ? await userBy('openidJwt', req, res) : null;
  return isGuest(first) ? first : ((await userBy('jwt', req, res)) ?? first);
}

/**
 * The gate. `authenticate(req, res)` resolves the session's user (or null) and is the one thing a spec replaces.
 * @param {{ authenticate?: (req: object, res: object) => Promise<object | null> }} [deps]
 */
function createGuestGate({ authenticate = sessionUser } = {}) {
  return async function guestGate(req, res, next) {
    if (!hasBearer(req)) {
      return next();
    }
    let user;
    try {
      user = await authenticate(req, res);
    } catch (error) {
      return next(error);
    }
    if (isGuestAllowed(req.method, req.path)) {
      return next();
    }
    /* A company session nobody could read is nobody's to pass: the answer a route's own check gives it, and the client renews. */
    if (user == null && openIdSession(req)) {
      return res.status(401).json({ message: 'Unauthorized' });
    }
    if (!isGuest(user)) {
      return next();
    }
    return res.status(403).json({
      code: 'GUEST_FORBIDDEN',
      message: 'This account can only read what was shared with it',
    });
  };
}

module.exports = { ALLOWED, isGuestAllowed, createGuestGate, guestGate: createGuestGate() };
