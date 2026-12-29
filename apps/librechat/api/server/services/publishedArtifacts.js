const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { logger } = require('@librechat/data-schemas');
const { ownsRecord } = require('./tenantAccess');
const { isOutsider } = require('./guestRole');
const { identityHeaders } = require('./tenantIdentity');

/**
 * Product patch: the artifacts an agent publishes for the owner to look at (docs/develop/head/artifacts.md, "The artifacts page").
 *
 * The box's artifacts service (the assistant repo's `src/services/artifacts`, the one writer, reached by `agent-artifact`,
 * its MCP endpoint and its HTTP API) writes one directory per artifact into a directory on the host,
 * `<slug>/index.html` plus whatever it references, an `artifact.json` manifest and an optional `thumb.png`. The
 * deployment mounts that directory read-only at `TENANT_ARTIFACTS_DIR`. Nothing here writes to it: this lists
 * manifests, mints and checks the ticket an artifact's frame is loaded with, and resolves a request to one regular
 * file under one artifact's directory. The one thing that is not read from the mount is "he opened it": `markSeen`
 * tells the service, with the service's bearer (`ARTIFACTS_API_KEY`, in the head's env like every declared credential), and the service records it in the manifest this reads back as `seen`.
 *
 * An artifact belongs to the person it was published for: the
 * service stamps the manifest with their `userId` and a manifest with none is the owner's. Everything here that names a
 * person (`listArtifacts`, `readManifest`, `readThumb`) takes the signed-in `user` and answers as if an artifact that is
 * not theirs did not exist; a call that names no user sees nothing. The owner may share it: the manifest's `share` names
 * the people, or everyone, who then see it read only (`roleOf` is the one rule, `src/services/artifacts/store.mjs` applies the same
 * one), and only a manifest the service wrote can say so.
 *
 * An artifact is a page written by an agent, so its script is untrusted. It is never served from a route that
 * trusts the session: it is served under a signed ticket in the path (a frame cannot send the session's Bearer
 * token) with a `sandbox` policy that gives the document an opaque origin (see the route).
 */

/** The slug contract of the box's command, and the only directory names read. */
const SLUG = /^[a-z0-9][a-z0-9-]{1,62}$/;
const MANIFEST_MAX_BYTES = 16 * 1024;
const THUMB_MAX_BYTES = 2 * 1024 * 1024;
/** One served file. An artifact is a sketch, not a download area. */
const FILE_MAX_BYTES = 50 * 1024 * 1024;
const MAX_ITEMS = 200;
const TITLE_MAX = 160;
const PROJECT_MAX = 80;
const QUESTION_MAX = 400;
const QUESTIONS_MAX = 6;
const OPTIONS_MAX = 6;
const OPTION_MAX = 120;
const ANSWER_MAX = 800;
const QUESTION_ID = /^[a-z0-9][a-z0-9_-]{0,31}$/;
/** The shape of a conversation id the head's routes accept (`routes/tenant.js`). */
const CONVERSATION_ID = /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,126}$/;
const BY_MAX = 60;
/** A head user id as the identity helper accepts one, and how many people one artifact is shared with by name. */
const USER_ID = /^[A-Za-z0-9._:-]{1,64}$/;
const SHARE_MAX_USERS = 50;
const TEAM_ID = /^[0-9a-f]{24}$/;
const SHARE_MAX_TEAMS = 20;
/** A public link's secret as the service mints it (`src/services/artifacts/store.mjs`, `PUBLIC_TOKEN`): anything else stored is not a link. */
const PUBLIC_TOKEN = /^[A-Za-z0-9_-]{32}$/;
const SEEN_TIMEOUT_MS = 3000;
const MAX_PATH_CHARS = 1024;
const MAX_SEGMENT_CHARS = 255;
const MAX_SEGMENTS = 16;
/** How long a ticket opens an artifact. A frame that is reloaded after this asks for a new one. */
const TICKET_TTL_MS = 60 * 60 * 1000;
const TICKET_KEY_LABEL = 'published-artifacts-ticket-v1';
const PNG_MAGIC = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

