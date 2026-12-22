jest.mock('@librechat/data-schemas', () => ({
  ...jest.requireActual('@librechat/data-schemas'),
  logger: { error: jest.fn(), info: jest.fn(), warn: jest.fn(), debug: jest.fn() },
}));

import mongoose, { Types, Model } from 'mongoose';
import { MongoMemoryServer } from 'mongodb-memory-server';
import { createModels, createMethods, tenantStorage } from '@librechat/data-schemas';
import {
  ResourceType,
  PrincipalType,
  PrincipalModel,
  AccessRoleIds,
  PermissionBits,
} from 'librechat-data-provider';
import type { Request, Response, NextFunction } from 'express';
import type { IAclEntry, ISharedLink } from '@librechat/data-schemas';
import { AccessControlService } from '~/acl/accessControlService';
import { createSharedLinkAccessMiddleware } from './access';
import { deleteSharedLinkWithCleanup } from './service';

let mongoServer: MongoMemoryServer;
let AclEntry: Model<IAclEntry>;
let SharedLink: Model<ISharedLink>;
let aclService: AccessControlService;
let canAccessSharedLink: ReturnType<typeof createSharedLinkAccessMiddleware>;

const userId = new Types.ObjectId();
const mockGetUserPrincipals = jest.fn();

beforeAll(async () => {
  mongoServer = await MongoMemoryServer.create();
  await mongoose.connect(mongoServer.getUri());
  createModels(mongoose);
  const methods = createMethods(mongoose);
  await methods.seedDefaultRoles();
  AclEntry = mongoose.models.AclEntry as Model<IAclEntry>;
  SharedLink = mongoose.models.SharedLink as Model<ISharedLink>;

  aclService = new AccessControlService(mongoose);
  const originalMethods = aclService['_dbMethods'];
  aclService['_dbMethods'] = {
    ...originalMethods,
    getUserPrincipals: mockGetUserPrincipals,
  };

  canAccessSharedLink = createSharedLinkAccessMiddleware({ mongoose, aclService });
});

afterAll(async () => {
  await mongoose.disconnect();
  await mongoServer?.stop();
});

beforeEach(async () => {
  await AclEntry.deleteMany({});
  await SharedLink.deleteMany({});
  mockGetUserPrincipals.mockReset();
  delete process.env.ALLOW_SHARED_LINKS_PUBLIC;
  delete process.env.SHARED_LINKS_AUTO_MIGRATE;
});

function createReq(overrides: Record<string, unknown> = {}): Request {
  return { params: {}, user: undefined, ...overrides } as unknown as Request;
}

function createRes(): Response & { _status: number; _json: unknown } {
  const res = {
    _status: 0,
    _json: null as unknown,
    status(code: number) {
      res._status = code;
      return res;
    },
    json(body: unknown) {
      res._json = body;
      return res;
    },
    end() {
      return res;
    },
  };
  return res as unknown as Response & { _status: number; _json: unknown };
}

async function createTestLink(overrides: Partial<ISharedLink> = {}) {
  return SharedLink.create({
    shareId: `share-${Date.now()}-${Math.random()}`,
    conversationId: 'convo1',
    user: userId.toString(),
    messages: [],
    ...overrides,
  });
}

async function grantPublicViewer(resourceId: Types.ObjectId) {
  await aclService.grantPermission({
    principalType: PrincipalType.PUBLIC,
    principalId: null,
    resourceType: ResourceType.SHARED_LINK,
    resourceId,
    accessRoleId: AccessRoleIds.SHARED_LINK_VIEWER,
    grantedBy: userId,
  });
}

/** The sharer's own owner grant, which a link made through the route always has. */
async function grantOwner(resourceId: Types.ObjectId) {
  await aclService.grantPermission({
    principalType: PrincipalType.USER,
    principalId: userId,
    resourceType: ResourceType.SHARED_LINK,
    resourceId,
    accessRoleId: AccessRoleIds.SHARED_LINK_OWNER,
    grantedBy: userId,
  });
}

async function grantUserViewer(resourceId: Types.ObjectId, uid: Types.ObjectId) {
  await aclService.grantPermission({
    principalType: PrincipalType.USER,
    principalId: uid,
    resourceType: ResourceType.SHARED_LINK,
    resourceId,
    accessRoleId: AccessRoleIds.SHARED_LINK_VIEWER,
    grantedBy: userId,
  });
}

