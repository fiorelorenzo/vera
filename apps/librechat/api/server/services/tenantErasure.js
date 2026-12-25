/**
 * TENANT-ONLY. Never goes upstream: see docs/multi-user.md ("Erasing a person").
 *
 * Erasing a person is a job kept in the database, so it survives the restarts it causes and whatever fails on the way. In order: the
 * person is locked out (the steps of ending their access, `tenantEndAccess.js`); each host service is asked to erase its own, one at a
 * time, the Settings service last, with an identity only the head signs for this (`tenantIdentity.erasureHeaders`); once every service
 * has answered, the head erases its own (`tenantErasureHead.js`). Each store of `src/erasure/registry.mjs` ends `done`, `nothing` or
 * `kept`, or stays `failed` and is asked again, later and later, until it answers. A finished job no longer holds the person's id or
 * address: what is left of it is the record an administrator reads.
 *
 * Who answers for which store, and where, is `TENANT_ERASURE`, which the render writes from that registry.
 */
const { randomUUID } = require('node:crypto');
const mongoose = require('mongoose');
const { logger } = require('@librechat/data-schemas');
const { erasureHeaders, erasedIdOf } = require('./tenantIdentity');
const { tenantAccess } = require('./tenantAccess');

/** A store in one of these needs nothing more. */
const SETTLED = new Set(['done', 'nothing', 'kept']);
const ANSWERS = new Set(['done', 'nothing', 'failed', 'kept']);
const BACKOFF_MS = [30_000, 2 * 60_000, 10 * 60_000, 60 * 60_000];
const LEASE_MS = 2 * 60_000;
const SERVICE_TIMEOUT_MS = 10 * 60_000;
const TICK_MS = 30_000;

function erasureModel() {
  if (mongoose.models.TenantErasure) {
    return mongoose.models.TenantErasure;
  }
  const schema = new mongoose.Schema(
    {
      ref: { type: String, required: true, unique: true },
      /** The account and its address, until the job is done: then both are removed. */
      userId: { type: String },
      email: { type: String },
      opaque: { type: String, required: true },
      by: { type: String, enum: ['self', 'member'], required: true },
      requestedBy: { type: String },
      state: { type: String, enum: ['running', 'waiting', 'done'], default: 'running' },
      locked: { type: Boolean, default: false },
      stores: {
        type: [
          {
            _id: false,
            id: String,
            by: String,
            state: { type: String },
            count: Number,
            passedOn: Number,
            detail: String,
          },
        ],
        default: [],
      },
      attempts: { type: Number, default: 0 },
      nextAttemptAt: { type: Date },
      leaseUntil: { type: Date },
      createdAt: { type: Date, default: Date.now },
      finishedAt: { type: Date },
    },
    { minimize: false },
  );
  /** One job a person: asking twice is the same erasure. */
  schema.index(
    { userId: 1 },
    { unique: true, partialFilterExpression: { userId: { $type: 'string' } } },
  );
  return mongoose.model('TenantErasure', schema);
}

/** `TENANT_ERASURE`: `{ services: { <name>: url }, stores: { head: [ids], <name>: [ids] } }`, or null. */
function targetsFromEnv(env = process.env) {
  try {
    const value = JSON.parse(env.TENANT_ERASURE ?? '');
    return value?.services && value?.stores?.head ? value : null;
  } catch {
    return null;
  }
}

/** What an administrator, and the person asking, may read of a job: nothing that names who was erased. */
const viewOf = (job) => ({
  ref: job.ref,
  person: job.opaque,
  by: job.by,
  state: job.state,
  startedAt: job.createdAt,
  ...(job.finishedAt ? { finishedAt: job.finishedAt } : {}),
  ...(job.state === 'waiting' && job.nextAttemptAt ? { nextAttemptAt: job.nextAttemptAt } : {}),
  stores: job.stores.map(({ id, state, count, passedOn, detail }) => ({
    id,
    state,
    ...(count ? { count } : {}),
    ...(passedOn ? { passedOn } : {}),
    ...(detail ? { detail } : {}),
  })),
});

/** A retry that finds nothing left keeps what the run before it erased. */
function answered(store, answer) {
  const count = (store.count ?? 0) + (answer.count ?? 0);
  const passedOn = (store.passedOn ?? 0) + (answer.passedOn ?? 0);
  const settledBefore = store.state === 'done' && answer.state === 'nothing';
  store.state = settledBefore ? 'done' : answer.state;
  store.count = count || undefined;
  store.passedOn = passedOn || undefined;
  store.detail = typeof answer.detail === 'string' ? answer.detail.slice(0, 200) : undefined;
}