/** Extension to type. An extension not here is a download, never a guess: the route also sends `nosniff`. */
const TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.htm': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.map': 'application/json; charset=utf-8',
  '.txt': 'text/plain; charset=utf-8',
  '.md': 'text/plain; charset=utf-8',
  '.csv': 'text/csv; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.avif': 'image/avif',
  '.ico': 'image/x-icon',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
  '.ttf': 'font/ttf',
  '.otf': 'font/otf',
  '.mp4': 'video/mp4',
  '.webm': 'video/webm',
  '.mp3': 'audio/mpeg',
  '.wav': 'audio/wav',
  '.wasm': 'application/wasm',
};

/** A positive whole number of days from the deployment's environment, or the default. */
const daysFromEnv = (name, fallback) => {
  const value = Number(process.env[name]);
  return Number.isInteger(value) && value > 0 && value <= 3650 ? value : fallback;
};

/**
 * How long an artifact stays open and from which day the list warns, as the deployment says (`artifacts.retentionDays`
 * and `artifacts.noticeDays` in tenant.yaml). The page words them; the sweep that deletes is the publisher's.
 */
function retention() {
  const retentionDays = daysFromEnv('TENANT_ARTIFACTS_RETENTION_DAYS', 14);
  const noticeDays = daysFromEnv('TENANT_ARTIFACTS_NOTICE_DAYS', 10);
  return { retentionDays, noticeDays: Math.min(noticeDays, retentionDays - 1) };
}

const artifactsRoot = () => {
  const dir = process.env.TENANT_ARTIFACTS_DIR;
  return typeof dir === 'string' && path.isAbsolute(dir) ? dir : null;
};

const isArtifactsConfigured = () => artifactsRoot() != null;

const clip = (value, max) => {
  const text = String(value ?? '')
    .replace(/\s+/g, ' ')
    .trim();
  return text.length > max ? `${text.slice(0, max - 1)}\u2026` : text;
};

/**
 * `file` opened, when it is a regular file of at most `maxBytes`: not following a final symlink, and not blocking on a
 * FIFO (a read-only open of one waits for a writer, which would hold a request and a thread for ever), then checked
 * from the descriptor it was opened as.
 */
async function openRegular(file, maxBytes) {
  let handle;
  try {
    handle = await fs.promises.open(
      file,
      fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK,
    );
    const stat = await handle.stat();
    if (!stat.isFile() || stat.size > maxBytes) {
      await handle.close();
      return null;
    }
    return { handle, size: stat.size };
  } catch {
    if (handle) {
      await handle.close().catch(() => {});
    }
    return null;
  }
}

/**
 * The directory of artifact `slug`: its real path, only when that path is exactly `<real root>/<slug>`. A slug
 * that is a symlink out of the root, or a root reached through one, is refused here, before any file is named.
 */
async function artifactDir(slug) {
  const root = artifactsRoot();
  if (root == null || typeof slug !== 'string' || !SLUG.test(slug)) {
    return null;
  }
  try {
    const realRoot = await fs.promises.realpath(root);
    const dir = path.join(realRoot, slug);
    const stat = await fs.promises.lstat(dir);
    if (!stat.isDirectory() || stat.isSymbolicLink()) {
      return null;
    }
    const realDir = await fs.promises.realpath(dir);
    return realDir === dir ? realDir : null;
  } catch {
    return null;
  }
}

/** The manifest file of `slug` as parsed JSON, or `null` when there is none or it cannot be read. */
async function readRawManifest(slug) {
  const dir = await artifactDir(slug);
  if (dir == null) {
    return null;
  }
  const opened = await openRegular(path.join(dir, 'artifact.json'), MANIFEST_MAX_BYTES);
  if (opened == null) {
    return null;
  }
  try {
    return JSON.parse(await opened.handle.readFile({ encoding: 'utf8' }));
  } catch {
    return null;
  } finally {
    await opened.handle.close().catch(() => {});
  }
}

