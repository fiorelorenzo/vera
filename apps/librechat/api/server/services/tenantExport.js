/**
 * TENANT-ONLY. Never goes upstream: see docs/administer/multi-user.md ("A person's own export").
 *
 * A person's own data, prepared for them in the background as one archive of open formats; and the same job made for the operator, of the
 * whole installation or of one account whose access ended (`config/tenant-export.js`), each person in a folder of their own. The job is
 * kept in the database, so a restart does not lose it: one cut half way goes on once its lease runs out. The head writes what it keeps (`tenantExportHead.js`), each
 * service the tenant runs sends its part, asked with an identity only the head signs for this (`tenantIdentity.exportHeaders`), and the
 * page that explains it all is written last. Which stores there are and who gives what is `TENANT_EXPORT`, which the render writes from
 * `src/erasure/registry.mjs`.
 *
 * Bounded: one export is prepared at a time in the installation, a person has one at a time, its files take at most `MAX_BYTES`
 * together, and a new one may be asked for once the last has expired (`KEPT_MS`), or an hour after one failed. The archive is offered to
 * the person alone, after a fresh proof of who they are (`routes/tenantExport.js`), and then removed. The operator's is not bounded by
 * `MAX_BYTES`, only by the disk, and no request reaches it.
 */
const fs = require('fs');
const http = require('node:http');
const https = require('node:https');
const path = require('path');
const { createHash, randomBytes, randomUUID } = require('node:crypto');
const mongoose = require('mongoose');
const {
  logger,
  runAsSystem,
  runAsPerson,
  installationWork,
  watchOwnerRefusals,
} = require('@librechat/data-schemas');
const { exportHeaders } = require('./tenantIdentity');
const { isPerson } = require('./guestRole');
const { tenantSchema } = require('./tenantScope');
const { MOST_FILES, createStaging, resumed, readBundle, zip } = require('./tenantExportBundle');
const { indexPage } = require('./tenantExportIndex');

const KEPT_MS = 3 * 24 * 60 * 60_000;
const MAX_BYTES = 4 * 1024 ** 3;
/** Disk the export leaves free: the database and the files of the installation share it. */
const RESERVE_BYTES = 2 * 1024 ** 3;
const ATTEMPTS = 5;
const BACKOFF_MS = [30_000, 2 * 60_000, 10 * 60_000, 30 * 60_000];
const LEASE_MS = 2 * 60_000;
const TICKET_MS = 5 * 60_000;
const TICK_MS = 30_000;
/** How long a service may say nothing before it is given up. */
const SILENCE_MS = 10 * 60_000;
const LOCK = 'export';
/** A job in one of these is not over. */
const OPEN = ['queued', 'preparing'];
/** The header `src/erasure/route.mjs` reads the bytes left from. */
const BUDGET_HEADER = 'x-vera-export-budget';
/** And where it goes on from, after an answer that was lost. */
const RESUME_HEADER = 'x-vera-export-resume';
/** And what asks a service for what is the team's (`EXPORT_TEAM_HEADER`). */
const TEAM_HEADER = 'x-vera-export-team';
/** The services that hold something of the team's, and the part each gives of it. */
const TEAM_PARTS = {
  settings: 'configuration',
  skills: 'team-skills',
  'memory-gate': 'group-memory',
  projects: 'team-projects',
};

/**
 * One job's key: a person's own is their account id; an installation's is its tenant, so it never meets the owner's own. No request
 * reaches an installation's: only the operator's script starts one (`config/tenant-export.js`), with the owner as `requestedBy`.
 */
const installationKey = (tenantId) => `installation:${tenantId ?? ''}`;

/** A folder name for a person: their address, without what a path cannot hold; with their id where that changed it, so two never share one. */
const folderOf = (email, userId) => {
  const safe = email.replace(/[^A-Za-z0-9@._+-]/g, '_');
  return safe === email ? safe : `${safe}-${userId}`;
};

