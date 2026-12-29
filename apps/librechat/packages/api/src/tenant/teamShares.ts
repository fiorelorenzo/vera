/**
 * TENANT-ONLY. Never goes upstream: see docs/develop/identity.md ("Teams as a principal").
 *
 * The one writer of a grant to a team: a project (to read or to edit) or a shared chat (to read). Every door that gives something to a
 * team, or takes it back, goes through here. Who may:
 *
 * - **give**: the thing's owner who holds `sharing`, into an open made team where one of their roles has `content.add`, or into the
 *   installation's own team, which any account of the installation may;
 * - **take back**: the thing's owner, or somebody whose role in that made team has `content.take`.
 *
 * Membership is read at the write, never taken from the page that offered the team. With `features.teams` off everything is refused but
 * the owner taking their own thing back: a grant left from when teams were on would open again with them.
 * Both are audited as every other change of who reads something is (`acl.granted`, `acl.revoked`).
 */
import { Types } from 'mongoose';
import { logger, installationWork, writingTeamGrant } from '@librechat/data-schemas';
import {
  ResourceType,
  PrincipalType,
  AccessRoleIds,
  isOutsiderRole,
} from 'librechat-data-provider';
import type { IUser, AllMethods, TeamRecord, TeamMethods } from '@librechat/data-schemas';
import type { RecordAuditEntry } from '~/admin/audit';
import type { PermissionChange } from '~/acl/types';
import type { ServerRequest } from '~/types/http';
import { runAuditedPermissionUpdate } from '~/acl/audit';
import { teamPermissions } from '@librechat/data-schemas';

/** The roles each kind of thing may be given to a team with; a kind with none cannot be given to one. */
const LEVELS: Partial<Record<ResourceType, readonly AccessRoleIds[]>> = {
  [ResourceType.PROJECT]: [AccessRoleIds.PROJECT_VIEWER, AccessRoleIds.PROJECT_EDITOR],
  [ResourceType.SHARED_LINK]: [AccessRoleIds.SHARED_LINK_VIEWER],
};

export class TeamShareError extends Error {
  constructor(
    readonly statusCode: number,
    readonly code: string,
  ) {
    super(code);
    this.name = 'TeamShareError';
  }
}

export interface TeamSharesDeps
  extends Pick<TeamMethods, 'findTeam' | 'findMembership' | 'findMembershipsOfUser'>,
    Pick<
      AllMethods,
      | 'findRoleByIdentifier'
      | 'findEntriesByPrincipalsAndResource'
      | 'grantPermission'
      | 'deleteAclEntries'
      | 'getChatProject'
      | 'findSharedLinkById'
      | 'giveProjectToTeam'
      | 'projectTeam'
      | 'findEntriesByResource'
    > {
  /** Takes the project out of the team that owns it, to whom it came from where they may have it, else to `takerId`. */
  takeProjectFromTeam: (projectId: string, teamId: string, takerId: string) => Promise<void>;
  /** The name of who a taken-out project goes back to, were `takerId` to take it now. */
  returnsTo: (projectId: string, teamId: string, takerId: string) => Promise<string>;
  teamsOn: (user: IUser) => boolean;
  /** Whether the account holds `sharing`. */
  maySharing: (user: IUser) => boolean;
  homeName: (user: IUser) => string;
  /** A project that was ever shared passes on when its owner is erased, so a grant is noted. */
  noteSharedProject: (projectId: string) => Promise<unknown>;
  recordAuditEntry: RecordAuditEntry;
}

/** One change: `req.user` is who asks. */
export interface TeamShare {
  req: ServerRequest;
  resourceType: ResourceType;
  resourceId: string;
  teamId: string;
}

export interface TeamGrantShare extends TeamShare {
  accessRoleId: AccessRoleIds;
}