const fail = (stores, detail) => {
  for (const store of stores) {
    if (!SETTLED.has(store.state)) {
      store.state = 'failed';
      store.detail = String(detail).slice(0, 200);
    }
  }
};

/**
 * @param {{
 *   Jobs?: import('mongoose').Model<any>,
 *   targets: () => ({ services: Record<string, string>, stores: Record<string, string[]> } | null),
 *   lockOut: (job: { userId: string, email: string, requestedBy?: string }) => Promise<void>,
 *   eraseHead: (person: { userId: string, email: string, opaque: string }) => Promise<Record<string, object>>,
 *   fetchFn?: typeof fetch, sign?: typeof erasureHeaders, opaqueOf?: (userId: string) => string | null,
 *   now?: () => number,
 * }} deps
 */
function createErasures(deps) {
  const Jobs = deps.Jobs ?? erasureModel();
  const fetchFn = deps.fetchFn ?? ((url, init) => fetch(url, init));
  const sign = deps.sign ?? erasureHeaders;
  const opaqueOf = deps.opaqueOf ?? erasedIdOf;
  const now = deps.now ?? Date.now;

  /**
   * The job that erases this account: the one already there, or a new one. Whether it may be asked is the caller's to decide.
   * @returns {Promise<{ ok: true, ref: string } | { ok: false, status: number, code: string }>}
   */
  async function request({ userId, email, by, requestedBy }) {
    const targets = deps.targets();
    const opaque = opaqueOf(userId);
    if (!targets || !opaque) {
      return { ok: false, status: 503, code: 'not_configured' };
    }
    await Jobs.init();
    const there = await Jobs.findOne({ userId }, 'ref').lean();
    if (there) {
      return { ok: true, ref: there.ref };
    }
    const ref = randomUUID();
    try {
      await Jobs.create({
        ref,
        userId,
        email: email.trim().toLowerCase(),
        opaque,
        by,
        ...(by === 'member' ? { requestedBy } : {}),
        stores: Object.entries(targets.stores).flatMap(([name, ids]) =>
          ids.map((id) => ({ id, by: name, state: 'pending' })),
        ),
        nextAttemptAt: new Date(now()),
        createdAt: new Date(now()),
      });
    } catch (error) {
      if (error?.code !== 11000) {
        throw error;
      }
      const other = await Jobs.findOne({ userId }, 'ref').lean();
      return { ok: true, ref: other.ref };
    }
    return { ok: true, ref };
  }

  async function ask(url, job) {
    const headers = sign({ userId: job.userId, email: job.email });
    if (!headers) {
      throw new Error('the erasure identity cannot be signed');
    }
    const response = await fetchFn(url, {
      method: 'POST',
      headers,
      signal: AbortSignal.timeout(SERVICE_TIMEOUT_MS),
    });
    if (!response.ok) {
      throw new Error(`answered ${response.status}`);
    }
    const body = await response.json();
    if (!body?.results || typeof body.results !== 'object') {
      throw new Error('answered nothing');
    }
    return body.results;
  }

  function apply(stores, results) {
    for (const [id, answer] of Object.entries(results)) {
      const store = stores.find((each) => each.id === id);
      if (store && ANSWERS.has(answer?.state)) {
        answered(store, answer);
      }
    }
  }

  async function advance(job, save) {
    const targets = deps.targets();
    if (!targets) {
      return fail(job.stores, 'not_configured');
    }
    if (!job.locked) {
      try {
        await deps.lockOut(job);
      } catch (error) {
        logger.error(`[tenant/erasure] ${job.ref}: not locked out: ${error.message}`);
        return fail(job.stores, 'lockout');
      }
      job.locked = true;
      await save();
    }
    const owned = (name) => job.stores.filter((store) => store.by === name);
    const off = (name) => name !== 'head' && !targets.services[name];
    /** The Settings service also says whether a switched-off part still holds something, so it is asked again while one is failed. */
    const offFailed = job.stores.some((store) => off(store.by) && store.state === 'failed');
    for (const name of Object.keys(targets.stores)) {
      if (name === 'head') {
        continue;
      }
      const mine = owned(name);
      const url = targets.services[name];
      if (!url) {
        for (const store of mine) {
          if (!SETTLED.has(store.state)) {
            store.state = name === 'settings' ? 'failed' : 'nothing';
            store.detail = name === 'settings' ? 'off' : undefined;
          }
        }
        continue;
      }
      const wanted = mine.some((store) => !SETTLED.has(store.state));
      if (!wanted && !(name === 'settings' && offFailed)) {
        continue;
      }
      try {
        const results = await ask(url, job);
        apply(job.stores, results);
        fail(
          mine.filter((store) => !(store.id in results)),
          'no answer',
        );
      } catch (error) {
        logger.warn(`[tenant/erasure] ${job.ref}: ${name}: ${error.message}`);
        fail(mine, `unreachable: ${error.message}`);
        if (name === 'settings' && offFailed) {
          fail(
            job.stores.filter((store) => off(store.by)),
            'off',
          );
        }
      }
      await save();
    }
    /** The head last: its records say what is the person's, and the services read them. */
    if (job.stores.some((store) => store.by !== 'head' && !SETTLED.has(store.state))) {
      return undefined;
    }
    const head = owned('head');
    if (head.every((store) => SETTLED.has(store.state))) {
      return undefined;
    }
    try {
      const results = await deps.eraseHead({
        userId: job.userId,
        email: job.email,
        opaque: job.opaque,
      });
      apply(job.stores, results);
      fail(
        head.filter((store) => !(store.id in results)),
        'no answer',
      );
    } catch (error) {
      logger.error(`[tenant/erasure] ${job.ref}: head: ${error.message}`);
      fail(head, error.message);
    }
    return undefined;
  }

  /** Runs the job `ref` as far as it goes now, if nothing else is running it: a head beside this one, or an earlier call. */
  async function run(ref) {
    const claimed = await Jobs.findOneAndUpdate(
      {
        ref,
        state: { $ne: 'done' },
        $or: [{ leaseUntil: null }, { leaseUntil: { $lt: new Date(now()) } }],
      },
      { $set: { leaseUntil: new Date(now() + LEASE_MS), state: 'running' } },
      { new: true },
    ).lean();
    if (!claimed) {
      return get(ref);
    }
    const job = claimed;
    const save = () =>
      Jobs.updateOne({ ref }, { $set: { stores: job.stores, locked: job.locked } });
    const beat = setInterval(
      () => {
        Jobs.updateOne({ ref }, { $set: { leaseUntil: new Date(now() + LEASE_MS) } }).catch(
          () => undefined,
        );
      },
      Math.floor(LEASE_MS / 4),
    );
    beat.unref?.();
    try {
      await advance(job, save);
    } finally {
      clearInterval(beat);
      const finished = job.stores.every((store) => SETTLED.has(store.state));
      const attempts = (job.attempts ?? 0) + 1;
      await Jobs.updateOne(
        { ref },
        finished
          ? {
              $set: {
                stores: job.stores,
                state: 'done',
                finishedAt: new Date(now()),
                attempts,
              },
              $unset: { userId: '', email: '', leaseUntil: '', nextAttemptAt: '' },
            }
          : {
              $set: {
                stores: job.stores,
                state: 'waiting',
                attempts,
                nextAttemptAt: new Date(
                  now() + BACKOFF_MS[Math.min(attempts, BACKOFF_MS.length) - 1],
                ),
              },
              $unset: { leaseUntil: '' },
            },
      );
    }
    return get(ref);
  }

  async function get(ref) {
    const job = await Jobs.findOne({ ref }).lean();
    return job ? viewOf(job) : null;
  }

  /** Every job, the newest first. */
  async function list() {
    return (await Jobs.find({}).sort({ createdAt: -1 }).limit(200).lean()).map(viewOf);
  }

  /** An administrator asks again now, without waiting for the next turn. */
  async function retry(ref) {
    const job = await Jobs.findOne({ ref, state: { $ne: 'done' } }, 'ref').lean();
    return job ? run(ref) : get(ref);
  }

  /** The jobs whose turn has come, one after the other. */
  async function tick() {
    const due = await Jobs.find(
      {
        state: { $ne: 'done' },
        nextAttemptAt: { $lte: new Date(now()) },
        $or: [{ leaseUntil: null }, { leaseUntil: { $lt: new Date(now()) } }],
      },
      'ref',
    ).lean();
    for (const { ref } of due) {
      await run(ref).catch((error) =>
        logger.error(`[tenant/erasure] ${ref}: ${error?.message ?? error}`),
      );
    }
  }

  return { request, run, get, list, retry, tick };
}