async function grantTenantUserViewer(resourceId: Types.ObjectId, uid: Types.ObjectId) {
  await new AclEntry({
    principalType: PrincipalType.USER,
    principalModel: PrincipalModel.USER,
    principalId: uid,
    resourceType: ResourceType.SHARED_LINK,
    resourceId,
    permBits: PermissionBits.VIEW,
    grantedBy: userId,
  }).save();
}

/**
 * Inserts a ROLE VIEW grant directly (bypassing the role-name lookup, which is
 * tenant-scoped and would miss the globally seeded roles under a tenant context).
 * Inherits the caller's tenant context so the entry is tenant-scoped on save.
 */
async function grantRoleViewer(resourceId: Types.ObjectId, role: string) {
  await new AclEntry({
    principalType: PrincipalType.ROLE,
    principalModel: PrincipalModel.ROLE,
    principalId: role,
    resourceType: ResourceType.SHARED_LINK,
    resourceId,
    permBits: PermissionBits.VIEW,
    grantedBy: userId,
  }).save();
}

/** Mirrors getUserPrincipals: a ROLE principal is only added when a role is supplied. */
function mockPrincipalsWithRole(viewer: Types.ObjectId) {
  mockGetUserPrincipals.mockImplementation(({ role }: { role?: string | null }) =>
    Promise.resolve([
      { principalType: PrincipalType.USER, principalId: viewer },
      ...(role ? [{ principalType: PrincipalType.ROLE, principalId: role }] : []),
    ]),
  );
}

