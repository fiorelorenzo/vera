/**
 * TENANT-ONLY. Never goes upstream: see docs/develop/identity.md ("Queries that name no owner").
 *
 * Says where a query or a write of a person's or a shared collection names no owner and, where the installation asked for it,
 * refuses it. The report changes nothing: the query runs as it was asked. It is off unless `VERA_OWNER_REPORT` is `true` (one
 * warning a place) or an absolute path (one JSON line a place, appended to that file). `VERA_OWNER_REFUSE=true` turns the
 * report on too, and a query it would list, asked inside a tenant, throws `OwnerRefusedError` before it runs. A report holds
 * the collection, the operation and the calling files, never a filter or a record.
 */
import { AsyncLocalStorage } from 'async_hooks';
import { appendFileSync, existsSync, readFileSync } from 'fs';
import { SourceMap } from 'module';
import { dirname, isAbsolute, resolve } from 'path';
import mongoose from 'mongoose';
import { documentOwners, filterOwners, gapOf, ownerOf, OWNER_EXCEPTIONS } from './owner';
import type { OwnerGap } from './owner';
import { SYSTEM_TENANT_ID, tenantStorage } from '~/config/tenantContext';
import { CONTEXT_FREE_EVENT } from '~/config/requestLogContext';
import { isOpened } from '~/tenant/door';
import logger from '~/config/winston';

export interface OwnerReport {
  collection: string;
  operation: string;
  why: OwnerGap;
  /** Who asked: a signed-in person, or nobody. */
  who: 'person' | 'nobody';
  place: string;
  via?: string;
  /** The query did not run. */
  refused?: true;
}

/** What a person is told, as it stands, wherever a refusal reaches them. */
export const OWNER_REFUSAL =
  "Vera stopped this to keep each person's data apart. Nothing of yours was lost. Tell whoever runs Vera.";

/** A query refused for naming no owner. It never ran. */
export class OwnerRefusedError extends Error {
  readonly code = 'OWNER_UNNAMED';
  /* What `ErrorController` answers with: the plain sentence, not the collection or the place. */
  readonly statusCode = 500;
  readonly body: { code: string; message: string } = { code: this.code, message: OWNER_REFUSAL };

  constructor(
    readonly collection: string,
    readonly operation: string,
    readonly place: string,
  ) {
    super(`${OWNER_REFUSAL} (refused ${operation} of ${collection} at ${place})`);
    this.name = 'OwnerRefusedError';
  }
}

/** Whether a failure is a refused query, as the error itself or as the answer or record that carries its words. */
export function isOwnerRefusal(failure: unknown): boolean {
  if (typeof failure === 'string') {
    return failure.includes(OWNER_REFUSAL);
  }
  const { code, message } = (failure ?? {}) as { code?: unknown; message?: unknown };
  return (
    code === 'OWNER_UNNAMED' || (typeof message === 'string' && message.includes(OWNER_REFUSAL))
  );
}

/** Whether anything was refused while a request was being answered, for `watchOwnerRefusals`. */
const watched = new AsyncLocalStorage<{ refused: boolean }>();

/**
 * Runs `work` and marks `seen.refused` when a query of it, or of what it starts, was refused. A handler that catches the
 * error and answers with what it has would read as the person's data being gone.
 */
export function watchOwnerRefusals<T>(seen: { refused: boolean }, work: () => T): T {
  return watched.run(seen, work);
}

/** Where the call that is running was made, kept on the query or the document it made. */
const SITE = Symbol.for('vera:ownerSite');
/** The same for `create` and `insertMany`, whose documents are made after the call. */
const callSite = new AsyncLocalStorage<Error>();

/** What every line of this report is logged with, so that no person's id, request id or path goes with it. */
const LINE = { event_name: CONTEXT_FREE_EVENT };

let target: string | null | undefined;
let refusing: boolean | undefined;
/** By stack, the report made for it, or null where an exception covers it: the frames are read once. */
const seenStacks = new Map<string, OwnerReport | null>();
const seenPlaces = new Set<string>();
const sourceMaps = new Map<string, SourceMap | null>();

