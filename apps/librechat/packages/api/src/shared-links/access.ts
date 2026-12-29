import { ResourceType, PermissionBits, PrincipalType } from 'librechat-data-provider';
import {
  passOf,
  openListed,
  getTenantId,
  runAsSystem,
  tenantStorage,
  createMethods,
  installationWork,
  newsSince,
} from '@librechat/data-schemas';
import type { NewsGrant } from '@librechat/data-schemas';
import type { IUser, ShareMethods, Pass } from '@librechat/data-schemas';
import type { Request, Response, NextFunction } from 'express';
import type { ShareContentPreflight } from './protection';
import { AccessControlService } from '~/acl/accessControlService';
import { isContentFilterError } from '~/middleware/contentFilter';
import { autoMigrateLegacyLink } from './service';
import { isEnabled } from '~/utils';

interface SharedLinkAccessRequest extends Request {
  shareResourceId?: string;
  shareTenantId?: string;
  shareConversationId?: string;
  shareOwnerId?: string;
  /** TENANT-ONLY: what the grant found here opens: this link and what it brings, for `readThrough`. */
  sharePass?: Pass;
}

export interface SharedLinkAccessDeps {
  mongoose: typeof import('mongoose');
  aclService?: AccessControlService;
  findActiveSharedLink?: ShareMethods['findActiveSharedLink'];
  /**
   * Product patch: whether the link's owner may still have it served, asked for every view and answered under the share's own tenant. A link whose
   * owner's access ended, or whose owner no longer holds the grant to share, answers 404 as a link that does not exist. Omitted: always served.
   */
  isOwnerServing?: (ownerId: string | undefined) => Promise<boolean>;
  /**
   * Product patch: whether a public grant on a link of this owner still counts (the installation's switch and the owner's own
   * right to share publicly, asked at every view). When it does not, only the direct grants open the link.
   */
  honoursPublicGrant?: (ownerId: string | undefined) => Promise<boolean>;
}

function isAutoMigrateEnabled(): boolean {
  // Fallback for legacy rows missed by the explicit shared-link permissions migration.
  const val = process.env.SHARED_LINKS_AUTO_MIGRATE;
  return val === undefined || isEnabled(val);
}

/** How many of the chats shared with a person are listed, the newest first. */
export const SHARED_WITH_ME_LIMIT = 200;

/** Of a link's owner, what its reader is shown. */
export interface SharedLinkOwner {
  _id?: unknown;
  name?: string;
  username?: string;
  avatar?: string;
}

/** One chat shared with a person: enough for a row, and nothing of the chat beside its title. */
export interface SharedWithMeChat {
  shareId: string;
  /** The link's own id, which its grants name: what a member takes out of a team. */
  linkId: string;
  title: string;
  sharedBy: { name: string; avatar?: string };
  /** The later of the copy's last update and of the grant that reaches this person. */
  sharedAt: Date;
  /** Opened since the copy was last updated. */
  seen: boolean;
}

export interface SharedWithMeDeps<TOwner extends SharedLinkOwner> {
  mongoose: typeof import('mongoose');
  aclService?: AccessControlService;
  /** Every owner in one read, with what `isOwnerServing` judges and `name`, `username` and `avatar`. */
  findOwners: (ownerIds: string[]) => Promise<TOwner[]>;
  /** Product patch: the view's own question about the owner, answered from the account already read. Omitted: always served. */
  isOwnerServing?: (ownerId: string, owner: TOwner | null) => Promise<boolean>;
}

/** A name to show a reader, never an address: an account with no name of its own is often named by one. */
const shownName = (owner: SharedLinkOwner | undefined): string =>
  [owner?.name, owner?.username].find((value) => value?.trim() && !value.includes('@'))?.trim() ??
  '';

/** Whether the person has the latest copy behind them: opened since, or there before they joined. */
function hasSeen(at: Date | undefined, floor: number, updated: number): boolean {
  const last = Math.max(at?.getTime() ?? 0, floor);
  return last > 0 && last >= updated;
}

/** The rows whose title the view's content policy would serve. */
async function servableTitles(
  chats: SharedWithMeChat[],
  preflight: ShareContentPreflight,
): Promise<SharedWithMeChat[]> {
  const allowed = await Promise.all(
    chats.map(async ({ title, shareId }) => {
      try {
        await preflight({ title, messages: [], shareId });
        return true;
      } catch (error) {
        if (isContentFilterError(error)) {
          return false;
        }
        throw error;
      }
    }),
  );
  return chats.filter((_, index) => allowed[index]);
}

