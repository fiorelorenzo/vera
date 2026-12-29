/**
 * TENANT-ONLY. Never goes upstream: see docs/develop/identity.md ("Teams as a principal").
 *
 * The TEAM principal: which teams an account is in now, and where a grant to a team may stand. Read from the live memberships on every
 * call, so joining and leaving count at the next request. The installation's own team has no memberships: an account of the
 * installation is in it, never a guest or a person account. An account whose access ended is in no team, and a closed team gives
 * nothing. With `features.teams` off nothing is read at all.
 */
import { AsyncLocalStorage } from 'node:async_hooks';
import { PrincipalType, ResourceType, isOutsiderRole } from 'librechat-data-provider';
import type { ClientSession, Model, Query, Schema, Types } from 'mongoose';
import type { ITeam, ITeamMembership } from '~/models/team';
import { getTenantId } from '~/config/tenantContext';
import { installationWork } from '~/tenant/door';

/** The fields of an account that say which teams it may be in. */
export const TEAM_ACCOUNT_FIELDS = 'role accessEndedAt guestExpiresAt';

export interface TeamAccount {
  role?: string | null;
  accessEndedAt?: Date | null;
  guestExpiresAt?: Date | null;
}

/** As this head was started: `teams` is in `TENANT_ACCESS` only where the tenant file has `features.teams`. */
let started: { raw?: string; teams: boolean } = { teams: false };
function startedWithTeams(): boolean {
  const raw = process.env.TENANT_ACCESS;
  if (started.raw !== raw) {
    let teams = false;
    try {
      teams = raw ? JSON.parse(raw)?.teams !== undefined : false;
    } catch {
      teams = false;
    }
    started = { raw, teams };
  }
  return started.teams;
}

let teamsSwitch: (tenantId?: string) => boolean = startedWithTeams;

/** The head says whether a tenant has teams by the access it has now (`api/models/index.js`). */
export function setTeamsSwitch(on: (tenantId?: string) => boolean): void {
  teamsSwitch = on;
}

/** Whether the tenant of this call has teams. */
export const teamsHeldOn = (): boolean => teamsSwitch(getTenantId());

/**
 * The part of a filter by `user` that leaves out what a team owns. Nothing with teams off: what a team owns is then its maker's
 * again, as before they gave it, since no team can be asked. A cascade that deletes says `teamId: null` itself, on or off.
 */
export const heldByNoTeam = (): { teamId?: null } => (teamsHeldOn() ? { teamId: null } : {});

/** The ids of the teams `account` (the account `userId` names) is in now: two indexed reads at most. */
export async function teamIdsOf(
  mongoose: typeof import('mongoose'),
  userId: string | Types.ObjectId,
  account: TeamAccount | null | undefined,
  session?: ClientSession,
): Promise<Types.ObjectId[]> {
  if (
    !account ||
    account.accessEndedAt != null ||
    (account.guestExpiresAt != null && account.guestExpiresAt.getTime() <= Date.now())
  ) {
    return [];
  }
  const Membership = mongoose.models.VeraMembership as Model<ITeamMembership>;
  const Team = mongoose.models.VeraTeam as Model<ITeam>;
  /* A grant check may be asked about somebody else than the person asking. */
  return installationWork('grant-check', async () => {
    const memberships = await Membership.find({ userId })
      .select('teamId')
      .session(session ?? null)
      .lean<Array<Pick<ITeamMembership, 'teamId'>>>();
    const outsider = isOutsiderRole(account.role ?? undefined);
    if (outsider && memberships.length === 0) {
      return [];
    }
    const made = { _id: { $in: memberships.map((each) => each.teamId) }, closedAt: null };
    const teams = await Team.find(outsider ? made : { $or: [made, { kind: 'home' }] })
      .select('_id')
      .session(session ?? null)
      .lean<Array<Pick<ITeam, '_id'>>>();
    return teams.map((team) => team._id);
  });
}