function reportTarget(): string | null {
  if (target === undefined) {
    const raw = process.env.VERA_OWNER_REPORT ?? '';
    target = raw === 'true' || isAbsolute(raw) ? raw : null;
    if (raw && raw !== 'false' && target === null) {
      logger.warn('[owner] VERA_OWNER_REPORT is neither "true" nor an absolute path: off', LINE);
    }
    /* What is refused is always listed. */
    target ??= isOwnerRefusalOn() ? 'true' : null;
  }
  return target;
}

export function isOwnerRefusalOn(): boolean {
  return (refusing ??= process.env.VERA_OWNER_REFUSE === 'true');
}

export function isOwnerReportOn(): boolean {
  return reportTarget() !== null;
}

/** Forgets the setting and the places said. For tests. */
export function resetOwnerReport(): void {
  target = undefined;
  refusing = undefined;
  seenStacks.clear();
  seenPlaces.clear();
}

function capture(): Error {
  const limit = Error.stackTraceLimit;
  Error.stackTraceLimit = 40;
  const site = new Error();
  Error.stackTraceLimit = limit;
  return site;
}

const INFRASTRUCTURE =
  /\/(?:tenant\/(?:owner|ownerReport|policy)|plugins\/tenantIsolation|config\/(?:installationTenant|tenantContext)|utils\/tenantBulkWrite)\.[cm]?[jt]s$/;

function sourceMapOf(file: string): SourceMap | null {
  let map = sourceMaps.get(file);
  if (map === undefined) {
    try {
      map = existsSync(`${file}.map`)
        ? new SourceMap(JSON.parse(readFileSync(`${file}.map`, 'utf8')))
        : null;
    } catch {
      map = null;
    }
    sourceMaps.set(file, map);
  }
  return map;
}

/** The file and line of a stack frame in its source, or undefined for a frame of the runtime, a library or the tenant rule. */
function frameOf(line: string): string | undefined {
  const match = /(?:\(|at (?:async )?)(?:file:\/\/)?(\/[^():]+):(\d+):(\d+)\)?$/.exec(line);
  if (!match || match[1].includes('/node_modules/')) {
    return undefined;
  }
  let [, file, row] = match;
  const map = sourceMapOf(file);
  if (map) {
    const entry = map.findEntry(Number(row) - 1, Number(match[3]) - 1);
    if ('originalSource' in entry) {
      file = resolve(dirname(file), entry.originalSource.replace('file://', ''));
      row = String(entry.originalLine + 1);
    }
  }
  if (file.includes('/node_modules/') || INFRASTRUCTURE.test(file)) {
    return undefined;
  }
  return `${file.replace(/^.*?\/(?:apps\/librechat|app)\//, '')}:${row}`;
}

/** The report of a call, listed once a place; null where an exception covers it. */
function say(
  collection: string,
  operation: string,
  why: OwnerGap,
  who: OwnerReport['who'],
  site: Error,
  refused: boolean,
): OwnerReport | null {
  const stack = site.stack ?? '';
  const stackKey = `${collection}|${operation}|${why}|${who}|${refused}|${stack}`;
  const known = seenStacks.get(stackKey);
  if (known !== undefined) {
    return known;
  }

  const frames: string[] = [];
  for (const line of stack.split('\n')) {
    const frame = frameOf(line);
    if (frame) {
      frames.push(frame);
    }
  }
  const report: OwnerReport = {
    collection,
    operation,
    why,
    who,
    place: frames[0] ?? 'unknown',
    ...(frames[1] && { via: frames[1] }),
    ...(refused && { refused }),
  };
  if (
    OWNER_EXCEPTIONS.some(
      (one) =>
        one.of === collection &&
        one.from &&
        frames.some((frame) => frame.startsWith(`${one.from}:`)),
    )
  ) {
    seenStacks.set(stackKey, null);
    return null;
  }
  seenStacks.set(stackKey, report);
  list(report);
  return report;
}

function sentence(verb: string, { collection, operation, why, who, place, via }: OwnerReport) {
  return (
    `[owner] ${verb} ${operation} of ${collection}: ${why}, asked by ${who} at ${place}` +
    (via ? ` via ${via}` : '')
  );
}

function list(report: OwnerReport): void {
  const key = JSON.stringify(report);
  if (seenPlaces.has(key)) {
    return;
  }
  seenPlaces.add(key);
  const to = reportTarget();
  if (to && to !== 'true') {
    try {
      appendFileSync(to, `${key}\n`);
      return;
    } catch (error) {
      /* A report that cannot be written must not read as none: it is logged instead. */
      logger.warn(`[owner] cannot write ${to}: ${(error as Error).message}`, LINE);
    }
  }
  /* A refusal has its own line, every time. */
  if (!report.refused) {
    logger.warn(sentence('would refuse', report), LINE);
  }
}

