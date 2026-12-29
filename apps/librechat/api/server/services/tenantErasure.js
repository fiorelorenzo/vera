/**
 * TENANT-ONLY. Never goes upstream: see docs/administer/multi-user.md ("Erasing a person").
 *
 * Erasing a person is a job kept in the database, so it survives the restarts it causes and whatever fails on the way. In order: the
 * person is locked out (the steps of ending their access, `tenantEndAccess.js`); each host service is asked to erase its own, one at a
 * time, the Settings service last, with an identity only the head signs for this (`tenantIdentity.erasureHeaders`); once every service
 * has answered, the head erases its own (`tenantErasureHead.js`). Each store of `src/erasure/registry.mjs` ends `done`, `nothing` or
 * `kept`, or stays `failed` and is asked again, later and later, until it answers. A finished job no longer holds the person's id or
 * address: what is left of it is the record an administrator reads.
 *
 * One erasure runs at a time in the whole installation, held by a lease in the database, so two heads or two requests never work on
 * the same files. While a job is unfinished its address cannot be invited or added again, and it may be cancelled until something was
 * erased.
 *
 * Who answers for which store, and where, is `TENANT_ERASURE`, which the render writes from that registry.
 */
const http = require('node:http');
const https = require('node:https');
const { randomUUID } = require('node:crypto');
const mongoose = require('mongoose');
const { logger, runAsSystem, installationWork } = require('@librechat/data-schemas');
const { erasureHeaders, erasedIdOf } = require('./tenantIdentity');
const { tenantSchema, stampInstallationRecords } = require('./tenantScope');
const { tenantAccess } = require('./tenantAccess');

/** A store in one of these needs nothing more. */
const SETTLED = new Set(['done', 'nothing', 'kept']);
const ANSWERS = new Set(['done', 'nothing', 'failed', 'kept']);
/** A job in one of these is not over. */
const OPEN = ['running', 'waiting'];
const BACKOFF_MS = [30_000, 2 * 60_000, 10 * 60_000, 60 * 60_000];
const LEASE_MS = 2 * 60_000;
const SERVICE_TIMEOUT_MS = 10 * 60_000;
const TICK_MS = 30_000;
const LOCK = 'erasure';
/** The services that refuse the address of a person being erased until told it is over. */
const HOLDERS = ['settings', 'code'];
/** A call that failed this way never reached the service, so it erased nothing. */
const NEVER_SENT = new Set(['ECONNREFUSED', 'ENOTFOUND', 'EHOSTUNREACH', 'EAI_AGAIN']);