/**
 * Product patch: the view's rule for every link at once, for the list of what was shared with a person. Only grants to them, by name,
 * role or group, never a public one; the link open, somebody else's and its owner still served; a title the content policy refuses
 * (`preflight`, the view's own) leaves its row out. A constant number of reads however many links there are, all under the tenant of
 * the caller's context.
 */
export function createSharedWithMeLister<TOwner extends SharedLinkOwner>(
  deps: SharedWithMeDeps<TOwner>,
) {
  const { mongoose: mg } = deps;
  const aclService = deps.aclService ?? new AccessControlService(mg);
  const methods = createMethods(mg);

  return async function listSharedWithMe(
    viewer: IUser,
    preflight?: ShareContentPreflight,
  ): Promise<SharedWithMeChat[]> {
    const userId = viewer.id ?? viewer._id?.toString();
    if (!userId) {
      return [];
    }
    const principals = (await aclService.getUserPrincipals({ userId, role: viewer.role })).filter(
      (principal) => principal.principalType !== PrincipalType.PUBLIC,
    );
    const granted = await aclService.findAccessibleResourcesForPrincipals({
      principalsList: principals,
      resourceType: ResourceType.SHARED_LINK,
      requiredPermissions: PermissionBits.VIEW,
    });
    if (granted.length === 0) {
      return [];
    }
    /* TENANT-ONLY: the links their grants name, open to this request. */
    openListed(ResourceType.SHARED_LINK, userId, granted, PermissionBits.VIEW);

    const open = await methods.findOpenSharedLinksAmong(granted, userId);
    /** As the view: a link from before grants is not served where nothing moves it to them. */
    const current = isAutoMigrateEnabled() ? open : open.filter((link) => !('isPublic' in link));
    if (current.length === 0) {
      return [];
    }

    const ownerIds = [...new Set(current.flatMap((link) => (link.user ? [link.user] : [])))];
    const found = await deps.findOwners(ownerIds.filter((id) => mg.isValidObjectId(id)));
    const owners = new Map(found.map((owner) => [String(owner._id), owner]));
    const served = new Set<string>();
    await Promise.all(
      ownerIds.map(async (id) => {
        if (!deps.isOwnerServing || (await deps.isOwnerServing(id, owners.get(id) ?? null))) {
          served.add(id);
        }
      }),
    );
    const links = current.filter((link) => link.shareId && link.user && served.has(link.user));
    if (links.length === 0) {
      return [];
    }

    const grants = (await methods.aggregateAclEntries([
      {
        $match: {
          $or: principals,
          resourceType: ResourceType.SHARED_LINK,
          resourceId: { $in: links.map((link) => new mg.Types.ObjectId(link._id)) },
        },
      },
      {
        $group: {
          _id: '$resourceId',
          grantedAt: { $max: '$grantedAt' },
          given: {
            $push: {
              principalType: '$principalType',
              principalId: '$principalId',
              createdAt: '$createdAt',
            },
          },
        },
      },
    ])) as { _id: unknown; grantedAt?: Date; given: Array<NewsGrant & { createdAt?: Date }> }[];
    const grantedAt = new Map(grants.map((grant) => [String(grant._id), grant.grantedAt]));
    /* Read only where a role or a team reaches the person: a link that names them is always news. */
    const since = grants.some((grant) =>
      grant.given.some((each) => each.principalType !== PrincipalType.USER),
    )
      ? await newsSince(mg, userId)
      : null;
    /* A link every grant of which was there before the person joined counts as opened that day. */
    const floors = new Map(
      grants.map(({ _id, given }) => {
        const news =
          since == null || given.some((each) => (each.createdAt?.getTime() ?? 0) >= since(each));
        return [String(_id), news || since == null ? 0 : Math.max(...given.map(since))];
      }),
    );

    const chats = links
      .map((link) => {
        const owner = owners.get(link.user as string);
        const updated = link.updatedAt?.getTime() ?? 0;
        return {
          shareId: link.shareId as string,
          linkId: String(link._id),
          title: link.title ?? '',
          sharedBy: {
            name: shownName(owner),
            ...(owner?.avatar ? { avatar: owner.avatar } : {}),
          },
          sharedAt: new Date(Math.max(updated, grantedAt.get(link._id)?.getTime() ?? 0)),
          seen: hasSeen(link.seenAt, floors.get(link._id) ?? 0, updated),
        };
      })
      .sort((a, b) => b.sharedAt.getTime() - a.sharedAt.getTime())
      .slice(0, SHARED_WITH_ME_LIMIT);
    return preflight ? servableTitles(chats, preflight) : chats;
  };
}