/** The name of a model's collection, read and never queried. */
export function collectionOf({ collection }: { collection: { collectionName: string } }): string {
  return collection.collectionName;
}

function judge(
  collection: string,
  operation: string,
  named: (field: string) => unknown[] | undefined,
  site?: Error,
  filter?: unknown,
): void {
  const owner = ownerOf(collection);
  if (!owner) {
    return;
  }
  const context = tenantStorage.getStore();
  /* Where no tenant is, the tenant rule refuses in strict mode and nothing is kept apart outside it. */
  const refuses = isOwnerRefusalOn() && context?.tenantId !== undefined;
  let refusal: OwnerRefusedError | undefined;
  /* A report is beside the query: whatever goes wrong in making one must not reach it. A refusal that cannot be decided
     lets nothing through. */
  try {
    /* The installation's own work has said why: `installationWork`, or `runAsSystem` (listed in `config/system-calls.js`). */
    if (context?.installation || context?.tenantId === SYSTEM_TENANT_ID) {
      return;
    }
    const person = context?.userId;
    const why = gapOf(owner, named, person);
    const excepted = why && OWNER_EXCEPTIONS.some((one) => one.of === collection && !one.from);
    if (!why || excepted) {
      return;
    }
    /* A record its grant opened to this request (`~/tenant/door`). */
    const own = person ? { field: owner.field, value: person } : undefined;
    const made = operation.startsWith('bulkWrite ')
      ? operation.slice('bulkWrite '.length)
      : operation;
    if (filter !== undefined && isOpened(collection, made, filter, own)) {
      return;
    }
    const who = person ? 'person' : 'nobody';
    const report = say(collection, operation, why, who, site ?? capture(), refuses);
    if (report && refuses) {
      logger.error(sentence('refused', report), LINE);
      const seen = watched.getStore();
      if (seen) {
        seen.refused = true;
      }
      refusal = new OwnerRefusedError(collection, operation, report.place);
    }
  } catch (error) {
    if (refuses) {
      throw error;
    }
    logger.debug(`[owner] could not report a query: ${(error as Error).message}`, LINE);
  }
  if (refusal) {
    throw refusal;
  }
}

/** A query that reads, changes or removes what `filter` picks. */
export function reportFilter(
  collection: string,
  operation: string,
  filter: unknown,
  site?: Error,
): void {
  if (isOwnerReportOn()) {
    judge(collection, operation, (field) => filterOwners(filter, field), site, filter);
  }
}

/** Where the `create` or `insertMany` that is running was called, for the documents it makes. */
export function currentCallSite(): Error | undefined {
  return callSite.getStore();
}

/** A record being inserted. */
export function reportRecord(
  collection: string,
  operation: string,
  record: unknown,
  site?: Error,
): void {
  if (!isOwnerReportOn()) {
    return;
  }
  judge(
    collection,
    operation,
    (field) => {
      const value = field
        .split('.')
        .reduce<unknown>((at, key) => (at as Record<string, unknown> | undefined)?.[key], record);
      return documentOwners(value);
    },
    site,
  );
}

/** The owner the record an upsert inserts would get: what the update sets, else the one value the filter picks by. */
function insertedOwners(filter: unknown, update: unknown, field: string): unknown[] | undefined {
  const written = (update ?? {}) as Record<string, Record<string, unknown> | undefined>;
  const set = written.$setOnInsert?.[field] ?? written.$set?.[field] ?? written[field];
  if (set !== undefined) {
    return documentOwners(set);
  }
  const picked = filterOwners(filter, field);
  return picked?.length === 1 ? picked : undefined;
}

/** An update or a replacement that inserts when it matches nothing. An update written as a pipeline is not read. */
export function reportUpsert(
  collection: string,
  operation: string,
  filter: unknown,
  update: unknown,
  site?: Error,
): void {
  if (isOwnerReportOn() && !Array.isArray(update)) {
    judge(
      collection,
      `${operation} upsert`,
      (field) => insertedOwners(filter, update, field),
      site,
    );
  }
}