/**
 * Who an artifact is shared with, as the manifest's `share` says (`src/tenant/artifact-share.mjs` is the same rule): `{ everyone,
 * users, teams? }`, or `null` when it is private. Anything stored that is not that shape is read as private, never trusted.
 */
function readShare(stored) {
  if (stored == null || typeof stored !== 'object' || Array.isArray(stored)) {
    return null;
  }
  const users = [];
  for (const id of Array.isArray(stored.users) ? stored.users : []) {
    if (typeof id === 'string' && USER_ID.test(id) && !users.includes(id)) {
      users.push(id);
    }
    if (users.length >= SHARE_MAX_USERS) {
      break;
    }
  }
  const teams = [
    ...new Set(
      (Array.isArray(stored.teams) ? stored.teams : []).filter(
        (id) => typeof id === 'string' && TEAM_ID.test(id),
      ),
    ),
  ].slice(0, SHARE_MAX_TEAMS);
  const everyone = stored.everyone === true;
  return everyone || users.length > 0 || teams.length > 0
    ? { everyone, users, ...(teams.length > 0 && { teams }) }
    : null;
}

/**
 * What `user` is to the artifact whose manifest is `raw`: `'owner'` (the person it was published for; an unstamped one is
 * nobody's), `'reader'` (it is shared with everyone, with them by name or with one of `teams`, the teams they are in: read only;
 * "everyone" is the installation's people, never a guest, which reads only what names it), or `null` (it is none of theirs, and then it
 * does not exist for them). With the tenant layer off every person is the owner, as for every other record.
 */
function roleOf(raw, user, teams = []) {
  if (ownsRecord(user, typeof raw?.userId === 'string' ? raw.userId : undefined)) {
    return 'owner';
  }
  const share = readShare(raw?.share);
  const uid = String(user?.id ?? user?._id ?? '');
  const everyone = share?.everyone === true && !isOutsider(user);
  const named = uid !== '' && share?.users.includes(uid);
  const teamed = share?.teams?.some((id) => teams.includes(id));
  return share != null && (everyone || named || teamed) ? 'reader' : null;
}

/** The teams `user` is in, read at most once, and only when a manifest asked about names a team. */
function teamsReader(user) {
  let held;
  return (raw) =>
    readShare(raw.share)?.teams == null
      ? []
      : (held ??= require('~/models').getUserTeamIds(String(user?.id ?? user?._id ?? '')));
}

/** Whether the artifact `slug` may be read by `user`: theirs, or shared with them. An unreadable manifest is nobody's. */
async function canRead(slug, user) {
  const raw = await readRawManifest(slug);
  return raw != null && roleOf(raw, user, await teamsReader(user)(raw)) != null;
}

/** Whether a manifest's public link is past its own end; one with none never is. */
const linkEnded = (raw) =>
  raw.publicExpiresAt != null && !(Date.parse(raw.publicExpiresAt) > Date.now());

/**
 * Whether `token` is the public link of artifact `slug` right now: read from the manifest on every call, so turning the
 * link off or closing the artifact ends it with the next request. The service is the only writer of the token; this compares in
 * constant time and says nothing about why a link does not open (no such artifact, a link that is off, a wrong token: all `false`).
 */
async function isPublicLink(slug, token) {
  if (typeof token !== 'string' || !PUBLIC_TOKEN.test(token)) {
    return false;
  }
  const raw = await readRawManifest(slug);
  if (
    raw?.slug !== slug ||
    typeof raw.publicToken !== 'string' ||
    !PUBLIC_TOKEN.test(raw.publicToken)
  ) {
    return false;
  }
  /* A link past its end says nothing either: the artifact and the token stay, so its owner can renew it. */
  if (linkEnded(raw)) {
    return false;
  }
  return crypto.timingSafeEqual(Buffer.from(raw.publicToken), Buffer.from(token));
}