export function createSharedLinkAccessMiddleware(deps: SharedLinkAccessDeps) {
  const { mongoose: mg } = deps;
  const aclService = deps.aclService ?? new AccessControlService(mg);
  const findActiveSharedLink = deps.findActiveSharedLink ?? createMethods(mg).findActiveSharedLink;

  async function hasPublicViewPermission(resourceId: string): Promise<boolean> {
    return aclService.hasPublicAccess({
      resourceType: ResourceType.SHARED_LINK,
      resourceId,
    });
  }

  return async function canAccessSharedLink(
    req: Request,
    res: Response,
    next: NextFunction,
  ): Promise<void> {
    const { shareId } = req.params;
    if (!shareId) {
      res.status(400).json({ message: 'Missing shareId' });
      return;
    }

    const viewerTenantId = getTenantId();
    const findShare = () => findActiveSharedLink(shareId);
    // Resolve by the (globally unique, secret) shareId under the viewer's tenant
    // first, then fall back to a system-wide lookup so a share owned by another
    // tenant — e.g. a public link opened by an authenticated user from a
    // different tenant — still resolves. Access remains gated by the ACL check
    // below, which runs under the share's own tenant, so this only broadens the
    // lookup, never the authorization.
    let rawShare = viewerTenantId
      ? await installationWork('grant-check', findShare)
      : await runAsSystem(findShare);
    if (!rawShare && viewerTenantId) {
      rawShare = await runAsSystem(findShare);
    }

    if (!rawShare) {
      res.status(404).json({ message: 'Shared link not found' });
      return;
    }

    const resourceId = rawShare._id?.toString();
    if (!resourceId) {
      res.status(404).json({ message: 'Shared link not found' });
      return;
    }

    const continueRequest = (): void => {
      const sharedRequest = req as SharedLinkAccessRequest;
      sharedRequest.shareResourceId = resourceId;
      sharedRequest.shareTenantId = rawShare.tenantId;
      sharedRequest.shareConversationId = rawShare.conversationId;
      sharedRequest.shareOwnerId = rawShare.user;
      sharedRequest.sharePass = passOf('chat', { ...rawShare, shareId });
      next();
    };

    const user = req.user as IUser | undefined;

    const runWithTenant = async (fn: () => Promise<void>): Promise<void> => {
      if (rawShare.tenantId) {
        return tenantStorage.run({ tenantId: rawShare.tenantId }, fn);
      }
      return runAsSystem(fn);
    };

    /** Why the viewer may not have it, or undefined where the grant opens it. */
    const refusal = async (): Promise<[number, string] | undefined> => {
      const notFound: [number, string] = [404, 'Shared link not found'];
      if (deps.isOwnerServing && !(await deps.isOwnerServing(rawShare.user))) {
        return notFound;
      }

      const isLegacy = 'isPublic' in rawShare;

      if (isLegacy) {
        if (!isAutoMigrateEnabled()) {
          return [403, 'Legacy shared link requires migration'];
        }
        await autoMigrateLegacyLink(rawShare);
      }

      const publicGranted = await hasPublicViewPermission(resourceId);
      const honoured =
        !publicGranted ||
        deps.honoursPublicGrant == null ||
        (await deps.honoursPublicGrant(rawShare.user));
      const signedOut: [number, string] = [401, 'Authentication required'];

      if (publicGranted && honoured) {
        return isEnabled(process.env.ALLOW_SHARED_LINKS_PUBLIC) || user ? undefined : signedOut;
      }

      if (!user) {
        return signedOut;
      }

      const userId = user.id ?? user._id?.toString();
      if (!userId) {
        return notFound;
      }

      const hasAccess = await aclService.checkPermission({
        userId,
        // Trust the viewer's role only for a same-tenant view, comparing the share
        // tenant to the user's own tenantId (the ALS context is absent on cookie-auth
        // file requests). null suppresses the ROLE principal for cross-tenant views.
        role: rawShare.tenantId === user.tenantId ? user.role : null,
        resourceType: ResourceType.SHARED_LINK,
        resourceId,
        requiredPermission: PermissionBits.VIEW,
        directOnly: !honoured,
      });

      // Product patch: a signed-in person with no grant gets what a link that never existed gets, so a link's existence is not
      // learned by guessing ids (upstream answers 403 here).
      return hasAccess ? undefined : notFound;
    };

    await runWithTenant(async () => {
      const refused = await installationWork('grant-check', refusal);
      if (refused) {
        const [status, message] = refused;
        res.status(status).json({ message });
        return;
      }
      continueRequest();
    });
  };
}
