/**
 * TENANT-ONLY. Never goes upstream: see docs/develop/identity.md ("One door to another person's record").
 *
 * The one door to what somebody else owns. The caller checks the grant; the door then makes a pass for that record alone and what
 * the record brings with it (`SHARED_KINDS`), never for its owner's other records. `readThrough` runs a read that may ask for
 * nothing else. `leaveOpen` keeps the record open for the rest of the request, for a run that reads the person's own things too:
 * the rule that filters by owner asks `isOpened` about each query. Work of the installation that reads people's records with no
 * grant names itself instead (`installationWork`).
 */
import { tenantStorage } from '~/config/tenantContext';

/** Why the installation reads or writes records that are not the asking person's. A closed list. */
export const INSTALLATION_REASONS = [
  'sign-in', // who is asking, before the request has a person
  'grant-check', // whether somebody may open a record
  'grant-change', // what a removed grant leaves behind
  'inbound', // whose an event from outside is, found by an id from outside
  'timed-job', // a job of a timer or a queue
  'installation-record', // what the installation keeps for everybody
  'maintenance', // start-up, migrations, indexes, recovery commands
  'metrics', // counts with no record in them
  'erasure',
  'export',
  'admin-usage',
  'guest-list',
  'invitation-list',
] as const;
export type InstallationReason = (typeof INSTALLATION_REASONS)[number];

type Plain = Record<string, unknown>;
/** By field, the values a query may name. */
type Table = Record<string, Set<string>>;

interface Kind {
  /** The collection of the record itself, the only one a pass may write. */
  readonly record: string;
  /** The fields of the record a query may name it by. */
  readonly named: readonly string[];
  /** What comes with it: by collection and field, the values that tie a record there to this one. */
  readonly brings: Readonly<Record<string, Readonly<Record<string, (record: Plain) => unknown>>>>;
}

type ToolResources = Record<string, { file_ids?: string[] } | undefined>;

export type SharedKind =
  | 'chat'
  | 'project'
  | 'agent'
  | 'skill'
  | 'file'
  | 'promptGroup'
  | 'mcpServer'
  | 'codeEnvironment';

export const SHARED_KINDS: Record<SharedKind, Kind> = {
  chat: {
    record: 'sharedlinks',
    named: ['_id', 'shareId'],
    brings: {
      conversations: { conversationId: (link) => link.conversationId },
      messages: { conversationId: (link) => link.conversationId },
      /* The files its messages hold: said as they are read (`bringToPass`). */
      files: { file_id: () => undefined },
    },
  },
  /* A member's chats and files in a shared project are their own: it brings none of its owner's. */
  project: { record: 'chatprojects', named: ['_id'], brings: {} },
  /* Its avatar is a field of the record. */
  agent: {
    record: 'agents',
    named: ['_id', 'id'],
    brings: {
      actions: { agent_id: (agent) => agent.id },
      files: {
        file_id: (agent) =>
          Object.values((agent.tool_resources ?? {}) as ToolResources).flatMap(
            (resource) => resource?.file_ids ?? [],
          ),
      },
    },
  },
  skill: {
    record: 'skills',
    named: ['_id'],
    brings: { skillfiles: { skillId: (skill) => skill._id } },
  },
  file: { record: 'files', named: ['_id', 'file_id'], brings: {} },
  promptGroup: {
    record: 'promptgroups',
    named: ['_id'],
    brings: { prompts: { groupId: (group) => group._id } },
  },
  mcpServer: { record: 'mcpservers', named: ['_id', 'serverName'], brings: {} },
  codeEnvironment: { record: 'codeenvironments', named: ['_id'], brings: {} },
};

export interface Pass {
  readonly kind: SharedKind;
  /** Whose the record is, where the record handed in says. */
  readonly ownerId?: string;
  /** By collection, what a query there may name. */
  readonly reads: Readonly<Record<string, Table>>;
}

export class PassError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'PassError';
  }
}

/** An ObjectId, a string, or a document handed in as its id. */
function idOf(value: unknown): string {
  return String(typeof value === 'object' && value && '_id' in value ? value._id : value);
}

function add(set: Set<string>, value: unknown): void {
  if (Array.isArray(value)) {
    value.forEach((each) => add(set, each));
  } else if (value != null && value !== '') {
    set.add(idOf(value));
  }
}

/** The pass for one record the caller has found its grant for. */
export function passOf(kind: SharedKind, record: object): Pass {
  const { record: kept, named, brings } = SHARED_KINDS[kind];
  const fields = record as Plain;
  const own: Table = {};
  for (const field of named) {
    own[field] = new Set();
    add(own[field], fields[field]);
  }
  const reads: Record<string, Table> = { [kept]: own };
  for (const [brought, ties] of Object.entries(brings)) {
    const table: Table = (reads[brought] = {});
    for (const [field, of] of Object.entries(ties)) {
      table[field] = new Set();
      add(table[field], of(fields));
    }
  }
  const owner = fields.author ?? fields.user ?? fields.createdBy;
  return { kind, ownerId: owner == null ? undefined : idOf(owner), reads };
}

/** Runs a read that may ask for the pass's record and what it brings, and for nothing else. */
export function readThrough<T>(pass: Pass, read: () => PromiseLike<T> | T): Promise<T> {
  if (!pass) {
    throw new PassError('readThrough was given no pass to read through');
  }
  return tenantStorage.run(
    { ...tenantStorage.getStore(), reading: pass },
    async () => await read(),
  );
}