/** The id of the account the installation's owner signs in with, which shared records pass to. */
async function ownerAccountId() {
  const access = tenantAccess();
  if (access?.ownerUserId) {
    return String(access.ownerUserId);
  }
  const email = String(access?.owner ?? '')
    .trim()
    .toLowerCase();
  if (!email) {
    return null;
  }
  const owner = await mongoose.models.User.findOne({ email }, '_id').lean();
  return owner ? String(owner._id) : null;
}

/** Revokes, at each provider that offers it, the tokens of the connectors the person signed in to: how many did not take it. */
async function revokeConnectorTokens(userId) {
  const tokens = await mongoose.models.Token.find(
    { userId, type: 'mcp_oauth' },
    'identifier',
  ).lean();
  if (tokens.length === 0) {
    return 0;
  }
  const { maybeUninstallOAuthMCP } = require('./MCP/oauthCleanup');
  const { getAppConfig } = require('./Config');
  const appConfig = await getAppConfig({ userId });
  let failed = 0;
  for (const { identifier } of tokens) {
    const server = /^mcp:(.+)$/.exec(identifier ?? '')?.[1];
    if (!server) {
      continue;
    }
    try {
      await maybeUninstallOAuthMCP(userId, `mcp_${server}`, appConfig);
    } catch (error) {
      failed += 1;
      logger.warn(`[tenant/erasure] ${server} would not revoke a token: ${error.message}`);
    }
  }
  return failed;
}

