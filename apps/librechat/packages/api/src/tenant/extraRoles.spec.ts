/** TENANT-ONLY: who may change a person's other head roles, and what the audit log says of it. */
import { SystemRoles } from 'librechat-data-provider';
import type { IRole, IUser } from '@librechat/data-schemas';
import type { Response } from 'express';
import type { ServerRequest } from '~/types/http';
import { createExtraRolesHandlers, takeExtraRole } from './extraRoles';

const ADMIN_ID = 'a'.repeat(24);
const ANA_ID = 'b'.repeat(24);

const ana = () =>
  ({
    _id: ANA_ID,
    email: 'ana@example.com',
    role: 'support',
    extraRoles: ['sales', 'ops'],
    extraRolesFor: 'support',
  }) as unknown as IUser;

function setup(user: IUser = ana()) {
  const deps = {
    findUser: jest.fn(async () => user),
    getRoleByName: jest.fn(async (name: string) => ({ name }) as IRole),
    findExtraRoleHolders: jest.fn(async () => [user]),
    setExtraRoles: jest.fn(async () => undefined),
    recordAuditEntry: jest.fn(async () => null),
  };
  const res = { status: jest.fn(), json: jest.fn() };
  res.status.mockReturnValue(res);
  res.json.mockReturnValue(res);
  return { deps, res, handlers: createExtraRolesHandlers(deps) };
}

const request = (actorId: string, userId: string, roles?: string[]) =>
  ({
    user: { id: actorId, name: 'Root', role: SystemRoles.ADMIN },
    params: { userId },
    body: { roles },
    headers: {},
  }) as unknown as ServerRequest;

const audited = (record: jest.Mock) =>
  record.mock.calls.map(([entry]) => [entry.action, entry.target.name, entry.actor.id]);

it('writes the roles beside the one the account holds, and an entry for each given or taken', async () => {
  const { deps, res, handlers } = setup();
  await handlers.set(
    request(ADMIN_ID, ANA_ID, ['sales', 'field', 'support']),
    res as unknown as Response,
  );
  expect(deps.setExtraRoles).toHaveBeenCalledWith(ANA_ID, ['sales', 'field'], 'support');
  expect(audited(deps.recordAuditEntry)).toEqual([
    ['role.member_added', 'field', ADMIN_ID],
    ['role.member_removed', 'ops', ADMIN_ID],
  ]);
});

it('lets nobody change their own, and never gives ADMIN or GUEST', async () => {
  const { deps, res, handlers } = setup();
  await handlers.set(request(ANA_ID, ANA_ID, ['field']), res as unknown as Response);
  await handlers.set(request(ANA_ID, ANA_ID.toUpperCase(), ['field']), res as unknown as Response);
  await handlers.set(request(ADMIN_ID, ANA_ID, [SystemRoles.ADMIN]), res as unknown as Response);
  await handlers.set(request(ADMIN_ID, ANA_ID, [SystemRoles.GUEST]), res as unknown as Response);
  expect(res.status.mock.calls).toEqual([[403], [403], [403], [403]]);
  expect(
    await takeExtraRole(request(ANA_ID, ANA_ID), res as unknown as Response, ana(), 'ops', deps),
  ).toBe(true);
  expect(deps.setExtraRoles).not.toHaveBeenCalled();
});

it('takes one role held beside their own for the members route, and leaves the rest to it', async () => {
  const { deps, res } = setup();
  const req = request(ADMIN_ID, ANA_ID);
  expect(await takeExtraRole(req, res as unknown as Response, ana(), 'field', deps)).toBe(false);
  expect(await takeExtraRole(req, res as unknown as Response, ana(), 'ops', deps)).toBe(true);
  expect(deps.setExtraRoles).toHaveBeenCalledWith(ANA_ID, ['sales'], 'support');
  expect(audited(deps.recordAuditEntry)).toEqual([['role.member_removed', 'ops', ADMIN_ID]]);
});

it('lists what counts, and says when what is stored was written beside another role', async () => {
  const { res, handlers } = setup({ ...ana(), role: 'USER' } as IUser);
  await handlers.list(request(ADMIN_ID, ANA_ID), res as unknown as Response);
  expect(res.json).toHaveBeenCalledWith({
    users: [
      { userId: ANA_ID, email: 'ana@example.com', role: 'USER', extraRoles: [], stale: true },
    ],
  });
});