/** The title of artifact `slug` as its manifest says it (clipped), or `''`: the frame's tab title, whoever opens the ticket. */
async function readTitle(slug) {
  const raw = await readRawManifest(slug);
  return raw?.slug === slug ? clip(raw.title, TITLE_MAX) : '';
}

/**
 * The questions an artifact asks, as the page shows them, from the manifest's own: anything that is not a well-formed question
 * or answer is left out (the manifest is data an agent wrote), every text is clipped, and a choice's answer must be one of its
 * options. `[]` for an artifact that asks none (every one published before an artifact could ask).
 */
function readQuestions(stored) {
  if (!Array.isArray(stored)) {
    return [];
  }
  const out = [];
  for (const q of stored.slice(0, QUESTIONS_MAX)) {
    if (
      q == null ||
      typeof q.id !== 'string' ||
      !QUESTION_ID.test(q.id) ||
      clip(q.text, QUESTION_MAX) === ''
    ) {
      continue;
    }
    const options =
      q.kind === 'choice' && Array.isArray(q.options)
        ? q.options
            .slice(0, OPTIONS_MAX)
            .filter((o) => typeof o === 'string' && o !== '')
            .map((o) => clip(o, OPTION_MAX))
        : null;
    const entry = {
      id: q.id,
      text: clip(q.text, QUESTION_MAX),
      kind: options != null && options.length >= 2 ? 'choice' : 'open',
    };
    if (entry.kind === 'choice') {
      entry.options = options;
    }
    if (q.optional === true) {
      entry.optional = true;
    }
    const value = typeof q.answer?.value === 'string' ? clip(q.answer.value, ANSWER_MAX) : '';
    const at = Date.parse(q.answer?.at);
    if (
      value !== '' &&
      Number.isFinite(at) &&
      (entry.kind === 'open' || entry.options.includes(value))
    ) {
      entry.answer = { value, at: new Date(at).toISOString() };
    }
    out.push(entry);
  }
  return out;
}

/** Whether `user` has opened it: the owner's mark, or the reader's own. */
const openedBy = (raw, user, role) =>
  Number.isFinite(
    Date.parse(role === 'owner' ? raw.seenAt : raw.seenBy?.[String(user?.id ?? user?._id ?? '')]),
  );

/**
 * Not news to a reader: it reaches them as one of everybody and was published before their account was made. What names them is
 * news whenever it was published.
 */
const thereBefore = (raw, user, role, createdMs) => {
  const joined = new Date(user?.createdAt ?? 0).getTime();
  const named = readShare(raw.share)?.users.includes(String(user?.id ?? user?._id ?? ''));
  return role !== 'owner' && !named && createdMs < joined;
};

/**
 * One artifact's manifest as the page shows it, or `null` when it is not a published artifact or is not `user`'s. The
 * stamp is never part of the answer.
 */
