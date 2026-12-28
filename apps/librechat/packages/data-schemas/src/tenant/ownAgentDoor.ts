/**
 * TENANT-ONLY. Never goes upstream: see docs/develop/head/new-chat.md ("Agents of a person's own").
 *
 * The one door to the agent documents of people's own (`agent_own_`). Every query of the agent model goes through it, so a
 * reader or a route added later is closed without knowing of it:
 *
 *  - such a document is found only by its author asking as themselves: to anyone else, an administrator and the sync account
 *    included, and to work nobody is asking for, it is not there, as an id that does not exist;
 *  - it is written and removed only inside `writingOwnAgents`, so no route of the head writes it, its author's included;
 *  - `closeOwnAgents` closes them to the rest of a request a program makes (a program key);
 *  - the installation's erasure, export and maintenance see and write all of them.
 */
import { Types } from 'mongoose';
import type { Schema, Query, Aggregate } from 'mongoose';
import type { InstallationReason } from './door';
import { tenantStorage } from '~/config/tenantContext';

export const OWN_AGENT_PREFIX = 'agent_own_';
const OWN_ID = new RegExp(`^${OWN_AGENT_PREFIX}`);
const OBJECT_ID = /^[a-f\d]{24}$/i;
/** The work of the installation that is not held to an author. */
const WHOLE: Partial<Record<InstallationReason, true>> = {
  erasure: true,
  export: true,
  maintenance: true,
};

export class OwnAgentDoorError extends Error {
  constructor() {
    super('An agent of a person’s own is written only by the service that keeps its record');
    this.name = 'OwnAgentDoorError';
  }
}

/** Whose own documents the operation running now may touch: everyone's, one person's, or nobody's. */
function holder(write: boolean): 'all' | string | null {
  const { installation, userId, ownAgents } = tenantStorage.getStore() ?? {};
  if (installation && WHOLE[installation]) {
    return 'all';
  }
  if (ownAgents === 'closed' || (write && ownAgents !== 'write')) {
    return null;
  }
  return userId && OBJECT_ID.test(userId) ? userId : null;
}

/** What a filter is narrowed by, or null where it is not narrowed. */
function conditionFor(write: boolean): Record<string, unknown> | null {
  const who = holder(write);
  if (who === 'all') {
    return null;
  }
  const others = { id: { $not: OWN_ID } };
  return who === null ? others : { $or: [others, { author: new Types.ObjectId(who) }] };
}

function narrow(query: Query<unknown, unknown>, write: boolean): void {
  const condition = conditionFor(write);
  if (!condition) {
    return;
  }
  const filter = query.getFilter();
  query.setQuery({ ...filter, $and: [...(filter.$and ?? []), condition] });
}

/** Refuses to store `document` unless its id is nobody's own or the writer is its author's. */
function guard(id: unknown, author: unknown): void {
  if (typeof id !== 'string' || !id.startsWith(OWN_AGENT_PREFIX)) {
    return;
  }
  const who = holder(true);
  if (who !== 'all' && who !== String(author)) {
    throw new OwnAgentDoorError();
  }
}

const READS = ['find', 'findOne', 'distinct', 'countDocuments'] as const;
const WRITES = [
  'findOneAndUpdate',
  'findOneAndDelete',
  'findOneAndReplace',
  'updateOne',
  'updateMany',
  'replaceOne',
  'deleteOne',
  'deleteMany',
] as const;

const APPLIED = Symbol.for('librechat:ownAgentDoor');

/** Puts the agent schema behind the door. Apply after tenant isolation. */
export function applyOwnAgentDoor(schema: Schema): void {
  const s = schema as Schema & { [APPLIED]?: boolean };
  if (s[APPLIED]) {
    return;
  }
  s[APPLIED] = true;
  for (const operation of READS) {
    schema.pre(operation, function (this: Query<unknown, unknown>) {
      narrow(this, false);
    });
  }
  for (const operation of WRITES) {
    schema.pre(operation, function (this: Query<unknown, unknown>) {
      narrow(this, true);
    });
  }
  schema.pre('aggregate', function (this: Aggregate<unknown>) {
    const condition = conditionFor(false);
    if (condition) {
      this.pipeline().unshift({ $match: condition });
    }
  });
  schema.pre('save', function () {
    guard(this.get('id'), this.get('author'));
  });
  schema.pre('insertMany', function (next, docs) {
    try {
      for (const doc of Array.isArray(docs) ? docs : [docs]) {
        guard(doc.id, doc.author);
      }
    } catch (error) {
      return next(error as Error);
    }
    next();
  });
}

/** Runs `work` as the one writer of `userId`'s own agent documents. */
export function writingOwnAgents<T>(userId: string, work: () => PromiseLike<T> | T): Promise<T> {
  return tenantStorage.run(
    { ...tenantStorage.getStore(), userId, ownAgents: 'write', installation: undefined },
    async () => await work(),
  );
}

/** Closes every own agent to the rest of this request. */
export function closeOwnAgents(): void {
  const context = tenantStorage.getStore();
  if (context) {
    context.ownAgents = 'closed';
  }
}