/** `staging` with every file under `prefix`. */
const under = (staging, prefix) => ({
  files: staging.files,
  left: staging.left,
  file: (name, content) => staging.file(prefix + name, content),
  json: (name, value) => staging.json(prefix + name, value),
  stream: (name, readable) => staging.stream(prefix + name, readable),
  append: (name, readable) => staging.append(prefix + name, readable),
  skip: (name, size) => staging.skip(prefix + name, size),
});

/** An error that says which part of an export it is of, and which kind: what the person is told. */
const failureOf = (part, code, error) =>
  Object.assign(new Error(`${part}: ${code}: ${error?.message ?? error}`), { part, code });
const codeOf = (error) => {
  if (/too large to hold/.test(error?.message)) {
    return 'large';
  }
  if (error?.code === 'ENOSPC') {
    return 'space';
  }
  return /no (answer|data) in time/.test(error?.message) ? 'silent' : 'cut';
};

function exportModel() {
  if (mongoose.models.TenantExport) {
    return mongoose.models.TenantExport;
  }
  const schema = tenantSchema({
    ref: { type: String, required: true, unique: true },
    userId: { type: String, required: true },
    /** An installation's export (`userId` is then `installationKey`): who asked for it, and the one account it is narrowed to. */
    requestedBy: { type: String },
    subject: { type: String },
    state: {
      type: String,
      enum: ['queued', 'preparing', 'ready', 'failed', 'expired'],
      required: true,
    },
    attempts: { type: Number, default: 0 },
    nextAttemptAt: { type: Date },
    requestedAt: { type: Date, required: true },
    readyAt: { type: Date },
    expiresAt: { type: Date },
    finishedAt: { type: Date },
    bytes: { type: Number },
    /** How many files did not fit under the size limit. */
    skipped: { type: Number },
    /** The hash of the one-time address the archive may be fetched at, and until when. */
    ticket: { type: String },
    ticketUntil: { type: Date },
    /** The part that stopped it, and how (`failureOf`). */
    failure: { type: mongoose.Schema.Types.Mixed },
  });
  /** One a person: asking twice is the same export. */
  schema.index({ userId: 1 }, { unique: true });
  return mongoose.model('TenantExport', schema);
}

/** `TENANT_EXPORT`: `{ services: { <name>: url }, stores: { head: [ids], <name>: [ids] }, withheld: [ids] }`, or null. */
function targetsFromEnv(env = process.env) {
  try {
    const value = JSON.parse(env.TENANT_EXPORT ?? '');
    return value?.services && value?.stores?.head ? value : null;
  } catch {
    return null;
  }
}

/** One request with no body whose answer is read as a stream, given up when the service says nothing for a long while. */
function send(url, { headers }) {
  return new Promise((resolve, reject) => {
    const target = new URL(url);
    const transport = target.protocol === 'https:' ? https : http;
    const request = transport.request(
      target,
      { method: 'POST', headers: { ...headers, 'content-length': '0' } },
      resolve,
    );
    request.setTimeout(SILENCE_MS, () => request.destroy(new Error('no answer in time')));
    request.on('error', reject);
    request.end();
  });
}

/** The state the lines of `file` add up to, or null. A line half written by a run that stopped is cut off. */
async function keptOf(file) {
  const text = await fs.promises.readFile(file, 'utf8').catch((error) => {
    if (error.code === 'ENOENT') {
      return '';
    }
    throw error;
  });
  const whole = text.slice(0, text.lastIndexOf('\n') + 1);
  if (whole.length < text.length) {
    await fs.promises.truncate(file, Buffer.byteLength(whole));
  }
  let kept = null;
  for (const line of whole.split('\n')) {
    if (line !== '') {
      const { staging, ...rest } = JSON.parse(line);
      kept = { ...rest, staging: resumed(kept?.staging, staging) };
    }
  }
  return kept;
}

const hashOf = (ticket) => createHash('sha256').update(ticket).digest('hex');
const gone = (file) => fs.promises.rm(file, { recursive: true, force: true });