/** The only records a team may be granted: every other reader of the grants knows no team. */
const TEAM_KINDS: ReadonlySet<string> = new Set([ResourceType.PROJECT, ResourceType.SHARED_LINK]);

/** One grant of one record to one team. */
export interface TeamGrant {
  teamId: string;
  resourceType: string;
  resourceId: string;
}

const writing = new AsyncLocalStorage<TeamGrant>();

/**
 * Lets `write` write the one grant it names. For the one writer of grants to teams (`packages/api`, `tenant/teamShares.ts`), which
 * checks who gives what to which team, and for the mark a take-out leaves on the row it is about to remove
 * (`methods/teamProjects.ts`): every other write of such a grant is refused.
 */
export function writingTeamGrant<T>(grant: TeamGrant, write: () => PromiseLike<T>): Promise<T> {
  /* Awaited inside: a query runs when it is awaited, not when it is made. */
  return writing.run(grant, async () => await write());
}

type Fields = Record<string, unknown>;

function refuseTeamGrant(written: Fields | null | undefined): void {
  if (written?.principalType !== PrincipalType.TEAM) {
    return;
  }
  const kind = String(written.resourceType);
  if (!TEAM_KINDS.has(kind)) {
    throw new Error(`A team cannot be granted a ${kind}`);
  }
  const grant = writing.getStore();
  if (
    grant == null ||
    grant.resourceType !== kind ||
    grant.teamId !== String(written.principalId) ||
    grant.resourceId !== String(written.resourceId)
  ) {
    throw new Error('A grant to a team is written by its one writer alone');
  }
}

/** What an update leaves a matched or made row saying: the filter's equalities, then what it sets. */
function refuseTeamUpdate(filter: Fields | null | undefined, update: unknown): void {
  for (const stage of (Array.isArray(update) ? update : [update]) as Array<Fields | undefined>) {
    refuseTeamGrant({
      ...filter,
      ...stage,
      ...(stage?.$setOnInsert as Fields | undefined),
      ...(stage?.$set as Fields | undefined),
    });
  }
}

type BulkOperation = {
  insertOne?: { document?: Fields };
  replaceOne?: { filter?: Fields; replacement?: Fields };
  updateOne?: { filter?: Fields; update?: unknown };
  updateMany?: { filter?: Fields; update?: unknown };
};

interface BulkWriteHooks {
  pre: (
    name: 'bulkWrite',
    hook: (next: (error?: Error) => void, operations: BulkOperation[]) => void,
  ) => void;
}

/** Refuses a grant to a team on every write of the access list through the model. Removing one is always allowed. */
export function guardTeamGrants(schema: Schema): void {
  schema.pre('save', function () {
    refuseTeamGrant(this as unknown as Fields);
  });

  schema.pre('insertMany', function (next, documents) {
    try {
      for (const document of Array.isArray(documents) ? documents : [documents]) {
        refuseTeamGrant(document);
      }
      next();
    } catch (error) {
      next(error as Error);
    }
  });

  schema.pre(
    ['updateOne', 'updateMany', 'findOneAndUpdate', 'replaceOne', 'findOneAndReplace'],
    function (this: Query<unknown, unknown>) {
      refuseTeamUpdate(this.getFilter() as Fields, this.getUpdate());
    },
  );

  (schema as unknown as BulkWriteHooks).pre('bulkWrite', function (next, operations) {
    try {
      for (const { insertOne, replaceOne, updateOne, updateMany } of operations) {
        refuseTeamGrant(insertOne?.document);
        if (replaceOne) {
          refuseTeamUpdate(replaceOne.filter, replaceOne.replacement);
        }
        for (const change of [updateOne, updateMany]) {
          if (change) {
            refuseTeamUpdate(change.filter, change.update);
          }
        }
      }
      next();
    } catch (error) {
      next(error as Error);
    }
  });
}
