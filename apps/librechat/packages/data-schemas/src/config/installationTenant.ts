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
  const match = () => tenantMatch(`A query of ${collection.collectionName}`);
  const scoped = (filter?: Filter<T>) => ({ ...filter, ...match() }) as Filter<T>;
  const calls = {
    find: (filter?: Filter<T>, options?: FindOptions) => collection.find(scoped(filter), options),
    findOne: (filter?: Filter<T>, options?: FindOptions) =>
      collection.findOne(scoped(filter), options),
    distinct: (key: string, filter?: Filter<T>) => collection.distinct(key, scoped(filter)),
    countDocuments: (filter?: Filter<T>, options?: CountDocumentsOptions) =>
      collection.countDocuments(scoped(filter), options),
    aggregate: (pipeline: Document[], options?: AggregateOptions) => {
      const tenant = match();
      return collection.aggregate(
        tenant.tenantId ? [{ $match: tenant }, ...pipeline] : pipeline,
        options,
      );
    },
    insertOne: (doc: OptionalUnlessRequiredId<T>) => collection.insertOne({ ...doc, ...match() }),
    insertMany: (docs: OptionalUnlessRequiredId<T>[]) => {
      const tenant = match();
      return collection.insertMany(docs.map((doc) => ({ ...doc, ...tenant })));
    },
    updateOne: (filter: Filter<T>, update: UpdateFilter<T>, options?: UpdateOptions) =>
      collection.updateOne(scoped(filter), update, options),
    updateMany: (filter: Filter<T>, update: UpdateFilter<T>, options?: UpdateOptions) =>
      collection.updateMany(scoped(filter), update, options),
    replaceOne: (filter: Filter<T>, replacement: WithoutId<T>, options?: ReplaceOptions) =>
      collection.replaceOne(scoped(filter), { ...replacement, ...match() }, options),
    deleteOne: (filter: Filter<T>) => collection.deleteOne(scoped(filter)),
    deleteMany: (filter: Filter<T>) => collection.deleteMany(scoped(filter)),
  };
  return calls as unknown as TenantCollection<T>;
}