/**
 * @param {{
 *   Jobs?: import('mongoose').Model<any>,
 *   targets: () => ReturnType<typeof targetsFromEnv>,
 *   dir: string,
 *   exporters: Record<string, (ctx: object, out: object) => Promise<void>>,
 *   contextOf: (person: { userId: string }) => object,
 *   accountOf: (userId: string) => Promise<{ email: string, tenantId?: string, language?: string } | null>,
 *   addressesOf: (userId: string, email: string) => Promise<string[]>,
 *   fetchFn?: typeof send, sign?: typeof exportHeaders, now?: () => number, limit?: number, reserve?: number,
 * }} deps `accountOf` answers nothing for an account that may no longer be given anything: gone, erased or with its access ended
 */
function createExports(deps) {
  const Jobs = deps.Jobs ?? exportModel();
  const { dir } = deps;
  const fetchFn = deps.fetchFn ?? send;
  const sign = deps.sign ?? exportHeaders;
  const now = deps.now ?? Date.now;
  const limit = deps.limit ?? MAX_BYTES;
  const reserve = deps.reserve ?? RESERVE_BYTES;
  const archiveOf = (ref) => path.join(dir, `${ref}.zip`);
  const workOf = (ref) => path.join(dir, `${ref}.work`);
  const removeFiles = (ref) =>
    Promise.all([gone(archiveOf(ref)), gone(`${archiveOf(ref)}.part`), gone(workOf(ref))]);
  const locks = () => mongoose.connection.collection('tenantexportlocks');
  const until = () => new Date(now() + LEASE_MS);

  /** Runs `fn` holding the installation's one export lease, renewed while it works; nothing while another run holds it. */
  async function alone(fn) {
    const holder = randomUUID();
    try {
      await locks().updateOne(
        { _id: LOCK, until: { $lt: new Date(now()) } },
        { $set: { holder, until: until() } },
        { upsert: true },
      );
    } catch (error) {
      if (error?.code === 11000) {
        return;
      }
      throw error;
    }
    const renew = async () =>
      (await locks().updateOne({ _id: LOCK, holder }, { $set: { until: until() } }))
        .matchedCount === 1;
    const beat = setInterval(() => renew().catch(() => undefined), Math.floor(LEASE_MS / 4));
    beat.unref?.();
    /** Before each part: a run that lost the lease to another stops where it is. */
    const fence = async () => {
      if (!(await renew())) {
        throw Object.assign(new Error('another run holds the export lease'), { lost: true });
      }
    };
    try {
      await fn(fence);
    } finally {
      clearInterval(beat);
      await locks()
        .deleteOne({ _id: LOCK, holder })
        .catch(() => undefined);
    }
  }

  /** A ready one whose days are over, or whose file is gone (a restore or a move carries the job and not the archive). */
  const expired = (job) =>
    job.state === 'ready' &&
    (job.expiresAt.getTime() <= now() || !fs.existsSync(archiveOf(job.ref)));
  /** When the next one may be asked for, after this one. */
  const nextOf = (job) => {
    /** One that failed may be asked again at once. */
    if (job.state === 'failed') {
      return new Date(0);
    }
    return new Date(Math.min(job.expiresAt.getTime(), now()));
  };

  /** What the person is told of theirs. */
  async function view(userId) {
    const job = await Jobs.findOne({ userId }).lean();
    if (!job) {
      return { state: 'none' };
    }
    const state = expired(job) ? 'expired' : job.state;
    const next = state === 'failed' || state === 'expired' ? nextOf(job) : undefined;
    return {
      state,
      requestedAt: job.requestedAt,
      ...(state === 'ready'
        ? { readyAt: job.readyAt, expiresAt: job.expiresAt, bytes: job.bytes, skipped: job.skipped }
        : {}),
      ...(next && next.getTime() > now() ? { next } : {}),
      ...(state === 'failed' && job.failure ? { failure: job.failure } : {}),
    };
  }

  /**
   * The person asks for their data. One already being prepared or waiting for them is the answer; another is refused until it may be.
   * @returns {Promise<{ ok: true, ref: string } | { ok: false, status: number, code: string, next?: Date }>}
   */
  async function request(userId, of = {}) {
    if (!deps.targets()) {
      return { ok: false, status: 503, code: 'not_configured' };
    }
    await Jobs.init();
    const job = await Jobs.findOne({ userId }).lean();
    if (job) {
      /* One of another narrowing is another export. */
      const same = (job.subject ?? null) === (of.subject ?? null);
      /* An operator's is made anew unless one is still being made: what waits from before may be days old. */
      const waiting = job.state === 'ready' && !expired(job) && !of.requestedBy;
      if (same && (OPEN.includes(job.state) || waiting)) {
        return { ok: true, ref: job.ref };
      }
      if (OPEN.includes(job.state)) {
        return { ok: false, status: 409, code: 'another_running' };
      }
      /* One ready for another narrowing is replaced at once. */
      const next = same ? nextOf(job) : undefined;
      if (next && next.getTime() > now()) {
        return { ok: false, status: 429, code: 'too_soon', next };
      }
    }
    const ref = randomUUID();
    const fresh = {
      ...of,
      ref,
      state: 'queued',
      attempts: 0,
      requestedAt: new Date(now()),
      nextAttemptAt: new Date(now()),
    };
    if (job) {
      await removeFiles(job.ref);
      await Jobs.updateOne(
        { userId, ref: job.ref },
        {
          $set: fresh,
          $unset: {
            ...(of.subject ? {} : { subject: '' }),
            readyAt: '',
            expiresAt: '',
            finishedAt: '',
            bytes: '',
            skipped: '',
            failure: '',
            ticket: '',
            ticketUntil: '',
          },
        },
      );
    } else {
      await Jobs.create({ userId, ...fresh }).catch((error) => {
        if (error?.code !== 11000) {
          throw error;
        }
      });
    }
    /* Another may have asked at the same moment and won: what it asked for is not handed out as this one. */
    const made = await Jobs.findOne({ userId }, 'ref subject').lean();
    if ((made.subject ?? null) !== (of.subject ?? null)) {
      return { ok: false, status: 409, code: 'another_running' };
    }
    return { ok: true, ref: made.ref };
  }

  /**
   * Who is written where: a person's own export is one section; an installation's is a folder a person and the team's (no `person`).
   * One narrowed to a person (`subject`) is that person's folder alone.
   */
  async function sectionsOf(job, account) {
    if (!job.requestedBy) {
      return [{ key: '', prefix: '', person: await personOf(job.userId, account) }];
    }
    const accounts = await deps.accountsOf(job.subject);
    const people = [];
    for (const each of accounts) {
      people.push({
        key: `${each.userId}/`,
        prefix: `people/${folderOf(each.email, each.userId)}/`,
        person: await runAsPerson(each.userId, () => personOf(each.userId, each)),
      });
    }
    return job.subject ? people : [...people, { key: 'team/', prefix: 'team/' }];
  }

  const personOf = async (userId, account) => ({
    userId,
    email: account.email,
    addresses: await deps.addressesOf(userId, account.email),
    ...(account.tenantId ? { tenantId: account.tenantId } : {}),
    ...(isPerson(account) ? { outside: true } : {}),
  });

  /** The head's part and every service's into `work`, then the page about them and the archive. */
  async function prepare(job, account, fence) {
    const targets = deps.targets();
    if (!targets) {
      throw new Error('not configured');
    }
    const work = workOf(job.ref);
    await fs.promises.mkdir(work, { recursive: true, mode: 0o700 });
    /** What attempts before this one got, up to the last point they could be sure of: a line a checkpoint. */
    const stateFile = path.join(work, 'state.jsonl');
    const kept = await keptOf(stateFile);
    /** An archive half packed by an attempt before this one is made again. */
    await gone(`${archiveOf(job.ref)}.part`);
    /** The files are kept twice for a moment, staged and packed, and the disk is never filled. */
    const { bavail, bsize } = await fs.promises.statfs(work);
    /** What is staged already is off the free space and counts against the limit too: it is given back here. */
    const room = Math.floor((bavail * bsize + (kept?.staging.bytes ?? 0) - reserve) / 2);
    if (room <= 0) {
      throw new Error('not enough free disk for an export');
    }
    const sections = await sectionsOf(job, account);
    const staging = createStaging(work, {
      /** An installation holds what all its people do: the disk bounds it, and each section has a person's share of files. */
      ...(job.requestedBy
        ? { limit: room, most: MOST_FILES * sections.length }
        : { limit: Math.min(limit, room) }),
      from: kept?.staging,
    });
    await staging.trim();
    /** Store → `done`, `nothing`, or `off` where the service that holds it does not run. */
    const parts = new Map(kept?.parts);
    const say = (id, state) => (parts.get(id) === 'done' ? parts : parts.set(id, state));
    /** The head's stores and the services that are through, and where each other service's answer stands. */
    const done = new Set(kept?.done);
    const at = { ...kept?.at };
    /* Only what is new since the last one is written: the files of an installation are too many to write again each time. */
    const checkpoint = () =>
      fs.promises.appendFile(
        stateFile,
        `${JSON.stringify({ parts: [...parts], done: [...done], at, staging: staging.delta() })}\n`,
        { mode: 0o600 },
      );

    /** The head's stores of one section, then the services'. A team's section has its own of both. */
    async function section({ key, prefix, person }, caller) {
      const into = under(staging, prefix);
      const headStores = person ? targets.stores.head : ['team'];
      const context = person ? deps.contextOf(person) : deps.teamContext();
      for (const id of headStores.filter((each) => !done.has(key + each))) {
        const exporter = person ? deps.exporters[id] : deps.teamExporter;
        if (!exporter) {
          throw new Error(`nothing writes ${id}`);
        }
        await fence();
        const before = staging.files.length;
        await exporter(context, into).catch((error) => {
          const code = codeOf(error);
          throw failureOf(id, code === 'cut' ? 'error' : code, error);
        });
        say(id, staging.files.length > before ? 'done' : 'nothing');
        done.add(key + id);
        await checkpoint();
      }
      const stores = person
        ? Object.entries(targets.stores).filter(([name]) => name !== 'head')
        : Object.entries(TEAM_PARTS).map(([name, id]) => [name, [id]]);
      for (const [name, ids] of stores) {
        if (done.has(key + name)) {
          continue;
        }
        const url = targets.services[name];
        if (!url) {
          for (const id of ids.filter((each) => !parts.has(each))) {
            say(id, 'off');
          }
          continue;
        }
        await fence();
        const headers = sign(caller);
        if (!headers) {
          throw new Error('the export identity cannot be signed');
        }
        /** The store the answer is at, for what the person is told should it stop there. */
        let current = at[key + name]?.store ?? ids[0];
        let results;
        try {
          const response = await fetchFn(url, {
            headers: {
              ...headers,
              ...(person ? {} : { [TEAM_HEADER]: '1' }),
              /** Never below nothing, which a service would take for no bound at all. */
              [BUDGET_HEADER]: String(Math.max(0, staging.left())),
              ...(at[key + name]
                ? {
                    [RESUME_HEADER]: Buffer.from(JSON.stringify(at[key + name])).toString(
                      'base64url',
                    ),
                  }
                : {}),
            },
          });
          if (response.statusCode !== 200) {
            response.resume();
            throw new Error(`${name} answered ${response.statusCode}`);
          }
          results = await readBundle(response, into, {
            part: (store) => (current = store),
            checkpoint: async (value) => {
              at[key + name] = value;
              await fence();
              await checkpoint();
            },
          });
        } catch (error) {
          if (error.lost) {
            throw error;
          }
          throw failureOf(current, codeOf(error), `${name}: ${error?.message ?? error}`);
        }
        for (const [id, result] of Object.entries(results)) {
          if (result?.state !== 'done' && result?.state !== 'nothing') {
            throw failureOf(
              id,
              /too large/.test(result?.detail) ? 'large' : 'error',
              `${name}: ${result?.detail ?? 'failed'}`,
            );
          }
          say(id, result.state);
        }
        const unanswered = ids.filter((id) => !(id in results));
        if (unanswered.length > 0) {
          throw failureOf(
            unanswered[0],
            'error',
            `${name} did not answer for ${unanswered.join(', ')}`,
          );
        }
        done.add(key + name);
        await checkpoint();
      }
    }

    for (const each of sections) {
      /** Each person's records are read as theirs, so an installation's export reaches nothing a person's own would not. */
      if (each.person) {
        await runAsPerson(each.person.userId, () => section(each, each.person));
      } else {
        const asker = await personOf(job.requestedBy, account);
        await installationWork('export', () => section(each, asker));
      }
    }
    await fence();
    await staging.front(
      'index.html',
      indexPage({
        language: account.language,
        date: new Date(now()),
        parts: [...parts].map(([id, state]) => ({ id, state })),
        withheld: targets.withheld,
        whole: Boolean(job.requestedBy) && !job.subject,
        files: staging.files,
        skipped: staging.skipped,
        unnamed: staging.skippedCount() - staging.skipped.length,
      }),
    );
    await zip(staging.files, archiveOf(job.ref));
    return { skipped: staging.skippedCount() };
  }

  /** Runs the job `ref` as far as it goes now, unless another export is being prepared: then the runner takes it up later. */
  const run = (ref) => installationWork('export', () => perform(ref));

  async function perform(ref) {
    await alone(async (fence) => {
      const job = await Jobs.findOneAndUpdate(
        { ref, state: { $in: OPEN } },
        { $set: { state: 'preparing' }, $inc: { attempts: 1 } },
        { new: true },
      ).lean();
      if (!job) {
        return;
      }
      const fail = async () => {
        await removeFiles(ref);
        await Jobs.updateOne(
          { ref, state: 'preparing' },
          {
            $set: { state: 'failed', finishedAt: new Date(now()) },
            $unset: { nextAttemptAt: '' },
          },
        );
      };
      /** Every attempt cut short, the head with it: it is not tried for ever. */
      if (job.attempts > ATTEMPTS) {
        return fail();
      }
      const seen = { refused: false };
      try {
        /* The bundle is built as the person it is for: whatever else it reached would be judged as their query is. */
        const asker = job.requestedBy ?? job.userId;
        const account = await watchOwnerRefusals(seen, () =>
          runAsPerson(asker, () => deps.accountOf(asker)),
        );
        if (!account) {
          await removeFiles(ref);
          await Jobs.deleteOne({ ref });
          return;
        }
        const { skipped } = await watchOwnerRefusals(seen, () =>
          runAsPerson(asker, () => prepare(job, account, fence)),
        );
        /* A part that caught a refusal would leave the person's data out of the bundle without saying so. */
        if (seen.refused) {
          throw new Error('a query of the export was refused for naming no owner');
        }
        const { size } = await fs.promises.stat(archiveOf(ref));
        const written = await Jobs.updateOne(
          { ref, state: 'preparing' },
          {
            $set: {
              state: 'ready',
              readyAt: new Date(now()),
              expiresAt: new Date(now() + KEPT_MS),
              bytes: size,
              skipped,
            },
            $unset: { nextAttemptAt: '' },
          },
        );
        /** Erased while it was being prepared. */
        if (written.matchedCount === 0) {
          await removeFiles(ref);
        }
        await gone(workOf(ref));
      } catch (error) {
        if (error.lost) {
          return;
        }
        logger.error(`[tenant/export] ${ref}: ${error?.message ?? error}`);
        const failure = error.part ? { part: error.part, code: error.code } : null;
        if (failure) {
          await Jobs.updateOne({ ref, state: 'preparing' }, { $set: { failure } });
        }
        /* A refused query is the installation's fault: the export waits, and keeps its attempts. */
        if (seen.refused) {
          await Jobs.updateOne(
            { ref, state: 'preparing' },
            {
              $inc: { attempts: -1 },
              $set: { state: 'queued', nextAttemptAt: new Date(now() + BACKOFF_MS.at(-1)) },
            },
          );
          return;
        }
        /** What is too large to hold is too large the next time too. */
        if (job.attempts >= ATTEMPTS || failure?.code === 'large') {
          return fail();
        }
        /** What it got stays: the next attempt goes on from it. */
        await Jobs.updateOne(
          { ref, state: 'preparing' },
          {
            $set: {
              state: 'queued',
              nextAttemptAt: new Date(
                now() + BACKOFF_MS[Math.min(job.attempts, BACKOFF_MS.length) - 1],
              ),
            },
          },
        );
      }
    });
  }

  /** Removes the archives whose days ran out, and any file no job holds. */
  async function expire() {
    /** Outside the lease: nothing writes a ready one, and a preparation that takes long must not keep an expired archive on disk. */
    const due = await installationWork('export', () =>
      Jobs.find({ state: 'ready', expiresAt: { $lte: new Date(now()) } }, 'ref').lean(),
    );
    for (const { ref } of due) {
      await removeFiles(ref);
      await installationWork('export', () =>
        Jobs.updateOne(
          { ref, state: 'ready' },
          { $set: { state: 'expired' }, $unset: { ticket: '', ticketUntil: '' } },
        ),
      );
    }
    await alone(async () => {
      const entries = await fs.promises.readdir(dir).catch((error) => {
        if (error.code === 'ENOENT') {
          return [];
        }
        throw error;
      });
      if (entries.length === 0) {
        return;
      }
      /** Across tenants: a file is nobody's only when no job anywhere holds it. */
      const held = await runAsSystem(async () =>
        Jobs.find({ state: { $in: [...OPEN, 'ready'] } }, 'ref').lean(),
      );
      const refs = new Set(held.map((job) => job.ref));
      for (const entry of entries) {
        if (!refs.has(entry.split('.')[0])) {
          await gone(path.join(dir, entry));
        }
      }
    });
  }

  /** The jobs whose turn has come, one after the other. Expiry runs even where no export can be asked any more. */
  async function tick() {
    await expire();
    if (!deps.targets()) {
      return;
    }
    const due = await installationWork('export', () =>
      Jobs.find({ state: { $in: OPEN }, nextAttemptAt: { $lte: new Date(now()) } }, 'ref').lean(),
    );
    for (const { ref } of due) {
      await run(ref).catch((error) =>
        logger.error(`[tenant/export] ${ref}: ${error?.message ?? error}`),
      );
    }
  }

  /** A key to the archive waiting for them, good for a few minutes, or null when none waits. */
  async function ticket(userId) {
    const job = await Jobs.findOne({ userId }).lean();
    if (job?.state !== 'ready' || expired(job)) {
      return null;
    }
    const value = randomBytes(32).toString('base64url');
    const { matchedCount } = await Jobs.updateOne(
      { userId, ref: job.ref, state: 'ready' },
      { $set: { ticket: hashOf(value), ticketUntil: new Date(now() + TICKET_MS) } },
    );
    return matchedCount === 1 ? value : null;
  }

  /** The archive a ticket opens, or null. The request has no session: whose it is, is the job's to say. */
  async function open(value) {
    if (typeof value !== 'string' || value === '') {
      return null;
    }
    const job = await runAsSystem(async () =>
      Jobs.findOne({
        ticket: hashOf(value),
        ticketUntil: { $gt: new Date(now()) },
        state: 'ready',
        expiresAt: { $gt: new Date(now()) },
      }).lean(),
    );
    if (!job || !(await runAsSystem(async () => deps.accountOf(job.userId)))) {
      return null;
    }
    const file = archiveOf(job.ref);
    return fs.existsSync(file)
      ? { file, name: `vera-data-${job.readyAt.toISOString().slice(0, 10)}.zip` }
      : null;
  }

  /** Removes one job and its files: what an operator took out of the installation is not kept in it. */
  async function drop(ref) {
    await removeFiles(ref);
    await installationWork('export', () => Jobs.deleteOne({ ref }));
  }

  /** What holds something of theirs: their own, one narrowed to them, and every installation's. */
  const holding = (userId) => ({
    $or: [{ userId }, { subject: userId }, { requestedBy: { $exists: true }, subject: null }],
  });

  /** Removes those, job and files, for the erasure; how many there were. */
  async function erase(userId) {
    const jobs = await runAsSystem(async () => Jobs.find(holding(userId), 'ref').lean());
    for (const { ref } of jobs) {
      await removeFiles(ref);
    }
    await runAsSystem(async () => Jobs.deleteMany(holding(userId)));
    return jobs.length;
  }

  const count = async (userId) => runAsSystem(async () => Jobs.countDocuments(holding(userId)));

  return { request, view, run, tick, ticket, open, erase, count, drop };
}