export interface TeamShares {
  /** Throws where `grantToTeam` would refuse, writing nothing: for a request with several changes. */
  checkGrant: (share: TeamGrantShare) => Promise<void>;
  /**
   * Writes the grants of one request, each to its team, then hands a project over once: to the first made team newly given
   * it, after every grant, since its giver stops being its owner there.
   */
  grantToTeams: (shares: TeamGrantShare[]) => Promise<Array<{ id: string; name: string }>>;
  /** Throws where `removeFromTeam` would refuse, writing nothing. */
  checkRemoval: (share: TeamShare) => Promise<void>;
  /**
   * Finishes a give that stopped after its grant: the project becomes the made team's that holds it, the asker being its
   * owner, in that team and the one who gave it. Nothing where there is none to finish.
   */
  finishGive: (share: TeamShare) => Promise<void>;
  removeFromTeam: (share: TeamShare) => Promise<void>;
  /**
   * The made teams the thing was given to where the asker may take things out: what a member's page offers them. Nothing about any
   * other team, and nothing at all to somebody in none.
   */
  takeableFrom: (
    req: ServerRequest,
    resourceType: ResourceType,
    resourceId: string,
  ) => Promise<Array<{ id: string; name: string; returnsTo?: string }>>;
}

const refuse = (status: number, code: string): never => {
  throw new TeamShareError(status, code);
};
const notFound = () => refuse(404, 'not_found');
const isId = (value: unknown): value is string =>
  typeof value === 'string' && /^[0-9a-f]{24}$/i.test(value);