/** A query of a model, from the plugin's middleware: the call site was kept when the query was built. */
export function reportQuery(query: mongoose.Query<unknown, unknown>): void {
  if (!isOwnerReportOn()) {
    return;
  }
  const kept = (query as { [SITE]?: Error })[SITE];
  const { op } = query as unknown as { op: string };
  const collection = collectionOf(query.model);
  reportFilter(collection, op, query.getFilter(), kept);
  if (query.getOptions().upsert) {
    reportUpsert(collection, op, query.getFilter(), query.getUpdate(), kept);
  }
}

/** What the `$match` stages a pipeline starts with pick together. */
export function leadingMatch(pipeline: readonly object[]): unknown {
  const matches: unknown[] = [];
  for (const stage of pipeline as readonly { $match?: unknown }[]) {
    if (!stage.$match) {
      break;
    }
    matches.push(stage.$match);
  }
  return matches.length > 1 ? { $and: matches } : matches[0];
}

/** An aggregation of a model: what its leading `$match` stages pick. */
export function reportAggregate(aggregate: mongoose.Aggregate<unknown>): void {
  if (!isOwnerReportOn()) {
    return;
  }
  const model = (aggregate as unknown as { _model: mongoose.Model<unknown> })._model;
  const kept = (aggregate as { [SITE]?: Error })[SITE];
  reportFilter(collectionOf(model), 'aggregate', leadingMatch(aggregate.pipeline()), kept);
}

/** A `save()`: a new record is inserted; a loaded one is judged by the owner it holds, when it was read with it. */
export function reportSave(saved: object): void {
  if (!isOwnerReportOn()) {
    return;
  }
  const document = saved as mongoose.Document;
  judge(
    collectionOf(document as unknown as { collection: mongoose.Collection }),
    document.isNew ? 'insert' : 'save',
    (field) => {
      const value: unknown = document.get(field);
      if (!document.isNew && value === undefined && !document.isSelected(field)) {
        return [tenantStorage.getStore()?.userId];
      }
      return documentOwners(value);
    },
    (document as { [SITE]?: Error })[SITE] ?? callSite.getStore(),
    /* A record its grant opened to be changed is saved as it is updated. */
    document.isNew ? undefined : { _id: document.get('_id') },
  );
}

const QUERY_CALLS = [
  'find',
  'findOne',
  'distinct',
  'countDocuments',
  'findOneAndUpdate',
  'findOneAndDelete',
  'findOneAndReplace',
  'updateOne',
  'updateMany',
  'replaceOne',
  'deleteOne',
  'deleteMany',
];

type Call = (this: unknown, ...args: unknown[]) => unknown;

function wrap(
  object: object,
  name: string,
  around: (self: unknown, run: () => unknown) => unknown,
) {
  const methods = object as Record<string, Call>;
  const original = methods[name];
  methods[name] = function (this: unknown, ...args: unknown[]) {
    return around(this, () => original.apply(this, args));
  };
}

const WRAPPED = Symbol.for('vera:ownerSites');

/**
 * Keeps where each call was made. A query runs after its caller has left the stack, so a site taken in the middleware would name
 * only mongoose. Wraps mongoose's own methods, once, and only while the report is on.
 */
export function keepOwnerCallSites(): void {
  if (!isOwnerReportOn() || (mongoose as { [WRAPPED]?: boolean })[WRAPPED]) {
    return;
  }
  (mongoose as { [WRAPPED]?: boolean })[WRAPPED] = true;

  for (const name of QUERY_CALLS) {
    wrap(mongoose.Query.prototype, name, (self, run) => {
      const query = self as { model?: mongoose.Model<unknown>; [SITE]?: Error };
      if (query.model && ownerOf(collectionOf(query.model))) {
        query[SITE] ??= capture();
      }
      return run();
    });
  }
  wrap(mongoose.Model.prototype, 'save', (self, run) => {
    (self as { [SITE]?: Error })[SITE] = capture();
    return run();
  });
  wrap(mongoose.Model, 'aggregate', (_self, run) => {
    const aggregate = run() as { [SITE]?: Error };
    aggregate[SITE] = capture();
    return aggregate;
  });
  for (const name of ['create', 'insertMany']) {
    wrap(mongoose.Model, name, (_self, run) => callSite.run(capture(), run));
  }
}