async function readManifest(slug, user, teamsOf = teamsReader(user)) {
  const dir = await artifactDir(slug);
  if (dir == null) {
    return null;
  }
  const raw = await readRawManifest(slug);
  if (raw == null) {
    return null;
  }
  const role = roleOf(raw, user, await teamsOf(raw));
  if (role == null) {
    return null;
  }
  const createdMs = Date.parse(raw?.createdAt);
  const title = clip(raw?.title, TITLE_MAX);
  if (raw?.slug !== slug || title === '' || !Number.isFinite(createdMs)) {
    return null;
  }
  const index = await openRegular(path.join(dir, 'index.html'), FILE_MAX_BYTES);
  if (index == null) {
    return null;
  }
  await index.handle.close();
  const questions = readQuestions(raw.questions);
  const required = questions.filter((q) => q.optional !== true);
  const optional = questions.filter((q) => q.optional === true);
  const answered = required.filter((q) => q.answer != null).length;
  const optionalAnswered = optional.filter((q) => q.answer != null).length;
  const postedMs = Date.parse(raw.posted?.at);
  return {
    slug,
    title,
    project: clip(raw.project, PROJECT_MAX),
    question: clip(raw.question, QUESTION_MAX),
    by: clip(raw.by, BY_MAX),
    createdAt: new Date(createdMs).toISOString(),
    /** When it clears itself: the date the publisher filed, null for never, and for a manifest older than that createdAt plus the deployment's days. */
    expiresAt: expiryOf(raw.expiresAt, createdMs),
    /**
     * Whether this person has opened it: the service writes `seenAt` the first time the owner does and `seenBy[<their id>]` the
     * first time a reader does. A replaced artifact starts unseen.
     */
    seen: openedBy(raw, user, role) || thereBefore(raw, user, role, createdMs),
    /** `owner` answers and shares; `reader` sees it, its questions and their answers, read only. */
    role,
    /** Who else sees it: only the owner is told. */
    ...(role === 'owner' ? { share: readShare(raw.share) ?? { everyone: false, users: [] } } : {}),
    /** Whether a public view-only link is on; the owner also gets its secret, to build the address the dialog shows. */
    public:
      typeof raw.publicToken === 'string' && PUBLIC_TOKEN.test(raw.publicToken) && !linkEnded(raw),
    ...(role === 'owner' &&
    typeof raw.publicToken === 'string' &&
    PUBLIC_TOKEN.test(raw.publicToken)
      ? {
          publicToken: raw.publicToken,
          ...(typeof raw.publicExpiresAt === 'string'
            ? { publicExpiresAt: raw.publicExpiresAt }
            : {}),
        }
      : {}),
    /**
     * What it asks and what was answered: `answered` of `total` count the REQUIRED questions only (the list's
     * "1 of 2 answered"), the optional ones are counted apart. `complete` is every required one answered; `allAnswered` every
     * question, required or optional, which is what posts the answers by itself.
     */
    questions,
    answered,
    total: required.length,
    optionalAnswered,
    optionalTotal: optional.length,
    complete: questions.length > 0 && answered === required.length,
    allAnswered: questions.length > 0 && answered + optionalAnswered === questions.length,
    /** The conversation the answers go back into, and when they did (the service records it). */
    ...(role === 'owner' &&
    typeof raw.conversationId === 'string' &&
    CONVERSATION_ID.test(raw.conversationId)
      ? { conversationId: raw.conversationId }
      : {}),
    ...(Number.isFinite(postedMs) ? { postedAt: new Date(postedMs).toISOString() } : {}),
  };
}

/**
 * Tell the artifacts service that the signed-in person opened `slug` (`POST /artifacts/<slug>/seen`, with the service's
 * one bearer, `ARTIFACTS_API_KEY`, which is in the head's env like every credential the tenant declares, and with several
 * users the person's signed identity for the audience `artifacts`, so the service marks it only if it is theirs). Best
 * effort: no service address or key configured, a
 * refusal, an answer that is not 2xx or a service that is down is logged and the artifact opens regardless. Resolves
 * whether the service recorded it.
 */
async function markSeen(slug, user) {
  const base = process.env.TENANT_ARTIFACTS_URL;
  const key = process.env.ARTIFACTS_API_KEY;
  if (!base || !key || typeof slug !== 'string' || !SLUG.test(slug)) {
    return false;
  }
  /** Several users: no signed identity, no call (the service would refuse it, and an unidentified call must not be the owner's). */
  const identity = identityHeaders(user, { aud: 'artifacts' });
  if (Object.keys(identity).length === 0) {
    return false;
  }
  try {
    const response = await fetch(`${base.replace(/\/+$/, '')}/artifacts/${slug}/seen`, {
      method: 'POST',
      headers: { authorization: `Bearer ${key}`, ...identity },
      signal: AbortSignal.timeout(SEEN_TIMEOUT_MS),
    });
    if (!response.ok) {
      logger.warn(
        `[artifacts] the service answered ${response.status} to the seen mark of ${slug}`,
      );
    }
    return response.ok;
  } catch (error) {
    logger.warn(`[artifacts] could not mark ${slug} as seen: ${error.message}`);
    return false;
  }
}

