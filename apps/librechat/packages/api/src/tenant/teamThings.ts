/**
 * TENANT-ONLY. Never goes upstream: see docs/develop/identity.md ("Teams as a principal").
 *
 * What a team was given: the projects and shared chats a grant names it on, for the team's own page. Only what opens to its members
 * now is listed: not a project whose owner's access ended, nor a link that is past its end or whose owner is no longer served.
 * The caller has already judged that the person asking is in the team.
 */
import { PrincipalType, ResourceType, SystemRoles } from 'librechat-data-provider';
import { createMethods, installationWork } from '@librechat/data-schemas';
import type { IAclEntry, IChatProjectDocument, IUser } from '@librechat/data-schemas';
import type { Model, Types } from 'mongoose';
import type { ShareContentPreflight } from '~/shared-links/protection';
import { isContentFilterError } from '~/middleware/contentFilter';

/** One thing a team was given. */
export interface TeamThing {
  kind: 'project' | 'chat';
  /** The record's own id, which its grants name. */
  id: string;
  name: string;
  /** Where it opens in the app; absent for an account that cannot open it. */
  path?: string;
  /** Whose it is, by name; empty for an account with none. */
  from: string;
  /** Whether it is the asker's own. */
  mine: boolean;
  /** A project this team owns: taken out, it stops being the team's. */
  owned?: true;
  /** Of an owned project the asker may take out: the name of who it would go back to, empty where none is known. */
  returnsTo?: string;
  /** Whether the asker may take it from the team. */
  mayTake: boolean;
}

export interface TeamThingsDeps {
  mongoose: typeof import('mongoose');
  /** The view's own question about the owner of a shared chat. */
  isOwnerServing: (ownerId: string, owner: IUser | null) => Promise<boolean>;
  /** The name of who an owned project goes back to, were `takerId` to take it out of the team now. */
  returnsTo: (projectId: string, teamId: string, takerId: string) => Promise<string>;
}

export type ListTeamThings = (
  viewer: { id: string; role?: string },
  teamId: string,
  /** The asker's role in the team lets them take things out, whoever's they are. */
  takes: boolean,
  /** The view's own content policy on a chat's title, as the other lists apply it. */
  preflight?: ShareContentPreflight,
) => Promise<TeamThing[]>;

/** A name to show, never an address: an account with no name of its own is often named by one. */
const shownName = (owner: IUser | undefined): string =>
  [owner?.name, owner?.username].find((value) => value?.trim() && !value.includes('@'))?.trim() ??
  '';

/** Whether the view would serve this title; a failure that is not the policy's refusal fails the read. */
async function served(title: string, shareId: string, preflight?: ShareContentPreflight) {
  try {
    await preflight?.({ title, messages: [], shareId });
    return true;
  } catch (error) {
    if (isContentFilterError(error)) {
      return false;
    }
    throw error;
  }
}

export function createTeamThings({
  mongoose,
  isOwnerServing,
  returnsTo,
}: TeamThingsDeps): ListTeamThings {
  const methods = createMethods(mongoose);

  return (viewer, teamId, takes, preflight) =>
    /* Records of other people, which the team's grant opens to its members: read as the grant check does. */
    installationWork('grant-check', async () => {
      const AclEntry = mongoose.models.AclEntry as Model<IAclEntry>;
      const ChatProject = mongoose.models.ChatProject as Model<IChatProjectDocument>;
      const User = mongoose.models.User as Model<IUser>;
      const entries = await AclEntry.find({
        principalType: PrincipalType.TEAM,
        principalId: new mongoose.Types.ObjectId(teamId),
        resourceType: { $in: [ResourceType.PROJECT, ResourceType.SHARED_LINK] },
      })
        .sort({ createdAt: -1, _id: -1 })
        .select('resourceId resourceType')
        .lean<Array<{ resourceId: Types.ObjectId; resourceType: string }>>();
      const idsOf = (type: string) =>
        entries.filter((entry) => entry.resourceType === type).map((entry) => entry.resourceId);
      const [projects, links] = await Promise.all([
        ChatProject.find({ _id: { $in: idsOf(ResourceType.PROJECT) } })
          .select('name user teamId')
          .lean<
            Array<{ _id: Types.ObjectId; name: string; user: string; teamId?: Types.ObjectId }>
          >(),
        methods.findOpenSharedLinksAmong(idsOf(ResourceType.SHARED_LINK), ''),
      ]);
      const ownerIds = [
        ...new Set([...projects, ...links].map((record) => String(record.user ?? ''))),
      ].filter((id) => mongoose.isValidObjectId(id));
      const owners = new Map(
        (
          await User.find({ _id: { $in: ownerIds } })
            .select('name username email role accessEndedAt guestExpiresAt')
            .lean<IUser[]>()
        ).map((owner) => [String(owner._id), owner]),
      );

      /* A person account opens neither kind and writes no grant; a guest opens a shared chat and nothing else. */
      const person = viewer.role === SystemRoles.PERSON;
      const guest = viewer.role === SystemRoles.GUEST;
      const opens = { project: !person && !guest, chat: !person };
      const things = new Map<string, TeamThing>();
      const add = (
        kind: TeamThing['kind'],
        id: string,
        name: string,
        path: string,
        owner: string,
        /* What a team owns is nobody's by name. */
        mine = owner === viewer.id,
        owned = false,
      ) =>
        things.set(id, {
          ...(owned ? { owned: true as const } : {}),
          kind,
          id,
          name,
          ...(opens[kind] ? { path } : {}),
          from: shownName(owners.get(owner)),
          mine,
          mayTake: !person && !guest && (takes || mine),
        });
      for (const project of projects) {
        const owner = String(project.user);
        const teamOwned = project.teamId != null;
        if (teamOwned || owners.get(owner)?.accessEndedAt == null) {
          const id = String(project._id);
          add(
            'project',
            id,
            project.name,
            `/projects/${id}`,
            owner,
            !teamOwned && owner === viewer.id,
            String(project.teamId) === teamId,
          );
        }
      }
      await Promise.all(
        links.map(async (link) => {
          const owner = String(link.user ?? '');
          if (
            link.shareId &&
            (await isOwnerServing(owner, owners.get(owner) ?? null)) &&
            (await served(link.title ?? '', link.shareId, preflight))
          ) {
            add('chat', link._id, link.title ?? '', `/share/${link.shareId}`, owner);
          }
        }),
      );
      await Promise.all(
        [...things.values()]
          .filter((thing) => thing.owned && thing.mayTake)
          .map(async (thing) => {
            thing.returnsTo = await returnsTo(thing.id, teamId, viewer.id);
          }),
      );
      /* In the order the team was given them, the newest first. */
      return entries.flatMap((entry) => things.get(String(entry.resourceId)) ?? []);
    });
}
