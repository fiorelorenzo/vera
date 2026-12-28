/**
 * TENANT-ONLY. Never goes upstream: see docs/develop/identity.md ("Keeping tenants apart").
 *
 * The one tenant a head serves, for the work no signed-in account stands behind: a request before sign-in, startup, a timed
 * job, a query on a native collection. It comes from the installation's own settings (`VERA_TENANT_ID`, rendered from the
 * tenant file), never from a request. A signed-in request is in its account's tenant (`tenantContextMiddleware`), whatever
 * this says.
 */
import { runAsSystem, tenantStorage, SYSTEM_TENANT_ID, isReservedTenantId } from './tenantContext';
import { isTenantIsolationStrict, resolveTenantScope, tenantFilter } from '~/tenant/policy';
import { guardPass } from '~/tenant/door';
import { leadingMatch, reportFilter, reportRecord, reportUpsert } from '~/tenant/ownerReport';
import type {
  Filter,
  Document,
  WithoutId,
  Collection,
  FindOptions,
  UpdateFilter,
  UpdateOptions,
  ReplaceOptions,
  AggregateOptions,
  CountDocumentsOptions,
  OptionalUnlessRequiredId,
} from 'mongodb';

/** The installation's tenant while isolation is strict; undefined without either, where nothing here changes a thing. */
export function installationTenantId(): string | undefined {
  if (!isTenantIsolationStrict()) {
    return undefined;
  }
  const tenantId = process.env.VERA_TENANT_ID?.trim();
  if (!tenantId || tenantId === SYSTEM_TENANT_ID || isReservedTenantId(tenantId)) {
    return undefined;
  }
  return tenantId;
}

/**
 * The tenant a digest or a binding holds: none for the installation's own, as before isolation, so what was hashed or
 * bound then still answers; another tenant's is itself. A plain stored field is compared as it is, and the stamp fills it.
 */
export function digestTenant(tenantId: string | null | undefined): string | undefined {
  return tenantId && tenantId !== installationTenantId() ? tenantId : undefined;
}

/**
 * Runs `fn` in the tenant of the record or account it works on, the installation's when that one says none. With neither, `fn`
 * runs where it is. `fn` must be `async` and await its queries inside, or the context is lost.
 */
export function runInTenant<T>(
  tenantId: string | undefined | null,
  fn: () => Promise<T>,
): Promise<T> {
  const id = tenantId || installationTenantId();
  if (!id) {
    return fn();
  }
  return tenantStorage.run({ ...tenantStorage.getStore(), tenantId: id }, fn);
}

/** Runs the installation's own work (startup seeding) in its tenant; across tenants where it has none, as before. */
export function runAsInstallation<T>(fn: () => Promise<T>): Promise<T> {
  return installationTenantId() ? runInTenant(undefined, fn) : runAsSystem(fn);
}

/**
 * What a query on a native collection adds to its filter, and an insert to its document, to stay in the tenant: the isolation
 * plugin's rule for what the plugin never sees. In strict mode it throws with no tenant context, and adds nothing for the system.
 */
export function tenantMatch(operation: string): { tenantId?: string } {
  return tenantFilter(resolveTenantScope(operation)) ?? {};
}

/** The calls of a native collection the tenant rule is written for. */
export type TenantCollection<T extends Document = Document> = Pick<
  Collection<T>,
  | 'find'
  | 'findOne'
  | 'distinct'
  | 'countDocuments'
  | 'aggregate'
  | 'insertOne'
  | 'insertMany'
  | 'updateOne'
  | 'updateMany'
  | 'replaceOne'
  | 'deleteOne'
  | 'deleteMany'
>;

/**
 * A native collection that stays in the tenant of the context, as the isolation plugin keeps a model: every filter, inserted
 * document and replacement carries it, an aggregation starts with it, and in strict mode a call with no tenant context throws. Only the
 * calls of `TenantCollection` exist, so one the rule was never written for fails instead of reading every tenant.
 */
export function tenantCollection<T extends Document = Document>(
  collection: Collection<T>,
): TenantCollection<T> {
  const match = () => {
    /* A pass reads through the models, which can judge what a query names. */
    guardPass(collection.collectionName, 'native');
    return tenantMatch(`A query of ${collection.collectionName}`);
  };
  const { collectionName } = collection;
  const scoped = (operation: string, filter?: Filter<T>) => {
    const tenant = match();
    reportFilter(collectionName, operation, filter);
    return { ...filter, ...tenant } as Filter<T>;
  };
  const inserted = (operation: string, doc: object) => reportRecord(collectionName, operation, doc);
  const upserted = (
    operation: string,
    filter: object,
    update: object,
    options?: { upsert?: boolean },
  ) => options?.upsert && reportUpsert(collectionName, operation, filter, update);
  const calls = {
    find: (filter?: Filter<T>, options?: FindOptions) =>
      collection.find(scoped('find', filter), options),
    findOne: (filter?: Filter<T>, options?: FindOptions) =>
      collection.findOne(scoped('findOne', filter), options),
    distinct: (key: string, filter?: Filter<T>) =>
      collection.distinct(key, scoped('distinct', filter)),
    countDocuments: (filter?: Filter<T>, options?: CountDocumentsOptions) =>
      collection.countDocuments(scoped('countDocuments', filter), options),
    aggregate: (pipeline: Document[], options?: AggregateOptions) => {
      const tenant = match();
      reportFilter(collectionName, 'aggregate', leadingMatch(pipeline));
      return collection.aggregate(
        tenant.tenantId ? [{ $match: tenant }, ...pipeline] : pipeline,
        options,
      );
    },
    insertOne: (doc: OptionalUnlessRequiredId<T>) => {
      const tenant = match();
      inserted('insertOne', doc);
      return collection.insertOne({ ...doc, ...tenant });
    },
    insertMany: (docs: OptionalUnlessRequiredId<T>[]) => {
      const tenant = match();
      docs.forEach((doc) => inserted('insertMany', doc));
      return collection.insertMany(docs.map((doc) => ({ ...doc, ...tenant })));
    },
    updateOne: (filter: Filter<T>, update: UpdateFilter<T>, options?: UpdateOptions) => {
      upserted('updateOne', filter, update, options);
      return collection.updateOne(scoped('updateOne', filter), update, options);
    },
    updateMany: (filter: Filter<T>, update: UpdateFilter<T>, options?: UpdateOptions) => {
      upserted('updateMany', filter, update, options);
      return collection.updateMany(scoped('updateMany', filter), update, options);
    },
    replaceOne: (filter: Filter<T>, replacement: WithoutId<T>, options?: ReplaceOptions) => {
      upserted('replaceOne', filter, replacement, options);
      return collection.replaceOne(
        scoped('replaceOne', filter),
        { ...replacement, ...match() },
        options,
      );
    },
    deleteOne: (filter: Filter<T>) => collection.deleteOne(scoped('deleteOne', filter)),
    deleteMany: (filter: Filter<T>) => collection.deleteMany(scoped('deleteMany', filter)),
  };
  return calls as unknown as TenantCollection<T>;
}