let shared;
/** The head's own instance, built on first use so requiring this file touches no database. */
function defaultExports() {
  if (!shared) {
    const { EXPORTERS } = require('./tenantExportHead');
    const { createFileReader } = require('./tenantErasureFiles');
    const records = require('./tenantErasureRecords');
    const { isAccessEnded } = require('./accessEnded');
    const paths = require('~/config/paths');
    const files = createFileReader({
      folders: { images: paths.imageOutput, uploads: paths.uploads },
    });
    shared = createExports({
      targets: targetsFromEnv,
      dir: paths.exports,
      exporters: EXPORTERS,
      contextOf: (person) => ({
        userId: person.userId,
        ids: [person.userId, new mongoose.Types.ObjectId(person.userId)],
        db: mongoose.connection.db,
        models: (name) => mongoose.models[name].collection.collectionName,
        files: { list: () => files.list(person.userId, person.tenantId) },
      }),
      teamExporter: require('./tenantExportHead').TEAM,
      teamContext: () => ({
        db: mongoose.connection.db,
        models: (name) => mongoose.models[name].collection.collectionName,
      }),
      /** Every account of the installation that is not erased, one whose access ended included; or the one asked for. */
      accountsOf: async (subject) => {
        return installationWork('export', async () => {
          const users = await mongoose.models.User.find(
            subject ? { _id: subject } : {},
            'email tenantId role',
          )
            .sort({ _id: 1 })
            .lean();
          const people = [];
          for (const user of users) {
            const userId = String(user._id);
            if (user.email && !(await records.isErased(userId))) {
              people.push({ userId, email: user.email, tenantId: user.tenantId, role: user.role });
            }
          }
          return people;
        });
      },
      accountOf: async (userId) => {
        const user = await mongoose.models.User.findById(userId).lean();
        if (!user || isAccessEnded(user) || (await records.isErased(userId))) {
          return null;
        }
        const reader = await require('./tenantAccountMail')
          .defaultAccountMail()
          .readerAt(user.email);
        return { email: user.email, tenantId: user.tenantId, language: reader.language };
      },
      addressesOf: async (userId, email) => {
        await records.rememberAllAddresses();
        return records.exclusiveAddresses(userId, email);
      },
    });
  }
  return shared;
}

/** Takes up what was left unfinished and removes what expired, at start and every half minute. */
function startExportRunner() {
  const tick = () =>
    defaultExports()
      .tick()
      .catch((error) => logger.error(`[tenant/export] ${error?.message ?? error}`));
  tick();
  const timer = setInterval(tick, TICK_MS);
  timer.unref?.();
  return timer;
}

module.exports = {
  KEPT_MS,
  TICKET_MS,
  createExports,
  defaultExports,
  installationKey,
  startExportRunner,
  targetsFromEnv,
};
