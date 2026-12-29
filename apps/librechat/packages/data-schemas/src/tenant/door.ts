/**
 * TENANT-ONLY. Never goes upstream: see docs/develop/identity.md ("One door to another person's record").
 *
 * The one door to what somebody else owns. The caller checks the grant; the door then makes a pass for that record alone and what
 * the record brings with it (`SHARED_KINDS`), never for its owner's other records. `readThrough` runs a read that may ask for
 * nothing else. `leaveOpen` keeps the record open for the rest of the request, for a run that reads the person's own things too:
 * the rule that filters by owner asks `isOpened` about each query. Work of the installation that reads people's records with no
 * grant names itself instead (`installationWork`).
 */
import { PermissionBits } from 'librechat-data-provider';
import { SYSTEM_TENANT_ID, tenantStorage } from '~/config/tenantContext';

/** Why the installation reads or writes records that are not the asking person's. A closed list. */
export const INSTALLATION_REASONS = [
  'sign-in', // who is asking, before the request has a person
  'grant-check', // whether somebody may open a record
  'grant-change', // what a removed grant leaves behind
  'inbound', // whose an event from outside is, found by an id from outside
  'timed-job', // a job of a timer or a queue
  'installation-record', // what the installation keeps for everybody
  'maintenance', // start-up, migrations, indexes, recovery commands
  'operator-script', // a command the operator runs by hand: what it names, never a person's own agents
  'metrics', // counts with no record in them
  'erasure',
  'export',
  'admin-usage',
  'guest-list',
  'invitation-list',
  'directory', // names and addresses of people, which pickers and member lists read with no grant
  'administration', // an administrator's work on accounts, after the capability check
] as const;
export type InstallationReason = (typeof INSTALLATION_REASONS)[number];

type Plain = Record<string, unknown>;
/** By field, the values a query may name. */
type Table = Record<string, Set<string>>;