/** The thumbnail's bytes (a PNG of at most 2 MB), or `null`, also when the artifact is not `user`'s. */
async function readThumb(slug, user) {
  const dir = await artifactDir(slug);
  if (dir == null || !(await canRead(slug, user))) {
    return null;
  }
  const opened = await openRegular(path.join(dir, 'thumb.png'), THUMB_MAX_BYTES);
  if (opened == null) {
    return null;
  }
  try {
    const buffer = await opened.handle.readFile();
    return buffer.length > PNG_MAGIC.length && buffer.subarray(0, 8).equals(PNG_MAGIC)
      ? buffer
      : null;
  } catch {
    return null;
  } finally {
    await opened.handle.close().catch(() => {});
  }
}

/** The ISO date a manifest's `expiresAt` names, null when it says never, else (no field) `createdMs` plus the deployment's retention. */
function expiryOf(stored, createdMs) {
  if (stored === null) {
    return null;
  }
  const ms = Date.parse(stored);
  return new Date(
    Number.isFinite(ms) ? ms : createdMs + retention().retentionDays * 86400000,
  ).toISOString();
}

/**
 * The open artifacts of `user`, newest first: `{ items: [{ slug, title, project, question, by, createdAt, expiresAt, seen, hasThumb }], count, retentionDays, noticeDays }`.
 * A directory that is not a slug (a publish in progress is staged under a dot name), a symlink, or one without a
 * usable manifest and an `index.html` is skipped, not an error; a missing root is an empty list.
 */
async function listArtifacts(user) {
  const root = artifactsRoot();
  if (root == null) {
    return { items: [], count: 0, ...retention() };
  }
  let names;
  try {
    names = await fs.promises.readdir(root);
  } catch {
    return { items: [], count: 0, ...retention() };
  }
  const teamsOf = teamsReader(user);
  const found = await Promise.all(
    names
      .filter((name) => SLUG.test(name))
      .map(async (slug) => {
        const manifest = await readManifest(slug, user, teamsOf);
        if (manifest == null) {
          return null;
        }
        const dir = await artifactDir(slug);
        const thumb =
          dir == null ? null : await openRegular(path.join(dir, 'thumb.png'), THUMB_MAX_BYTES);
        if (thumb != null) {
          await thumb.handle.close();
        }
        const { questions: _asked, share, publicToken: _secret, ...summary } = manifest;
        return {
          ...summary,
          ...(share == null
            ? {}
            : { shared: share.everyone || share.users.length > 0 || share.teams != null }),
          hasThumb: thumb != null,
        };
      }),
  );
  const items = found
    .filter((item) => item != null)
    .sort(
      (a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt) || a.slug.localeCompare(b.slug),
    )
    /* An artifact with a public link is never cut off: its owner has to find it to close it. */
    .filter((item, index) => index < MAX_ITEMS || (item.role === 'owner' && item.public));
  return { items, count: items.length, ...retention() };
}

/**
 * The key tickets are signed with: derived from the deployment's JWT secret under a label of its own, so a ticket
 * is never a valid token for anything else and nothing else's token is a ticket. `null` without a secret, and the
 * route then refuses to mint.
 */
function ticketKey() {
  const secret = process.env.JWT_SECRET;
  if (typeof secret !== 'string' || secret === '') {
    return null;
  }
  return crypto.createHmac('sha256', secret).update(TICKET_KEY_LABEL).digest();
}

const sign = (key, slug, expiresAt) =>
  crypto.createHmac('sha256', key).update(`${slug}.${expiresAt}`).digest('base64url');

/** A ticket for one artifact: `<slug>.<expiry in ms>.<signature>`, all URL-path safe. `null` without a key or for a bad slug. */
function mintTicket(slug, now = Date.now()) {
  const key = ticketKey();
  if (key == null || typeof slug !== 'string' || !SLUG.test(slug)) {
    return null;
  }
  const expiresAt = now + TICKET_TTL_MS;
  return { ticket: `${slug}.${expiresAt}.${sign(key, slug, expiresAt)}`, expiresAt };
}