function erasureModel() {
  if (mongoose.models.TenantErasure) {
    return mongoose.models.TenantErasure;
  }
  const schema = tenantSchema(
    {
      ref: { type: String, required: true, unique: true },
      /** The account and its address, until the job is done or cancelled: then both are removed. */
      userId: { type: String },
      email: { type: String },
      /** A person account: the services are asked about somebody outside the installation. */
      outside: { type: Boolean },
      /** The language of the mail that says it is over, kept while the address is. */
      language: { type: String },
      opaque: { type: String, required: true },
      by: { type: String, enum: ['self', 'member'], required: true },
      requestedBy: { type: String },
      cancelledBy: { type: String },
      state: {
        type: String,
        enum: ['running', 'waiting', 'done', 'cancelled'],
        default: 'running',
      },
      locked: { type: Boolean, default: false },
      /** Whether anything was erased, or may have been: from then on the job cannot be cancelled. */
      touched: { type: Boolean, default: false },
      /** The services that were asked, which are told when it is over. */
      asked: { type: [String], default: [] },
      /** Connectors whose provider has not confirmed it revoked their access: written down before the local token goes. */
      unrevoked: { type: [String], default: undefined },
      /** An administrator gave the address back while the rest is still being erased: nothing is matched by it from then on. */
      released: { type: Boolean },
      /** The services still keeping the given-back address refused, until one hears it is over. */
      holds: { type: [String], default: undefined },
      /** Push subscriptions the lockout removed. */
      devices: { type: Number },
      /** What the head's part found and removed, until its results are written in `stores` (`tenantErasureHead.js`). */
      tally: { type: Object },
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

/** `TENANT_ERASURE`: `{ services: { <name>: url }, stores: { head: [ids], <name>: [ids] }, byAddress: [ids] }`, or null. */
function targetsFromEnv(env = process.env) {
  try {
    const value = JSON.parse(env.TENANT_ERASURE ?? '');
    return value?.services && value?.stores?.head ? value : null;
  } catch {
    return null;
  }
}

const cancellable = (job) =>
  OPEN.includes(job.state) &&
  !job.touched &&
  !job.stores.some((store) => store.state === 'done' || store.count > 0 || store.passedOn > 0);

/**
 * Whether the address can be given again before the job is over: the account and everything found by its address are gone (`byAddress`,
 * the registry's), and only the rest is waited for. Never sooner: who was given the address next would inherit what still names it.
 */
const releasable = (job, byAddress) =>
  OPEN.includes(job.state) &&
  !job.released &&
  job.stores.some((store) => store.id === 'account' && SETTLED.has(store.state)) &&
  job.stores.every((store) => !byAddress.includes(store.id) || SETTLED.has(store.state));

/** What an administrator, and the person asking, may read of a job: nothing that names who was erased. */
const viewOf = (job, byAddress = []) => ({
  ref: job.ref,
  person: job.opaque,
  by: job.by,
  state: job.state,
  startedAt: job.createdAt,
  ...(job.finishedAt ? { finishedAt: job.finishedAt } : {}),
  ...(job.state === 'waiting' && job.nextAttemptAt ? { nextAttemptAt: job.nextAttemptAt } : {}),
  ...(cancellable(job) ? { cancellable: true } : {}),
  ...(releasable(job, byAddress) ? { releasable: true } : {}),
  ...(job.released ? { released: true } : {}),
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
  /** What a part said it keeps stays said, though a later run of it, which no longer finds that, erases something else. */
  const settledBefore =
    (store.state === 'done' && answer.state === 'nothing') ||
    (store.state === 'kept' && (answer.state === 'done' || answer.state === 'nothing'));
  const detail = typeof answer.detail === 'string' ? answer.detail.slice(0, 200) : undefined;
  store.state = settledBefore ? store.state : answer.state;
  store.count = count || undefined;
  store.passedOn = passedOn || undefined;
  store.detail = settledBefore ? (detail ?? store.detail) : detail;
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
 * One request with no body and no five-minute limit on the answer's headers (Node's `fetch` has one, and a service may work longer
 * on a large history).
 */
function send(url, { method, headers }) {
  return new Promise((resolve, reject) => {
    const target = new URL(url);
    const transport = target.protocol === 'https:' ? https : http;
    const request = transport.request(
      target,
      { method, headers: { ...headers, 'content-length': '0' } },
      (response) => {
        const chunks = [];
        response.on('data', (chunk) => chunks.push(chunk));
        response.on('error', reject);
        response.on('end', () =>
          resolve({
            ok: response.statusCode >= 200 && response.statusCode < 300,
            status: response.statusCode,
            json: async () => JSON.parse(Buffer.concat(chunks).toString('utf8')),
          }),
        );
      },
    );
    request.setTimeout(SERVICE_TIMEOUT_MS, () => request.destroy(new Error('no answer in time')));
    request.on('error', reject);
    request.end();
  });
}

/**
 * @param {{
 *   Jobs?: import('mongoose').Model<any>,
 *   targets: () => ({ services: Record<string, string>, stores: Record<string, string[]> } | null),
 *   lockOut: (job: { userId: string, email: string, requestedBy?: string }) => Promise<{ devices?: number } | void>,
 *   revoke?: (userId: string, before: { unrevoked: string[], keep: (servers: string[]) => Promise<void> }) => Promise<unknown>,
 *   eraseHead: (person: { userId: string, email: string, addresses: string[], opaque: string, devices: number }) => Promise<Record<string, object>>,
 *   records: typeof import('./tenantErasureRecords'),
 *   holdAddress: (email: string, by: string) => Promise<void>,
 *   releaseAddress: (email: string) => Promise<void>,
 *   fetchFn?: typeof send, sign?: typeof erasureHeaders, opaqueOf?: (userId: string) => string | null,
 *   now?: () => number,
 * }} deps
 */
function createErasures(deps) {
  const Jobs = deps.Jobs ?? erasureModel();
  const { records } = deps;
  const fetchFn = deps.fetchFn ?? send;
  const sign = deps.sign ?? erasureHeaders;
  const opaqueOf = deps.opaqueOf ?? erasedIdOf;
  const now = deps.now ?? Date.now;
  const locks = () => mongoose.connection.collection('tenanterasurelocks');
  const until = () => new Date(now() + LEASE_MS);

  /** Takes the installation's one erasure lease, or answers false while another run holds it. */
  async function acquire(holder) {
    try {
      await locks().updateOne(
        { _id: LOCK, until: { $lt: new Date(now()) } },
        { $set: { holder, until: until() } },
        { upsert: true },
      );
      return true;
    } catch (error) {
      if (error?.code === 11000) {
        return false;
      }
      throw error;
    }
  }
  const renew = async (holder) =>
    (await locks().updateOne({ _id: LOCK, holder }, { $set: { until: until() } })).matchedCount ===
    1;
  const release = (holder) => locks().deleteOne({ _id: LOCK, holder });

  /** Runs `fn` holding the lease, renewed while it works; `busy` when another run holds it. */
  async function alone(fn, busy) {
    const holder = randomUUID();
    if (!(await acquire(holder))) {
      return busy();
    }
    const beat = setInterval(() => renew(holder).catch(() => undefined), Math.floor(LEASE_MS / 4));
    beat.unref?.();
    /** Before each step: a run that lost the lease to another stops where it is. */
    const fence = async () => {
      if (!(await renew(holder))) {
        throw Object.assign(new Error('another run holds the erasure lease'), { lost: true });
      }
    };
    try {
      return await fn(fence);
    } finally {
      clearInterval(beat);
      await release(holder).catch(() => undefined);
    }
  }

  /**
   * The job that erases this account: the one already there, or a new one. Whether it may be asked is the caller's to decide. Refused
   * before anything is locked where it could not finish: without a Settings service nothing removes what it manages.
   * @returns {Promise<{ ok: true, ref: string } | { ok: false, status: number, code: string }>}
   */
  async function request({ userId, email, by, requestedBy, outside }) {
    const targets = deps.targets();
    const opaque = opaqueOf(userId);
    if (!targets || !opaque) {
      return { ok: false, status: 503, code: 'not_configured' };
    }
    if (!targets.services.settings) {
      return { ok: false, status: 409, code: 'needs_settings' };
    }
    await Jobs.init();
    const there = await Jobs.findOne({ userId }, 'ref').lean();
    if (there) {
      return { ok: true, ref: there.ref };
    }
    /** What is shared and who had which address, while the grants and accounts that say so are all here. */
    await records.rememberAllShared();
    await records.rememberAllAddresses();
    const ref = randomUUID();
    const language = await deps.languageOf?.(email.trim().toLowerCase());
    try {
      await Jobs.create({
        ref,
        userId,
        email: email.trim().toLowerCase(),
        ...(language ? { language } : {}),
        opaque,
        by,
        ...(outside ? { outside } : {}),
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

  async function call(url, method, person) {
    const headers = sign(person);
    if (!headers) {
      throw new Error('the erasure identity cannot be signed');
    }
    const response = await fetchFn(url, { method, headers });
    if (!response.ok) {
      throw Object.assign(new Error(`answered ${response.status}`), { status: response.status });
    }
    return response.json();
  }

  function apply(job, results) {
    for (const [id, answer] of Object.entries(results)) {
      const store = job.stores.find((each) => each.id === id);
      if (!store || !ANSWERS.has(answer?.state)) {
        continue;
      }
      if (answer.state === 'done' || answer.count > 0 || answer.passedOn > 0) {
        job.touched = true;
      }
      answered(store, answer);
    }
  }

  /** Tells the services still holding a given-back address that it is free; those that do not answer are told on a later run. */
  async function dropHolds(job) {
    const targets = deps.targets();
    const person = await personOf(job);
    const left = [];
    for (const name of job.holds) {
      const url = targets?.services[name];
      try {
        if (!url) {
          throw new Error('switched off');
        }
        await call(`${url}/done`, 'POST', person);
      } catch (error) {
        logger.warn(
          `[tenant/erasure] ${job.ref}: ${name} still holds the address: ${error.message}`,
        );
        left.push(name);
      }
    }
    job.holds = left;
  }

  async function advance(job, save, fence) {
    const targets = deps.targets();
    if (!targets) {
      return fail(job.stores, 'not_configured');
    }
    if (!job.locked) {
      try {
        /** First, so nothing writes them back from here on, and nobody else is given their address meanwhile. */
        await records.markErased(job.userId);
        await deps.holdAddress(job.email, job.requestedBy ?? job.userId);
        job.devices = (await deps.lockOut(job))?.devices ?? 0;
      } catch (error) {
        logger.error(`[tenant/erasure] ${job.ref}: not locked out: ${error.message}`);
        return fail(job.stores, 'lockout');
      }
      job.locked = true;
      await save();
    }
    /**
     * Connector sign-ins are revoked here, before any service: the Settings service removes the person's own connectors from the configuration,
     * and a connector that is no longer configured cannot be asked to take its token back.
     */
    await fence();
    await deps.revoke?.(job.userId, {
      unrevoked: job.unrevoked ?? [],
      keep: async (servers) => {
        job.unrevoked = servers;
        job.touched = true;
        await save();
      },
    });
    if (job.holds?.length) {
      await fence();
      await dropHolds(job);
    }
    const person = await personOf(job);
    const owned = (name) => job.stores.filter((store) => store.by === name);
    const off = (name) => name !== 'head' && !targets.services[name];
    /**
     * The stores of a switched-off part. Only the Settings service can say whether it left something behind, so until it has looked they
     * wait, and it is asked while one does.
     */
    const unchecked = job.stores.filter((store) => off(store.by) && !SETTLED.has(store.state));
    for (const name of Object.keys(targets.stores)) {
      if (name === 'head') {
        continue;
      }
      const mine = owned(name);
      const url = targets.services[name];
      if (!url) {
        for (const store of mine) {
          if (!SETTLED.has(store.state)) {
            store.state = name === 'settings' ? 'failed' : 'pending';
            store.detail = name === 'settings' ? 'off' : undefined;
          }
        }
        continue;
      }
      const wanted = mine.some((store) => !SETTLED.has(store.state));
      if (!wanted && !(name === 'settings' && unchecked.length > 0)) {
        continue;
      }
      await fence();
      if (!job.asked.includes(name)) {
        job.asked.push(name);
      }
      /** From the moment it is sent the service may be erasing, whether or not its answer ever comes: kept before it goes. */
      const touched = job.touched;
      job.touched = true;
      await save();
      try {
        const body = await call(url, 'POST', person);
        if (!body?.results || typeof body.results !== 'object') {
          throw new Error('answered nothing');
        }
        apply(job, body.results);
        /**
         * It looked at every switched-off part, and says those that hold something. Not where its configuration does not load: then it
         * looked at none.
         */
        const looked =
          name === 'settings' &&
          !Object.values(body.results).some((answer) => answer?.detail === 'no_config');
        for (const store of looked ? unchecked : []) {
          if (!(store.id in body.results) && !SETTLED.has(store.state)) {
            store.state = 'nothing';
          }
        }
        fail(
          mine.filter((store) => !(store.id in body.results)),
          'no_answer',
        );
      } catch (error) {
        logger.warn(`[tenant/erasure] ${job.ref}: ${name}: ${error.message}`);
        if (NEVER_SENT.has(error.code ?? error.cause?.code) || error.status === 404) {
          job.touched = touched;
        }
        /** A service of an older release has no such route. */
        fail(mine, error.status === 404 ? 'unsupported' : 'unreachable');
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
    await fence();
    job.touched = true;
    await save();
    try {
      const results = await deps.eraseHead({
        ...person,
        opaque: job.opaque,
        devices: job.devices ?? 0,
        unrevoked: job.unrevoked ?? [],
        keepUnrevoked: async (servers) => {
          job.unrevoked = servers;
          await save();
        },
        tally: (job.tally ??= {}),
        keepTally: save,
      });
      apply(job, results);
      /** Written with the stores that now hold these counts, so a later run does not add them again. */
      job.tally = {};
      /** Counted now: a later run of the head's part adds only what it finds itself. */
      if (results.devices) {
        job.devices = 0;
      }
      fail(
        head.filter((store) => !(store.id in results)),
        'no_answer',
      );
    } catch (error) {
      logger.error(`[tenant/erasure] ${job.ref}: head: ${error.message}`);
      fail(head, error.message);
    }
    return undefined;
  }

  /**
   * Who the services are asked about. Once the address is given back it may be somebody else's: they are then named by their account id alone, and
   * the address is one nobody has.
   */
  async function personOf(job) {
    const known = {
      userId: job.userId,
      ...(job.tenantId ? { tenantId: job.tenantId } : {}),
      ...(job.outside ? { outside: true } : {}),
    };
    return job.released
      ? { ...known, email: `${job.opaque}@erased.invalid`, addresses: [] }
      : {
          ...known,
          email: job.email,
          addresses: await records.exclusiveAddresses(job.userId, job.email),
        };
  }

  /** Tells the services that were asked that the erasure is over (`POST /erase/done`); false when one did not hear it. */
  async function finish(job) {
    const targets = deps.targets();
    const person = await personOf(job);
    for (const name of job.asked) {
      const url = targets?.services[name];
      if (!url) {
        continue;
      }
      try {
        await call(`${url}/done`, 'POST', person);
      } catch (error) {
        logger.warn(`[tenant/erasure] ${job.ref}: ${name} not told it is over: ${error.message}`);
        return false;
      }
    }
    /* An address already given back may be somebody else's: nothing is sent to it. */
    if (!job.released) {
      await deps.releaseAddress(job.email);
      await deps.tellErased?.({ email: job.email, language: job.language });
    }
    return true;
  }

  /** Runs the job `ref` as far as it goes now, unless another erasure is running: then the runner takes it up later. */
  const run = (ref) => installationWork('erasure', () => perform(ref));

  async function perform(ref) {
    await alone(
      async (fence) => {
        const job = await Jobs.findOneAndUpdate(
          { ref, state: { $in: OPEN } },
          { $set: { state: 'running' } },
          { new: true },
        ).lean();
        if (!job) {
          return;
        }
        job.asked ??= [];
        const save = () =>
          Jobs.updateOne(
            { ref },
            {
              $set: {
                stores: job.stores,
                locked: job.locked,
                touched: job.touched,
                asked: job.asked,
                ...(job.unrevoked === undefined ? {} : { unrevoked: job.unrevoked }),
                ...(job.holds === undefined ? {} : { holds: job.holds }),
                ...(job.devices === undefined ? {} : { devices: job.devices }),
                ...(job.tally === undefined ? {} : { tally: job.tally }),
              },
            },
          );
        try {
          /** What an older head wrote since the last start has no tenant yet, and every store is asked in its tenant. */
          await stampInstallationRecords();
          await advance(job, save, fence);
        } catch (error) {
          if (error.lost) {
            return;
          }
          logger.error(`[tenant/erasure] ${ref}: ${error?.message ?? error}`);
        }
        await save();
        const settled = job.stores.every((store) => SETTLED.has(store.state));
        const finished = settled && (await finish(job));
        const attempts = (job.attempts ?? 0) + 1;
        await Jobs.updateOne(
          { ref },
          finished
            ? {
                $set: { state: 'done', finishedAt: new Date(now()), attempts },
                $unset: { userId: '', email: '', language: '', nextAttemptAt: '' },
              }
            : {
                $set: {
                  state: 'waiting',
                  attempts,
                  nextAttemptAt: new Date(
                    now() + BACKOFF_MS[Math.min(attempts, BACKOFF_MS.length) - 1],
                  ),
                },
              },
        );
      },
      () => undefined,
    );
    return get(ref);
  }

  /**
   * Takes an erasure back while nothing was erased: the services that were asked and the head stop keeping the person out of their
   * passes. Their access stays ended. `may(job)` says whether the one asking may take this one back.
   * @returns {Promise<{ ok: true, erasure: object } | { ok: false, status: number, code: string }>}
   */
  async function cancel(ref, by, may = () => true) {
    return alone(
      async (fence) => {
        const job = await Jobs.findOne({ ref }).lean();
        if (!job) {
          return { ok: false, status: 404, code: 'not_found' };
        }
        if (!cancellable(job)) {
          return { ok: false, status: 409, code: 'too_late' };
        }
        if (!may(job)) {
          return { ok: false, status: 403, code: 'forbidden' };
        }
        const targets = deps.targets();
        const person = await personOf(job);
        for (const name of job.asked ?? []) {
          const url = targets?.services[name];
          if (!url) {
            continue;
          }
          await fence();
          try {
            await call(url, 'DELETE', person);
          } catch (error) {
            logger.warn(`[tenant/erasure] ${ref}: ${name} did not take it back: ${error.message}`);
            return { ok: false, status: 502, code: 'unreachable' };
          }
        }
        await records.unmarkErased(job.userId);
        await deps.releaseAddress(job.email);
        await Jobs.updateOne(
          { ref },
          {
            $set: { state: 'cancelled', cancelledBy: by, finishedAt: new Date(now()) },
            $unset: { userId: '', email: '', language: '', nextAttemptAt: '' },
          },
        );
        return { ok: true, erasure: await get(ref) };
      },
      () => ({ ok: false, status: 409, code: 'busy' }),
    );
  }

  /**
   * Gives the address of an erasure that cannot finish back, once the account and everything found by its address are gone (`releasable`):
   * the job stays open for the rest, which from then on is looked for by the account id alone.
   * @returns {Promise<{ ok: true, erasure: object } | { ok: false, status: number, code: string }>}
   */
  async function releaseHeldAddress(ref) {
    return alone(
      async (fence) => {
        const job = await Jobs.findOne({ ref }).lean();
        if (!job) {
          return { ok: false, status: 404, code: 'not_found' };
        }
        if (!releasable(job, deps.targets()?.byAddress ?? [])) {
          return { ok: false, status: 409, code: 'too_early' };
        }
        job.released = true;
        /** Each keeps the address refused (the Settings service in a tenant file, the code service on a card) until told. */
        job.holds = HOLDERS.filter((name) => job.asked?.includes(name));
        await fence();
        await deps.releaseAddress(job.email);
        await Jobs.updateOne(
          { ref },
          {
            $set: {
              released: true,
              holds: job.holds,
              nextAttemptAt: new Date(now()),
            },
          },
        );
        await dropHolds(job);
        await Jobs.updateOne({ ref }, { $set: { holds: job.holds } });
        return { ok: true, erasure: await get(ref) };
      },
      () => ({ ok: false, status: 409, code: 'busy' }),
    );
  }

  async function get(ref) {
    const job = await Jobs.findOne({ ref }).lean();
    return job ? viewOf(job, deps.targets()?.byAddress) : null;
  }

  /** Every job, the newest first. */
  async function list() {
    const jobs = await Jobs.find({}).sort({ createdAt: -1 }).limit(200).lean();
    const byAddress = deps.targets()?.byAddress;
    return jobs.map((job) => viewOf(job, byAddress));
  }

  /** An administrator asks again now, without waiting for the next turn. */
  async function retry(ref) {
    const job = await installationWork('erasure', () =>
      Jobs.findOne({ ref, state: { $in: OPEN } }, 'ref').lean(),
    );
    return job ? run(ref) : get(ref);
  }

  /** The jobs whose turn has come, one after the other. */
  async function tick() {
    const due = await installationWork('erasure', () =>
      Jobs.find({ state: { $in: OPEN }, nextAttemptAt: { $lte: new Date(now()) } }, 'ref').lean(),
    );
    for (const { ref } of due) {
      await run(ref).catch((error) =>
        logger.error(`[tenant/erasure] ${ref}: ${error?.message ?? error}`),
      );
    }
  }

  /* An erasure's jobs name nobody once over: what an administrator does with them is the erasure's own work. */
  const asErasure =
    (work) =>
    (...args) =>
      installationWork('erasure', () => work(...args));
  return {
    request,
    run,
    cancel: asErasure(cancel),
    release: asErasure(releaseHeldAddress),
    get: asErasure(get),
    list: asErasure(list),
    retry,
    tick,
  };
}

/** The addresses of the erasures not over yet, which nobody may be invited or added by. */
async function erasingAddresses() {
  const jobs = await installationWork('erasure', () =>
    erasureModel()
      .find({ state: { $in: OPEN }, released: { $ne: true } }, 'userId email')
      .lean(),
  );
  /** Every address the erasure matches, not only the one they have now: a new person at an old one would be erased with them. */
  const records = require('./tenantErasureRecords');
  const held = new Set();
  for (const job of jobs.filter((each) => each.email)) {
    held.add(job.email);
    for (const address of job.userId
      ? await records.exclusiveAddresses(job.userId, job.email)
      : []) {
      held.add(address);
    }
  }
  return held;
}

const isErasingAddress = async (email) =>
  (await erasingAddresses()).has(
    String(email ?? '')
      .trim()
      .toLowerCase(),
  );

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

/** The claims of a token that is a JWT, or null: what says which account at the provider it is for. */
function claimsOf(token) {
  const part = token.split('.')[1];
  try {
    return part ? JSON.parse(Buffer.from(part, 'base64url').toString('utf8')) : null;
  } catch {
    return null;
  }
}

/** Which account at a provider this stored token is for, when the token says so. */
function grantOf(document) {
  const { decryptV2 } = require('@librechat/data-schemas');
  return decryptV2(document.token).then((token) => {
    const claims = claimsOf(token);
    return claims?.sub ? `${claims.iss ?? ''} ${claims.sub}` : null;
  });
}

/**
 * Revokes, at each provider that offers it, the tokens of the connectors the person signed in to. A grant another person's token is
 * for too is left: revoking it would sign them out. A connector stays in `unrevoked` until its provider has confirmed: it is written
 * down (`keep`) before the local token goes, which happens whether or not the provider takes the revocation, so a run that stops or
 * is taken up again still says so.
 * @param {{ unrevoked?: string[], keep?: (servers: string[]) => Promise<void> }} [before]
 * @returns {Promise<{ failed: number, shared: number }>}
 */
async function revokeConnectorTokens(userId, { unrevoked = [], keep = async () => {} } = {}) {
  const Token = mongoose.models.Token;
  const tokens = await Token.find(
    { userId, type: { $in: ['mcp_oauth', 'mcp_oauth_refresh'] } },
    'identifier token type',
  ).lean();
  const byServer = new Map();
  for (const token of tokens) {
    const server = /^mcp:([^:]+)/.exec(token.identifier ?? '')?.[1];
    if (server) {
      byServer.set(server, [...(byServer.get(server) ?? []), token]);
    }
  }
  const pending = new Set(unrevoked);
  const result = { failed: 0, shared: 0 };
  if (byServer.size === 0) {
    result.failed = pending.size;
    return result;
  }
  const { maybeUninstallOAuthMCP } = require('./MCP/oauthCleanup');
  const { getAppConfig } = require('./Config');
  const appConfig = await getAppConfig({ userId });
  for (const [server, mine] of byServer) {
    /** Across tenants: a provider's grant is one whoever holds it, and revoking it would sign them out. */
    const others = await runAsSystem(async () =>
      Token.find(
        {
          userId: { $ne: userId },
          identifier: { $in: mine.map((token) => token.identifier) },
        },
        'token',
      ).lean(),
    );
    const grants = new Set((await Promise.all(mine.map(grantOf))).filter(Boolean));
    const used = (await Promise.all(others.map(grantOf))).some(
      (grant) => grant && grants.has(grant),
    );
    if (used) {
      result.shared += 1;
      continue;
    }
    pending.add(server);
    await keep([...pending]);
    try {
      /** Without `strictRevocation` a provider that answers no is only logged, and the access it keeps would be said gone. */
      await maybeUninstallOAuthMCP(userId, `mcp_${server}`, appConfig, undefined, {
        strictRevocation: true,
      });
      pending.delete(server);
      await keep([...pending]);
    } catch (error) {
      logger.warn(`[tenant/erasure] ${server} would not revoke a token: ${error.message}`);
    }
  }
  result.failed = pending.size;
  return result;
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
  const account = await User.findOne({ _id: job.userId }, '_id role accessEndedAt tenantId').lean();
  if (!account) {
    return { devices: 0 };
  }
  const { defaultEndAccess } = require('./tenantEndAccess');
  const done = await defaultEndAccess().lockOut({
    account,
    email: job.email,
    by: job.requestedBy ?? job.userId,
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
  return { devices: done.devices };
}

let shared;
/** The head's own instance, built on first use so requiring this file touches no database. */
function defaultErasures() {
  if (!shared) {
    const { createHeadEraser } = require('./tenantErasureHead');
    const { createSearchEraser } = require('./tenantErasureSearch');
    const { createFileEraser } = require('./tenantErasureFiles');
    const records = require('./tenantErasureRecords');
    const { markAddress, liftAddress } = require('./endedAddresses');
    const { decryptV3 } = require('@librechat/data-schemas');
    const paths = require('~/config/paths');
    shared = createErasures({
      targets: targetsFromEnv,
      records,
      lockOut: lockOutPerson,
      languageOf: async (email) =>
        (await require('./tenantAccountMail').defaultAccountMail().readerAt(email)).language,
      tellErased: (person) => require('./tenantAccountMail').defaultAccountMail().erased(person),
      revoke: revokeConnectorTokens,
      holdAddress: markAddress,
      releaseAddress: liftAddress,
      eraseHead: createHeadEraser({
        mongoose,
        records,
        ownerAccountId,
        eraseAccount: eraseAccountOf,
        revokeConnectorTokens,
        forgetPushState: (userId) => require('../routes/tenant').forgetUserPushState(userId),
        redactAudit: (person) => require('~/models').redactAuditPerson(person),
        forgetOpenings: (userId) => require('~/models').forgetOpenings(userId),
        handOnTeams: (userId) => require('./tenantTeamSuccession').handOnTeams(userId),
        handOnTeamProjects: (userId) => require('./tenantTeamSuccession').handOnProjectsOf(userId),
        search: createSearchEraser(),
        files: createFileEraser({ folders: { images: paths.imageOutput, uploads: paths.uploads } }),
        exports: require('./tenantExport').defaultExports(),
        decrypt: decryptV3,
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
  const records = require('./tenantErasureRecords');
  const tick = () =>
    defaultErasures()
      .tick()
      .catch((error) => logger.error(`[tenant/erasure] ${error?.message ?? error}`));
  /** What was shared before this release, while its grants are here. */
  records
    .rememberAllShared()
    .then(records.rememberAllAddresses)
    .catch((error) => logger.error(`[tenant/erasure] ${error?.message ?? error}`))
    .finally(tick);
  const timer = setInterval(tick, TICK_MS);
  timer.unref?.();
  return timer;
}

module.exports = {
  createErasures,
  defaultErasures,
  startErasureRunner,
  targetsFromEnv,
  erasingAddresses,
  isErasingAddress,
  revokeConnectorTokens,
  viewOf,
};