/** Keeps the pass's record open for the rest of this request. */
export function leaveOpen(pass: Pass): void {
  const context = tenantStorage.getStore();
  if (context) {
    (context.opened ??= []).push(pass);
  }
}

/** The kind a grant's resource type opens. */
const KIND_OF: Record<string, SharedKind> = {
  agent: 'agent',
  remoteAgent: 'agent',
  skill: 'skill',
  project: 'project',
  promptGroup: 'promptGroup',
  mcpServer: 'mcpServer',
  codeEnvironment: 'codeEnvironment',
  sharedLink: 'chat',
};

/** What a grant check calls once it has said yes: the record stays open to the request. */
export function openGranted(resourceType: string, record: object): void {
  const kind = KIND_OF[resourceType];
  if (kind) {
    leaveOpen(passOf(kind, record));
  }
}

/**
 * What a grant check that answers with a list calls: each listed record stays open to the request. Only for a list of the person
 * asking: what somebody else's grants name opens nothing to them.
 */
export function openListed(resourceType: string, userId: unknown, ids: readonly unknown[]): void {
  const kind = KIND_OF[resourceType];
  const asking = tenantStorage.getStore()?.userId;
  if (!kind || ids.length === 0 || !asking || asking !== idOf(userId)) {
    return;
  }
  const pass = passOf(kind, {});
  add(pass.reads[SHARED_KINDS[kind].record]._id, ids);
  leaveOpen(pass);
}

/** Adds to the pass being read through what its record turned out to hold, where its kind brings that. */
export function bringToPass(name: string, field: string, values: Iterable<unknown>): void {
  const set = tenantStorage.getStore()?.reading?.reads[name]?.[field];
  if (set) {
    for (const value of values) {
      add(set, value);
    }
  }
}

function isValue(value: unknown): boolean {
  if (value == null || value === '') {
    return false;
  }
  return typeof value !== 'object' || 'toHexString' in value || '_id' in value;
}

/** The values a condition restricts its field to; undefined when it restricts it to none (`$ne`, `$exists`, `null`). */
function valuesOf(condition: unknown): unknown[] | undefined {
  if (isValue(condition)) {
    return [condition];
  }
  if (condition == null || typeof condition !== 'object') {
    return undefined;
  }
  if ('$eq' in condition && isValue(condition.$eq)) {
    return [condition.$eq];
  }
  return '$in' in condition && Array.isArray(condition.$in) && condition.$in.every(isValue)
    ? condition.$in
    : undefined;
}

/** Whether a filter can only match what the tables name: by a field of its own or of an `$and` branch, or in every `$or` branch. */
function within(filter: unknown, tables: readonly Table[]): boolean {
  if (filter == null || typeof filter !== 'object') {
    return false;
  }
  for (const [field, condition] of Object.entries(filter)) {
    const values = valuesOf(condition);
    if (values?.every((value) => tables.some((table) => table[field]?.has(idOf(value))))) {
      return true;
    }
  }
  if ('$and' in filter && Array.isArray(filter.$and)) {
    if (filter.$and.some((branch) => within(branch, tables))) {
      return true;
    }
  }
  if (!('$or' in filter) || !Array.isArray(filter.$or) || filter.$or.length === 0) {
    return false;
  }
  return filter.$or.every((branch) => within(branch, tables));
}

/**
 * Whether a query asks only for records opened to this request. `own` is what a query may name besides: the field of the
 * collection that names its owner, and the person asking.
 */
export function isOpened(
  collection: string,
  filter: unknown,
  own?: { field: string; value: string },
): boolean {
  const { reading, opened = [] } = tenantStorage.getStore() ?? {};
  const tables: Table[] = [];
  for (const pass of reading ? [reading, ...opened] : opened) {
    const table = pass.reads[collection];
    if (table) {
      tables.push(table);
    }
  }
  if (tables.length === 0) {
    return false;
  }
  if (own) {
    tables.push({ [own.field]: new Set([own.value]) });
  }
  return within(filter, tables);
}

const WRITES: Record<string, true> = {
  updateOne: true,
  updateMany: true,
  replaceOne: true,
  deleteOne: true,
  deleteMany: true,
  findOneAndUpdate: true,
  findOneAndReplace: true,
  findOneAndDelete: true,
};

/**
 * Inside `readThrough`, refuses whatever does not name the pass's record or what it brings, and any write but an update of the
 * record itself. A call with no filter to judge (`save`, an insert, a pipeline, a native collection) is refused with them.
 */
export function guardPass(collection: string, operation: string, filter?: unknown): void {
  const pass = tenantStorage.getStore()?.reading;
  if (!pass) {
    return;
  }
  const table = pass.reads[collection];
  const mayWrite =
    !WRITES[operation] ||
    (operation === 'updateOne' && collection === SHARED_KINDS[pass.kind].record);
  if (!table || !mayWrite || !within(filter, [table])) {
    throw new PassError(
      `${operation} on ${collection} reaches past the ${pass.kind} this pass opens`,
    );
  }
}

/** Runs the installation's own work over people's records, in the same tenant, under the name of why. */
export function installationWork<T>(
  reason: InstallationReason,
  work: () => PromiseLike<T> | T,
): Promise<T> {
  return tenantStorage.run(
    { ...tenantStorage.getStore(), installation: reason },
    async () => await work(),
  );
}