/** The slug a ticket opens, or `null` for anything that is not an unexpired ticket this deployment signed. */
function verifyTicket(ticket, now = Date.now()) {
  const key = ticketKey();
  if (key == null || typeof ticket !== 'string' || ticket.length > 160) {
    return null;
  }
  const parts = ticket.split('.');
  if (parts.length !== 3) {
    return null;
  }
  const [slug, expiry, signature] = parts;
  if (!SLUG.test(slug) || !/^\d{10,16}$/.test(expiry) || Number(expiry) <= now) {
    return null;
  }
  const expected = Buffer.from(sign(key, slug, expiry));
  const given = Buffer.from(signature);
  return given.length === expected.length && crypto.timingSafeEqual(given, expected) ? slug : null;
}

/**
 * The path segments a request names inside an artifact, or `null` when any of it is not allowed: an empty list
 * means the artifact's `index.html`. No segment may be empty (a `//`), a dot name (`.`, `..`, `.git`), contain a
 * separator or a control character, or be long; the whole path is bounded.
 */
function cleanSegments(segments) {
  if (!Array.isArray(segments)) {
    return null;
  }
  const kept =
    segments.length > 0 && segments[segments.length - 1] === '' ? segments.slice(0, -1) : segments;
  if (kept.length > MAX_SEGMENTS || kept.join('/').length > MAX_PATH_CHARS) {
    return null;
  }
  for (const segment of kept) {
    if (
      typeof segment !== 'string' ||
      segment === '' ||
      segment.length > MAX_SEGMENT_CHARS ||
      segment.startsWith('.') ||
      // eslint-disable-next-line no-control-regex
      /[/\\\u0000-\u001f\u007f]/.test(segment)
    ) {
      return null;
    }
  }
  return kept.length === 0 ? ['index.html'] : kept;
}

/**
 * Whether the file the descriptor really is sits under `dir`. The `realpath` check above names a path; a directory
 * in the middle of it could be swapped for a symlink between that check and the open. What the kernel says the open
 * descriptor is (`/proc/self/fd/<n>`) cannot be raced. Where there is no `/proc` (not Linux) the earlier check
 * stands; any other failure refuses.
 */
async function descriptorStaysInside(handle, dir) {
  try {
    const actual = await fs.promises.readlink(`/proc/self/fd/${handle.fd}`);
    return actual.startsWith(`${dir}${path.sep}`);
  } catch (error) {
    return error.code === 'ENOENT' && !fs.existsSync('/proc/self/fd');
  }
}

/**
 * One file of an artifact, ready to stream: `{ handle, size, type }`, or `null` for anything that is not a regular
 * file strictly inside that artifact's real directory. The name is checked as segments first; the real path of what
 * it names (symlinks followed) must then still be under the artifact's real directory, and the file is opened
 * without following a final symlink and checked as a regular file from the descriptor it was opened as. The caller
 * closes `handle`.
 */
async function openArtifactFile(slug, segments) {
  const clean = cleanSegments(segments);
  const dir = await artifactDir(slug);
  if (clean == null || dir == null) {
    return null;
  }
  try {
    const real = await fs.promises.realpath(path.join(dir, ...clean));
    if (!real.startsWith(`${dir}${path.sep}`)) {
      return null;
    }
    const opened = await openRegular(real, FILE_MAX_BYTES);
    if (opened == null) {
      return null;
    }
    if (!(await descriptorStaysInside(opened.handle, dir))) {
      await opened.handle.close().catch(() => {});
      return null;
    }
    return {
      handle: opened.handle,
      size: opened.size,
      type: TYPES[path.extname(real).toLowerCase()] ?? 'application/octet-stream',
    };
  } catch {
    return null;
  }
}

module.exports = {
  SLUG,
  TICKET_TTL_MS,
  isArtifactsConfigured,
  listArtifacts,
  readManifest,
  readShare,
  readTitle,
  isPublicLink,
  readThumb,
  markSeen,
  mintTicket,
  verifyTicket,
  cleanSegments,
  openArtifactFile,
};