export function createTeamShares(deps: TeamSharesDeps): TeamShares {
  const actorOf = (req: ServerRequest) => {
    const user = req.user as IUser;
    return { user, userId: String(user._id ?? user.id) };
  };

  /** What every change asks first: a kind a team takes, ids that are ids. */
  function asked({ req, resourceType, resourceId, teamId }: TeamShare) {
    const actor = actorOf(req);
    const levels = LEVELS[resourceType];
    if (levels == null) {
      return refuse(400, 'team_not_for_this');
    }
    if (!isId(resourceId) || !isId(teamId)) {
      return notFound();
    }
    return { ...actor, levels };
  }

  /* An id in capitals names the same record, and the guard compares what is stored. */
  const canonical = <T extends TeamShare>(share: T): T => ({
    ...share,
    resourceId: isId(share.resourceId) ? share.resourceId.toLowerCase() : share.resourceId,
    teamId: isId(share.teamId) ? share.teamId.toLowerCase() : share.teamId,
  });

  /**
   * The project becomes the team's, then what let it is read again: a team closed, a giver removed or the grant taken back
   * while this ran undoes it, as taking it out would.
   */
  async function handOver(share: TeamShare, userId: string) {
    const { resourceId, teamId } = share;
    if (!(await deps.giveProjectToTeam(resourceId, teamId))) {
      return;
    }
    const [team, membership, entry] = await Promise.all([
      deps.findTeam(teamId),
      deps.findMembership(teamId, userId),
      entryOf(share),
    ]);
    if (team != null && membership != null && entry != null) {
      return;
    }
    await takeBack(share, userId);
    return refuse(409, 'team_changed');
  }

  async function isOwner(userId: string, resourceType: ResourceType, resourceId: string) {
    if (resourceType === ResourceType.PROJECT) {
      const project = await deps.getChatProject(userId, resourceId);
      /* `access` says a project is one shared with them. */
      return project != null && project.access == null;
    }
    const link = await installationWork('grant-check', () => deps.findSharedLinkById(resourceId));
    return link?.user != null && String(link.user) === userId;
  }

  /** Whether one of the roles `userId` holds in the made team allows it; null where they are not in it. */
  async function allows(
    team: TeamRecord,
    userId: string,
    permission: 'content.add' | 'content.take',
  ) {
    const membership = await deps.findMembership(String(team._id), userId);
    return membership == null
      ? null
      : teamPermissions(team.roles, membership.roles).includes(permission);
  }

  /** The team the actor may give this thing to, with the permission bits' role. */
  async function givable(share: TeamGrantShare) {
    const { user, userId, levels } = asked(share);
    if (!deps.teamsOn(user)) {
      return notFound();
    }
    if (!levels.includes(share.accessRoleId)) {
      return refuse(400, 'team_level');
    }
    if (!(await isOwner(userId, share.resourceType, share.resourceId))) {
      return notFound();
    }
    if (!deps.maySharing(user)) {
      return refuse(403, 'sharing');
    }
    const team = await deps.findTeam(share.teamId);
    if (team == null) {
      return notFound();
    }
    if (team.kind === 'home') {
      /* It has no memberships: the accounts of the installation are in it. */
      if (isOutsiderRole(user.role)) {
        return notFound();
      }
    } else {
      const may = await allows(team, userId, 'content.add');
      if (may == null) {
        return notFound();
      }
      if (!may) {
        return refuse(403, 'content.add');
      }
    }
    return { user, userId, team };
  }

  /** Whether the actor may take this thing back from the team. */
  async function takeable(share: TeamShare) {
    const { user, userId } = asked(share);
    /* A guest or a person account never ends up with a project that was not theirs, managing its team or not. */
    if (share.resourceType === ResourceType.PROJECT && isOutsiderRole(user.role)) {
      const record = await deps.projectTeam(share.resourceId);
      if (record != null && record.user !== userId) {
        return notFound();
      }
    }
    if (await isOwner(userId, share.resourceType, share.resourceId)) {
      return { user, userId };
    }
    /* Not theirs: a member who may take things out, of a team the thing was given to. Anybody else learns nothing. */
    if (!deps.teamsOn(user)) {
      return notFound();
    }
    const team = await deps.findTeam(share.teamId);
    if (team == null || team.kind !== 'made') {
      return notFound();
    }
    const may = await allows(team, userId, 'content.take');
    if (may == null || (await entryOf(share)) == null) {
      return notFound();
    }
    if (!may) {
      return refuse(403, 'content.take');
    }
    return { user, userId };
  }

  const principalOf = (teamId: string) => ({
    principalType: PrincipalType.TEAM,
    /* `principalId` takes any type, so nothing casts it. */
    principalId: new Types.ObjectId(teamId),
  });

  async function entryOf({ resourceType, resourceId, teamId }: TeamShare) {
    const [entry] = await deps.findEntriesByPrincipalsAndResource(
      [principalOf(teamId)],
      resourceType,
      new Types.ObjectId(resourceId),
    );
    return entry ?? null;
  }

  /** The change, recorded before it is written, as every other change of an access list. */
  async function audited(
    share: TeamShare,
    changes: PermissionChange[],
    write: () => Promise<unknown>,
  ) {
    await runAuditedPermissionUpdate({
      req: share.req,
      resourceType: share.resourceType,
      resourceId: share.resourceId,
      deps: { recordAuditEntry: deps.recordAuditEntry, logger },
      update: async (beforeWrite, afterWrite) => {
        await beforeWrite({ aclChanges: changes, insightsChanges: [] });
        await write();
        await afterWrite();
      },
    });
  }

  const snapshot = (entry: { permBits?: number; roleId?: unknown } | null) =>
    entry == null ? null : { permBits: entry.permBits ?? 0, roleId: String(entry.roleId ?? '') };

  /**
   * The team's grant goes, recorded. Out of the team that owns it a project loses every other grant too, so each one is
   * recorded with the team's own.
   */
  async function takeBack(share: TeamShare, userId: string) {
    const { resourceType, resourceId, teamId } = share;
    const previous = snapshot(await entryOf(share));
    const owning =
      resourceType === ResourceType.PROJECT &&
      (await deps.projectTeam(resourceId))?.teamId === teamId;
    const dropped = owning
      ? (await deps.findEntriesByResource(resourceType, new Types.ObjectId(resourceId))).filter(
          (entry) => String(entry.principalId) !== teamId,
        )
      : [];
    const removed = (
      type: PrincipalType,
      id: string | null,
      held: PermissionChange['previous'],
    ): PermissionChange => ({
      action: 'removed',
      principal: { type, id },
      previous: held,
      written: null,
    });
    await audited(
      share,
      [
        /* A give that undoes itself may find the team's row gone already. */
        ...(previous == null ? [] : [removed(PrincipalType.TEAM, teamId, previous)]),
        ...dropped.map((entry) =>
          removed(
            entry.principalType as PrincipalType,
            entry.principalId == null ? null : String(entry.principalId),
            snapshot(entry),
          ),
        ),
      ],
      async () => {
        /*
         * The one path by which the owning team's row goes: the record stops being the team's first, while the row
         * still says who may ask again if this stops half way.
         */
        if (owning) {
          await deps.takeProjectFromTeam(resourceId, teamId, userId);
        }
        await deps.deleteAclEntries({
          ...principalOf(teamId),
          resourceType,
          resourceId: new Types.ObjectId(resourceId),
        });
      },
    );
  }

  /** One grant of one request. `takes` where the team is one a project becomes the own of. */
  async function write(share: TeamGrantShare) {
    const { user, userId, team } = await givable(share);
    const { req, resourceType, resourceId, teamId, accessRoleId } = share;
    const role = (await deps.findRoleByIdentifier(accessRoleId)) ?? notFound();
    const previous = snapshot(await entryOf(share));
    /* LOR-2071 asks here, before the write, where what is being given came from and whether it may go to this team: every door passes this point. */
    await audited(
      { req, resourceType, resourceId, teamId },
      [
        {
          action: 'assigned',
          principal: { type: PrincipalType.TEAM, id: teamId },
          previous,
          written: { permBits: role.permBits, roleId: String(role._id) },
        },
      ],
      () =>
        writingTeamGrant({ teamId, resourceType, resourceId }, () =>
          deps.grantPermission(
            PrincipalType.TEAM,
            teamId,
            resourceType,
            resourceId,
            role.permBits,
            userId,
            undefined,
            role._id,
            undefined,
            true,
          ),
        ),
    );
    const project = resourceType === ResourceType.PROJECT;
    if (project) {
      await deps.noteSharedProject(resourceId);
    }
    return {
      share,
      userId,
      fresh: previous == null,
      takes: project && team.kind === 'made',
      team: { id: teamId, name: team.kind === 'home' ? deps.homeName(user) : (team.name ?? '') },
    };
  }

  return {
    async takeableFrom(req, resourceType, resourceId) {
      const { user, userId } = actorOf(req);
      if (!deps.teamsOn(user) || LEVELS[resourceType] == null || !isId(resourceId)) {
        return [];
      }
      /* What `takeable` would refuse them is not offered. */
      if (resourceType === ResourceType.PROJECT && isOutsiderRole(user.role)) {
        return [];
      }
      const found = await Promise.all(
        (await deps.findMembershipsOfUser(userId)).map(async (membership) => {
          const teamId = String(membership.teamId);
          const team = await deps.findTeam(teamId);
          if (
            team == null ||
            !teamPermissions(team.roles, membership.roles).includes('content.take') ||
            (await entryOf({ req, resourceType, resourceId: resourceId.toLowerCase(), teamId })) ==
              null
          ) {
            return null;
          }
          const owning =
            resourceType === ResourceType.PROJECT &&
            (await deps.projectTeam(resourceId))?.teamId === teamId;
          return {
            id: teamId,
            name: team.name ?? '',
            ...(owning ? { returnsTo: await deps.returnsTo(resourceId, teamId, userId) } : {}),
          };
        }),
      );
      return found.filter((team) => team != null);
    },

    async checkGrant(share) {
      await givable(canonical(share));
    },

    async grantToTeams(asGiven) {
      const written = [];
      for (const share of asGiven) {
        written.push(await write(canonical(share)));
      }
      /* The installation's own team owns nothing. */
      const made = written.filter((each) => each.takes);
      const owner = made.find((each) => each.fresh) ?? made[0];
      if (owner != null) {
        await handOver(owner.share, owner.userId);
      }
      return written.map((each) => each.team);
    },

    async checkRemoval(share) {
      await takeable(canonical(share));
    },

    async finishGive(asGiven) {
      const share = canonical(asGiven);
      const { user, userId } = asked(share);
      if (!deps.teamsOn(user)) {
        return;
      }
      const [team, membership, record, entry] = await Promise.all([
        deps.findTeam(share.teamId),
        deps.findMembership(share.teamId, userId),
        deps.projectTeam(share.resourceId),
        entryOf(share),
      ]);
      if (
        team?.kind === 'made' &&
        membership != null &&
        record?.teamId === null &&
        record.user === userId &&
        /* A take-out that stopped before the grant went left it naming nobody (`methods/teamProjects.ts`). */
        String(entry?.grantedBy) === userId
      ) {
        await handOver(share, userId);
      }
    },

    async removeFromTeam(asGiven) {
      const share = canonical(asGiven);
      const { userId } = await takeable(share);
      if ((await entryOf(share)) != null) {
        await takeBack(share, userId);
      }
    },
  };
}