interface Kind {
  /** The collection of the record itself, the only one a pass may write. */
  readonly record: string;
  /** What a grant to change the record changes besides it; whatever else it brings is only ever read. */
  readonly changes?: readonly string[];
  /** The fields of the record a query may name it by. */
  readonly named: readonly string[];
  /** The fields of the record a read may update on the way (`readThrough`): its bookkeeping, nothing a person wrote. */
  readonly writable?: readonly string[];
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
  | 'codeEnvironment'
  | 'assistant';

export const SHARED_KINDS: Record<SharedKind, Kind> = {
  chat: {
    record: 'sharedlinks',
    named: ['_id', 'shareId'],
    /* Who opened it, and the files it holds, listed on the first view of a link from before. */
    writable: ['seenBy', 'fileSnapshots'],
    brings: {
      conversations: { conversationId: (link) => link.conversationId },
      messages: { conversationId: (link) => link.conversationId },
      /* The files its messages hold: said as they are read (`bringToPass`). */
      files: { file_id: () => undefined },
    },
  },
  /* A member's chats and files in a shared project are their own: it brings none of its owner's. They write who opened it.
     It brings what its instructions said before, which whoever may change the project adds to and prunes. */
  project: {
    record: 'chatprojects',
    named: ['_id'],
    writable: ['seenBy'],
    changes: ['veraprojectversions'],
    brings: { veraprojectversions: { projectId: (project) => project._id } },
  },
  /* Its avatar is a field of the record. */
  agent: {
    record: 'agents',
    named: ['_id', 'id'],
    changes: ['actions'],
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
    changes: ['skillfiles'],
    brings: { skillfiles: { skillId: (skill) => skill._id } },
  },
  file: { record: 'files', named: ['_id', 'file_id'], brings: {} },
  promptGroup: {
    record: 'promptgroups',
    named: ['_id'],
    changes: ['prompts'],
    /* A route that names a prompt hands its group in with it (`canAccessPromptViaGroup`). */
    brings: {
      prompts: {
        groupId: (group) => group._id,
        _id: (group) => (group.prompt as Plain | undefined)?._id,
      },
    },
  },
  mcpServer: { record: 'mcpservers', named: ['_id', 'serverName'], brings: {} },
  codeEnvironment: { record: 'codeenvironments', named: ['_id'], brings: {} },
  /* Shared by the endpoint's configuration, not by a grant of the access list. */
  assistant: {
    record: 'assistants',
    named: ['_id', 'assistant_id'],
    changes: ['actions'],
    brings: { actions: { assistant_id: (assistant) => assistant.assistant_id } },
  },
};

/** A record a grant left open to a request, for the person it was checked for, to read or also to change. */
export interface Opened {
  readonly pass: Pass;
  readonly viewer: string;
  /** The permission bits that were checked. */
  readonly permission: number;
}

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

/** A check that asked to edit or delete lets the record be changed too; one that asked to see it never does. */
const CHANGES = PermissionBits.EDIT | PermissionBits.DELETE;

/** Keeps the pass's record open for the rest of this request, to the person asking. */
export function leaveOpen(pass: Pass, permission: number = PermissionBits.VIEW): void {
  const context = tenantStorage.getStore();
  if (context?.userId) {
    (context.opened ??= []).push({ pass, viewer: context.userId, permission });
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

/** Whether a grant checked for `userId` is the one asking's: what somebody else's grants name opens nothing to them. */
function isAsking(userId: unknown): boolean {
  const asking = tenantStorage.getStore()?.userId;
  return userId === undefined || (asking !== undefined && asking === idOf(userId));
}

/**
 * What a grant check calls once it has said yes, with the permission bits it asked for: the record stays open to the request. A
 * check for somebody else than the person asking opens nothing.
 */
export function openGranted(
  resourceType: string,
  record: object,
  permission: number,
  userId?: unknown,
): void {
  const kind = KIND_OF[resourceType];
  if (kind && isAsking(userId)) {
    /* A grant on the remote agent is a grant to use it: the agent's record is not changed by it. */
    const bits = resourceType === 'remoteAgent' ? permission & PermissionBits.VIEW : permission;
    leaveOpen(passOf(kind, record), bits);
  }
}

/** The same for a check that answers with a list: each listed record stays open to the request. */
export function openListed(
  resourceType: string,
  userId: unknown,
  ids: readonly unknown[],
  permission: number,
): void {
  const kind = KIND_OF[resourceType];
  /* An empty list is kept too: the read that asks for none of them matches nothing. */
  if (!kind || userId === undefined || !isAsking(userId)) {
    return;
  }
  const pass = passOf(kind, {});
  add(pass.reads[SHARED_KINDS[kind].record]._id, ids);
  leaveOpen(pass, permission);
}

/** Runs work over one person's records as that person, so that whatever else it reaches is judged as theirs would be. */
export function runAsPerson<T>(userId: string, work: () => PromiseLike<T> | T): Promise<T> {
  const context = tenantStorage.getStore();
  return tenantStorage.run(
    { ...context, userId, installation: undefined, reading: undefined, opened: undefined },
    async () => await work(),
  );
}

/**
 * Opens the record that brings what was just read: a request that was let at `child` of `name` by its own id learns from it
 * whose record it is part of, and what it was let to do there.
 */
export function openParent(name: string, child: unknown, parent: unknown): void {
  for (const { pass } of tenantStorage.getStore()?.opened ?? []) {
    if (pass.reads[name]?._id?.has(idOf(child))) {
      for (const [collection, table] of Object.entries(pass.reads)) {
        const field = collection === SHARED_KINDS[pass.kind].record ? '_id' : 'groupId';
        add((table[field] ??= new Set()), parent);
      }
    }
  }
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

const WRITES: Record<string, true> = {
  save: true,
  updateOne: true,
  updateMany: true,
  replaceOne: true,
  deleteOne: true,
  deleteMany: true,
  findOneAndUpdate: true,
  findOneAndReplace: true,
  findOneAndDelete: true,
};

const REMOVES: Record<string, true> = { deleteOne: true, deleteMany: true, findOneAndDelete: true };

/** Whether the bits checked allow this operation there: the record itself is removed only by a check that asked to delete. */
function allows({ pass, permission }: Opened, collection: string, operation: string): boolean {
  if (!WRITES[operation]) {
    return true;
  }
  const { record, changes }: Kind = SHARED_KINDS[pass.kind];
  if (collection === record) {
    return (permission & (REMOVES[operation] ? PermissionBits.DELETE : CHANGES)) !== 0;
  }
  return changes?.includes(collection) === true && (permission & CHANGES) !== 0;
}

/**
 * Whether a query asks only for records opened to this request, for the person asking now, and by a grant that allows what it
 * does: a write or a delete needs one that was checked to edit or delete. `own` is what a query may name besides: the field of
 * the collection that names its owner, and the person asking.
 */
export function isOpened(
  collection: string,
  operation: string,
  filter: unknown,
  own?: { field: string; value: string },
): boolean {
  const { reading, opened, userId } = tenantStorage.getStore() ?? {};
  const tables: Table[] = [];
  /* A read in progress has had `guardPass` say what it may do: its one write is an update of its own record. */
  if (
    reading?.reads[collection] &&
    (!WRITES[operation] ||
      (operation === 'updateOne' && collection === SHARED_KINDS[reading.kind].record))
  ) {
    tables.push(reading.reads[collection]);
  }
  for (const entry of opened ?? []) {
    const table = entry.pass.reads[collection];
    if (table && entry.viewer === userId && allows(entry, collection, operation)) {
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

/** Whether an update touches only these fields, the timestamps mongoose adds aside. */
function touchesOnly(update: unknown, fields: readonly string[]): boolean {
  if (update == null || typeof update !== 'object' || Array.isArray(update)) {
    return false;
  }
  return Object.entries(update).every(([key, value]) => {
    /* A rename writes the name it is given as a value: no bookkeeping needs one. */
    if (key === '$rename') {
      return false;
    }
    const paths = key.startsWith('$') ? Object.keys(value ?? {}) : [key];
    return paths.every((path) => {
      const [field] = path.split('.');
      return field === 'updatedAt' || field === 'createdAt' || fields.includes(field);
    });
  });
}

/**
 * Inside `readThrough`, refuses whatever does not name the pass's record or what it brings, and any write but an update of the
 * record's own bookkeeping (`writable`), never one that would insert. A call with no filter to judge (`save`, an insert, a
 * pipeline, a native collection) is refused with them.
 */
export function guardPass(
  collection: string,
  operation: string,
  filter?: unknown,
  change?: { update?: unknown; upsert?: boolean },
): void {
  const pass = tenantStorage.getStore()?.reading;
  if (!pass) {
    return;
  }
  const { record, writable }: Kind = SHARED_KINDS[pass.kind];
  const table = pass.reads[collection];
  const mayDo =
    !WRITES[operation] ||
    (operation === 'updateOne' &&
      collection === record &&
      !change?.upsert &&
      writable !== undefined &&
      touchesOnly(change?.update, writable));
  if (!table || !mayDo || !within(filter, [table])) {
    throw new PassError(
      `${operation} on ${collection} reaches past the ${pass.kind} this pass opens`,
    );
  }
}

/**
 * The condition that keeps a query made by a record's own key to the records of the person asking. Spread it into the filter:
 * `{ id, ...askingOwner() }`. Empty in work of the installation and where nobody is signed in. Work done for somebody else than
 * the person of the request runs as them (`runAsPerson`), or it finds nothing.
 */
export function askingOwner(field = 'user'): Record<string, string> {
  const { userId, installation, tenantId } = tenantStorage.getStore() ?? {};
  return userId && !installation && tenantId !== SYSTEM_TENANT_ID ? { [field]: userId } : {};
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