/** The upstream cascade, for an account no request of its own asks to delete. Answers false when there is none. */
async function eraseAccountOf(userId) {
  const user = await mongoose.models.User.findById(userId).lean();
  if (!user) {
    return false;
  }
  const { eraseAccount } = require('~/server/controllers/UserController');
  const { getAppConfig } = require('./Config');
  const person = { ...user, id: userId };
  const config = await getAppConfig({ role: user.role, userId, tenantId: user.tenantId });
  await eraseAccount({ user: person, config, body: {}, headers: {} });
  return true;
}

/** Locks the person out for good: ending their access, and that of the guests they invited. */
async function lockOutPerson(job) {
  const { User } = require('~/db/models');
  const account = await User.findOne({ _id: job.userId }, '_id accessEndedAt tenantId').lean();
  if (!account) {
    return;
  }
  const { defaultEndAccess } = require('./tenantEndAccess');
  const done = await defaultEndAccess().lockOut({
    account,
    email: job.email,
    by: job.requestedBy ?? job.userId,
    /** The grants on their shared projects say which pass to the owner: the head's erasure reads them. */
    keep: ['projects'],
  });
  if (!done.ok || done.failures.length > 0) {
    throw new Error(done.ok ? `steps failed: ${done.failures.join(', ')}` : done.code);
  }
  const { defaultGuests } = require('./tenantGuests');
  const { failed } = await defaultGuests().endAllBy({
    inviterId: job.userId,
    by: job.requestedBy ?? job.userId,
  });
  if (failed.length > 0) {
    throw new Error(`${failed.length} guest(s) of theirs were not ended`);
  }
}

let shared;
/** The head's own instance, built on first use so requiring this file touches no database. */
function defaultErasures() {
  if (!shared) {
    const { createHeadEraser } = require('./tenantErasureHead');
    const paths = require('~/config/paths');
    shared = createErasures({
      targets: targetsFromEnv,
      lockOut: lockOutPerson,
      eraseHead: createHeadEraser({
        mongoose,
        ownerAccountId,
        eraseAccount: eraseAccountOf,
        revokeConnectorTokens,
        forgetPushState: (userId) => require('../routes/tenant').forgetUserPushState(userId),
        redactAudit: (person) => require('~/models').redactAuditPerson(person),
        folders: { images: paths.imageOutput, uploads: paths.uploads },
      }),
    });
  }
  return shared;
}

/** Takes up what was left unfinished, at start and every half minute. */
function startErasureRunner() {
  if (!targetsFromEnv()) {
    return null;
  }
  const tick = () =>
    defaultErasures()
      .tick()
      .catch((error) => logger.error(`[tenant/erasure] ${error?.message ?? error}`));
  tick();
  const timer = setInterval(tick, TICK_MS);
  timer.unref?.();
  return timer;
}

module.exports = { createErasures, defaultErasures, startErasureRunner, targetsFromEnv, viewOf };