describe('canAccessSharedLink', () => {
  describe('input validation', () => {
    test('returns 400 when shareId is missing', async () => {
      const req = createReq({ params: {} });
      const res = createRes();
      const next = jest.fn();
      await canAccessSharedLink(req, res, next as unknown as NextFunction);
      expect(res._status).toBe(400);
      expect(next).not.toHaveBeenCalled();
    });

    test('returns 404 when share does not exist', async () => {
      const req = createReq({ params: { shareId: 'nonexistent' } });
      const res = createRes();
      const next = jest.fn();
      await canAccessSharedLink(req, res, next as unknown as NextFunction);
      expect(res._status).toBe(404);
      expect(next).not.toHaveBeenCalled();
    });

    test('returns 404 when share is expired but ACL still exists', async () => {
      const link = await createTestLink({ expiredAt: new Date('2020-01-01T00:00:00.000Z') });
      await grantPublicViewer(link._id);
      process.env.ALLOW_SHARED_LINKS_PUBLIC = 'true';

      const req = createReq({ params: { shareId: link.shareId } });
      const res = createRes();
      const next = jest.fn();
      await canAccessSharedLink(req, res, next as unknown as NextFunction);

      expect(res._status).toBe(404);
      expect(next).not.toHaveBeenCalled();
    });
  });

  describe('public links', () => {
    test('calls next() for anonymous access when ALLOW_SHARED_LINKS_PUBLIC is true', async () => {
      const link = await createTestLink();
      await grantPublicViewer(link._id);
      process.env.ALLOW_SHARED_LINKS_PUBLIC = 'true';

      const req = createReq({ params: { shareId: link.shareId } });
      const res = createRes();
      const next = jest.fn();
      await canAccessSharedLink(req, res, next as unknown as NextFunction);

      expect(next).toHaveBeenCalled();
      expect(req).toMatchObject({
        shareResourceId: link._id.toString(),
        shareConversationId: 'convo1',
        shareOwnerId: userId.toString(),
      });
    });

    test('returns 401 for anonymous access when ALLOW_SHARED_LINKS_PUBLIC is not set', async () => {
      const link = await createTestLink();
      await grantPublicViewer(link._id);

      const req = createReq({ params: { shareId: link.shareId } });
      const res = createRes();
      const next = jest.fn();
      await canAccessSharedLink(req, res, next as unknown as NextFunction);

      expect(res._status).toBe(401);
      expect(next).not.toHaveBeenCalled();
    });

    test('calls next() for authenticated access to public link even without ALLOW_SHARED_LINKS_PUBLIC', async () => {
      const link = await createTestLink();
      await grantPublicViewer(link._id);

      const req = createReq({
        params: { shareId: link.shareId },
        user: { id: userId.toString(), _id: userId },
      });
      const res = createRes();
      const next = jest.fn();
      await canAccessSharedLink(req, res, next as unknown as NextFunction);

      expect(next).toHaveBeenCalled();
      expect((req as unknown as Record<string, unknown>).shareResourceId).toBe(link._id.toString());
    });
  });

  describe('private links', () => {
    test('returns 401 for unauthenticated user', async () => {
      const link = await createTestLink();

      const req = createReq({ params: { shareId: link.shareId } });
      const res = createRes();
      const next = jest.fn();
      await canAccessSharedLink(req, res, next as unknown as NextFunction);

      expect(res._status).toBe(401);
      expect(next).not.toHaveBeenCalled();
    });

    test('returns 404, as for a link that does not exist, for an authenticated user without ACL entry', async () => {
      const link = await createTestLink();
      const otherUser = new Types.ObjectId();

      mockGetUserPrincipals.mockResolvedValue([
        { principalType: PrincipalType.USER, principalId: otherUser },
      ]);

      const req = createReq({
        params: { shareId: link.shareId },
        user: { id: otherUser.toString(), _id: otherUser, role: 'USER' },
      });
      const res = createRes();
      const next = jest.fn();
      await canAccessSharedLink(req, res, next as unknown as NextFunction);

      expect(res._status).toBe(404);
      expect(res._json).toEqual({ message: 'Shared link not found' });
      expect(next).not.toHaveBeenCalled();
    });

    test('calls next() for authenticated user with ACL entry', async () => {
      const link = await createTestLink();
      const viewer = new Types.ObjectId();
      await grantUserViewer(link._id, viewer);

      mockGetUserPrincipals.mockResolvedValue([
        { principalType: PrincipalType.USER, principalId: viewer },
      ]);

      const req = createReq({
        params: { shareId: link.shareId },
        user: { id: viewer.toString(), _id: viewer, role: 'USER' },
      });
      const res = createRes();
      const next = jest.fn();
      await canAccessSharedLink(req, res, next as unknown as NextFunction);

      expect(next).toHaveBeenCalled();
      expect((req as unknown as Record<string, unknown>).shareResourceId).toBe(link._id.toString());
    });
  });

  describe('a chat shared with chosen people and roles', () => {
    const sharer = userId.toString();
    const idOf = (link: { shareId?: string }) => link.shareId ?? '';
    const open = async (shareId: string, viewer: Types.ObjectId, role = 'USER') => {
      mockPrincipalsWithRole(viewer);
      const req = createReq({
        params: { shareId },
        user: { id: viewer.toString(), _id: viewer, role },
      });
      const res = createRes();
      const next = jest.fn();
      await canAccessSharedLink(req, res, next as unknown as NextFunction);
      return { status: res._status, json: res._json, opened: next.mock.calls.length === 1 };
    };

    test('opens for the colleague it was shared with and for nobody else, whom it answers as a link that does not exist', async () => {
      const link = await createTestLink();
      const colleague = new Types.ObjectId();
      const stranger = new Types.ObjectId();
      await grantUserViewer(link._id, colleague);

      expect((await open(idOf(link), colleague)).opened).toBe(true);
      const refused = await open(idOf(link), stranger);
      const missing = await (async () => {
        const res = createRes();
        await canAccessSharedLink(
          createReq({
            params: { shareId: 'never-existed' },
            user: { id: stranger.toString(), _id: stranger, role: 'USER' },
          }),
          res,
          jest.fn() as unknown as NextFunction,
        );
        return { status: res._status, json: res._json };
      })();
      expect(refused).toEqual({ ...missing, opened: false });
      expect(refused.status).toBe(404);
    });

    test('opens for everyone who holds a role it was shared with, and for no other role', async () => {
      const link = await createTestLink();
      await grantRoleViewer(link._id, 'sales');

      expect((await open(idOf(link), new Types.ObjectId(), 'sales')).opened).toBe(true);
      const other = await open(idOf(link), new Types.ObjectId(), 'support');
      expect(other.opened).toBe(false);
      expect(other.status).toBe(404);
    });

    test('stops opening the moment the sharing is revoked, whether one grant is taken back or the link is deleted', async () => {
      const link = await createTestLink();
      const colleague = new Types.ObjectId();
      const teammate = new Types.ObjectId();
      await grantUserViewer(link._id, colleague);
      await grantRoleViewer(link._id, 'sales');
      await grantOwner(link._id);

      expect((await open(idOf(link), colleague)).opened).toBe(true);
      expect((await open(idOf(link), teammate, 'sales')).opened).toBe(true);

      await AclEntry.deleteOne({ resourceId: link._id, principalId: colleague });
      expect((await open(idOf(link), colleague)).status).toBe(404);
      expect((await open(idOf(link), teammate, 'sales')).opened).toBe(true);

      await deleteSharedLinkWithCleanup(sharer, idOf(link));
      const after = await open(idOf(link), teammate, 'sales');
      expect(after.opened).toBe(false);
      expect(after.status).toBe(404);
    });

    test('stops serving the links of an owner whose access ended or who no longer holds the grant, and serves them again when it is back', async () => {
      let serving = true;
      const gated = createSharedLinkAccessMiddleware({
        mongoose,
        aclService,
        isOwnerServing: async (ownerId) => ownerId === userId.toString() && serving,
      });
      const link = await createTestLink();
      const colleague = new Types.ObjectId();
      await grantUserViewer(link._id, colleague);
      const view = async () => {
        mockPrincipalsWithRole(colleague);
        const res = createRes();
        const next = jest.fn();
        await gated(
          createReq({
            params: { shareId: idOf(link) },
            user: { id: colleague.toString(), _id: colleague, role: 'USER' },
          }),
          res,
          next as unknown as NextFunction,
        );
        return { status: res._status, opened: next.mock.calls.length === 1 };
      };

      expect(await view()).toMatchObject({ opened: true });
      serving = false;
      expect(await view()).toEqual({ status: 404, opened: false });
      serving = true;
      expect(await view()).toMatchObject({ opened: true });
    });

    test('is never public: with no public grant an anonymous visitor is asked to sign in, and nothing opens for them', async () => {
      const link = await createTestLink();
      await grantUserViewer(link._id, new Types.ObjectId());
      const res = createRes();
      const next = jest.fn();
      await canAccessSharedLink(
        createReq({ params: { shareId: idOf(link) } }),
        res,
        next as unknown as NextFunction,
      );
      expect(res._status).toBe(401);
      expect(next).not.toHaveBeenCalled();
    });
  });

  describe('cross-tenant lookup', () => {
    test('exposes the share tenant after a cross-tenant user grant succeeds', async () => {
      const viewer = new Types.ObjectId();
      const link = await tenantStorage.run({ tenantId: 'tenant-a' }, async () => {
        const tenantLink = await createTestLink();
        await grantTenantUserViewer(tenantLink._id, viewer);
        return tenantLink;
      });
      mockGetUserPrincipals.mockResolvedValue([
        { principalType: PrincipalType.USER, principalId: viewer },
      ]);
      const req = createReq({
        params: { shareId: link.shareId },
        user: { id: viewer.toString(), _id: viewer, role: 'USER', tenantId: 'tenant-b' },
      });
      const res = createRes();
      const next = jest.fn();

      await tenantStorage.run({ tenantId: 'tenant-b' }, () =>
        canAccessSharedLink(req, res, next as unknown as NextFunction),
      );

      expect(next).toHaveBeenCalled();
      expect((req as unknown as Record<string, unknown>).shareTenantId).toBe('tenant-a');
      expect((req as unknown as Record<string, unknown>).shareResourceId).toBe(link._id.toString());
    });

    test('does not let a cross-tenant viewer role satisfy a ROLE ACL from another tenant', async () => {
      // Share owned by tenant-a, granted VIEW to role USER. A tenant-b viewer whose
      // own role is also USER must not inherit that grant: role principals are just
      // name strings, so the middleware suppresses the viewer's role for cross-tenant
      // views. getUserPrincipals is called with role: null, so no ROLE principal is
      // built and the tenant-a ROLE:USER grant never matches → 404.
      const link = await tenantStorage.run({ tenantId: 'tenant-a' }, async () => {
        const tenantLink = await createTestLink();
        await grantRoleViewer(tenantLink._id, 'USER');
        return tenantLink;
      });
      const viewer = new Types.ObjectId();
      mockPrincipalsWithRole(viewer);

      const req = createReq({
        params: { shareId: link.shareId },
        user: { id: viewer.toString(), _id: viewer, role: 'USER', tenantId: 'tenant-b' },
      });
      const res = createRes();
      const next = jest.fn();
      await tenantStorage.run({ tenantId: 'tenant-b' }, () =>
        canAccessSharedLink(req, res, next as unknown as NextFunction),
      );

      expect(next).not.toHaveBeenCalled();
      expect(res._status).toBe(404);
      expect(mockGetUserPrincipals).toHaveBeenCalledWith({
        userId: viewer.toString(),
        role: null,
      });
    });

    test('still honors a ROLE ACL for a same-tenant viewer with that role', async () => {
      // Same-tenant view: the viewer's role is trusted, so the tenant-a ROLE:USER
      // grant matches and access is allowed. Confirms the cross-tenant fix does not
      // break legitimate role-based sharing within a tenant.
      const link = await tenantStorage.run({ tenantId: 'tenant-a' }, async () => {
        const tenantLink = await createTestLink();
        await grantRoleViewer(tenantLink._id, 'USER');
        return tenantLink;
      });
      const viewer = new Types.ObjectId();
      mockPrincipalsWithRole(viewer);

      const req = createReq({
        params: { shareId: link.shareId },
        user: { id: viewer.toString(), _id: viewer, role: 'USER', tenantId: 'tenant-a' },
      });
      const res = createRes();
      const next = jest.fn();
      await tenantStorage.run({ tenantId: 'tenant-a' }, () =>
        canAccessSharedLink(req, res, next as unknown as NextFunction),
      );

      expect(next).toHaveBeenCalled();
      expect((req as unknown as Record<string, unknown>).shareResourceId).toBe(link._id.toString());
      expect(mockGetUserPrincipals).toHaveBeenCalledWith({
        userId: viewer.toString(),
        role: 'USER',
      });
    });

    test('honors a same-tenant ROLE grant when no ALS tenant context is set (cookie-auth file request)', async () => {
      // Share file routes (<img>/download) authenticate via optionalShareFileAuth,
      // which sets req.user from the refresh cookie but establishes no tenant ALS
      // context, so getTenantId() is undefined here. The comparison must use the
      // authenticated user's own tenantId, else a same-tenant viewer is wrongly denied
      // their ROLE grant. No tenantStorage.run wrapper mirrors the file route.
      const link = await tenantStorage.run({ tenantId: 'tenant-a' }, async () => {
        const tenantLink = await createTestLink();
        await grantRoleViewer(tenantLink._id, 'USER');
        return tenantLink;
      });
      const viewer = new Types.ObjectId();
      mockPrincipalsWithRole(viewer);

      const req = createReq({
        params: { shareId: link.shareId },
        user: { id: viewer.toString(), _id: viewer, role: 'USER', tenantId: 'tenant-a' },
      });
      const res = createRes();
      const next = jest.fn();
      await canAccessSharedLink(req, res, next as unknown as NextFunction);

      expect(next).toHaveBeenCalled();
      expect((req as unknown as Record<string, unknown>).shareResourceId).toBe(link._id.toString());
      expect(mockGetUserPrincipals).toHaveBeenCalledWith({
        userId: viewer.toString(),
        role: 'USER',
      });
    });

    test('resolves a share owned by another tenant via system fallback, then enforces the ACL', async () => {
      // Share created under tenant-a; an authenticated viewer from tenant-b would
      // miss the tenant-scoped lookup and previously get a 404 before access could
      // be evaluated. The system fallback now resolves the share, and the ACL check
      // (run under the share's own tenant) denies the viewer who has no grant. The
      // answer is the 404 of a link that does not exist, so the fallback broadens the
      // lookup, never the authorization, and says nothing of the share's existence.
      const link = await tenantStorage.run({ tenantId: 'tenant-a' }, () => createTestLink());
      const viewer = new Types.ObjectId();
      mockGetUserPrincipals.mockResolvedValue([
        { principalType: PrincipalType.USER, principalId: viewer },
      ]);

      const req = createReq({
        params: { shareId: link.shareId },
        user: { id: viewer.toString(), _id: viewer, role: 'USER' },
      });
      const res = createRes();
      const next = jest.fn();
      await tenantStorage.run({ tenantId: 'tenant-b' }, () =>
        canAccessSharedLink(req, res, next as unknown as NextFunction),
      );

      expect(next).not.toHaveBeenCalled();
      expect(res._status).toBe(404);
      expect(res._json).toEqual({ message: 'Shared link not found' });
    });
  });

  describe('legacy link auto-migration', () => {
    async function createLegacyLink(isPublic: boolean) {
      const link = await createTestLink();
      // Inject isPublic directly into MongoDB to simulate a legacy document
      await mongoose.connection
        .db!.collection('sharedlinks')
        .updateOne({ _id: link._id }, { $set: { isPublic } });
      return link;
    }

    test('auto-migrates public legacy link and calls next()', async () => {
      const link = await createLegacyLink(true);
      process.env.ALLOW_SHARED_LINKS_PUBLIC = 'true';

      const req = createReq({ params: { shareId: link.shareId } });
      const res = createRes();
      const next = jest.fn();
      await canAccessSharedLink(req, res, next as unknown as NextFunction);

      expect(next).toHaveBeenCalled();

      const entries = await AclEntry.find({ resourceId: link._id }).lean();
      const hasOwner = entries.some((e) => e.principalType === PrincipalType.USER);
      const hasPublic = entries.some((e) => e.principalType === PrincipalType.PUBLIC);
      expect(hasOwner).toBe(true);
      expect(hasPublic).toBe(true);

      const rawDoc = await mongoose.connection
        .db!.collection('sharedlinks')
        .findOne({ _id: link._id });
      expect(rawDoc).not.toHaveProperty('isPublic');
    });

    test('does not re-create PUBLIC after owner removes it', async () => {
      const link = await createLegacyLink(true);
      process.env.ALLOW_SHARED_LINKS_PUBLIC = 'true';

      const next1 = jest.fn();
      const req1 = createReq({ params: { shareId: link.shareId } });
      await canAccessSharedLink(req1, createRes(), next1 as unknown as NextFunction);

      await AclEntry.deleteMany({
        resourceId: link._id,
        principalType: PrincipalType.PUBLIC,
      });

      const next2 = jest.fn();
      const req2 = createReq({ params: { shareId: link.shareId } });
      const res2 = createRes();
      await canAccessSharedLink(req2, res2, next2 as unknown as NextFunction);

      const publicEntries = await AclEntry.find({
        resourceId: link._id,
        principalType: PrincipalType.PUBLIC,
      }).lean();
      expect(publicEntries).toHaveLength(0);
    });

    test('auto-migrates legacy link with isPublic: false — no PUBLIC grant', async () => {
      const link = await createLegacyLink(false);
      const viewer = new Types.ObjectId();
      await grantUserViewer(link._id, viewer);

      mockGetUserPrincipals.mockResolvedValue([
        { principalType: PrincipalType.USER, principalId: viewer },
      ]);

      const req = createReq({
        params: { shareId: link.shareId },
        user: { id: viewer.toString(), _id: viewer, role: 'USER' },
      });
      const res = createRes();
      const next = jest.fn();
      await canAccessSharedLink(req, res, next as unknown as NextFunction);

      const publicEntries = await AclEntry.find({
        resourceId: link._id,
        principalType: PrincipalType.PUBLIC,
      }).lean();
      expect(publicEntries).toHaveLength(0);
    });

    test('returns 403 when auto-migration is disabled', async () => {
      const link = await createLegacyLink(true);
      process.env.SHARED_LINKS_AUTO_MIGRATE = 'false';

      const req = createReq({ params: { shareId: link.shareId } });
      const res = createRes();
      const next = jest.fn();
      await canAccessSharedLink(req, res, next as unknown as NextFunction);

      expect(res._status).toBe(403);
      expect(next).not.toHaveBeenCalled();
      expect((res._json as Record<string, string>).message).toContain('migration');
    });
  });
});
it('counts a public grant only while it is honoured, and opens to direct grants alone otherwise', async () => {
  process.env.ALLOW_SHARED_LINKS_PUBLIC = 'true';
  let honoured = true;
  const gated = createSharedLinkAccessMiddleware({
    mongoose,
    aclService,
    honoursPublicGrant: async () => honoured,
  });
  const link = await createTestLink();
  await grantPublicViewer(link._id);
  const colleague = new Types.ObjectId();
  await grantUserViewer(link._id, colleague);
  const stranger = new Types.ObjectId();
  const view = async (uid?: Types.ObjectId) => {
    mockGetUserPrincipals.mockResolvedValue([
      { principalType: PrincipalType.USER, principalId: uid },
      { principalType: PrincipalType.PUBLIC },
    ]);
    const res = createRes();
    const next = jest.fn();
    await gated(
      createReq({
        params: { shareId: link.shareId },
        user: uid ? { id: uid.toString(), _id: uid, role: 'USER' } : undefined,
      }),
      res,
      next as unknown as NextFunction,
    );
    return next.mock.calls.length === 1 ? 200 : res._status;
  };

  expect([await view(), await view(stranger), await view(colleague)]).toEqual([200, 200, 200]);
  honoured = false;
  expect([await view(), await view(stranger), await view(colleague)]).toEqual([401, 404, 200]);
});
