/** TENANT-ONLY: a person in several roles holds every permission any of them gives, and an older head fewer. */
import mongoose from 'mongoose';
import { MongoMemoryServer } from 'mongodb-memory-server';
import { createModels, createMethods } from '@librechat/data-schemas';
import { Permissions, PermissionTypes } from 'librechat-data-provider';
import type { AllMethods, IRole } from '@librechat/data-schemas';
import { roleDocumentOf, rolesOfUser } from './roleSum';

let server: MongoMemoryServer;
let methods: AllMethods;

beforeAll(async () => {
  process.env.TENANT_ACCESS = '{}';
  server = await MongoMemoryServer.create();
  await mongoose.connect(server.getUri());
  createModels(mongoose);
  methods = createMethods(mongoose);
});

afterAll(async () => {
  delete process.env.TENANT_ACCESS;
  await mongoose.disconnect();
  await server.stop();
});

const off = { [Permissions.USE]: false, [Permissions.CREATE]: false };

async function setup() {
  await mongoose.models.User.deleteMany({});
  await mongoose.models.Role.deleteMany({});
  await mongoose.models.Role.create([
    {
      name: 'support',
      permissions: {
        [PermissionTypes.PROMPTS]: { ...off, [Permissions.USE]: true },
        [PermissionTypes.AGENTS]: off,
      },
    },
    {
      name: 'sales',
      permissions: {
        [PermissionTypes.PROMPTS]: { ...off, [Permissions.CREATE]: true },
        [PermissionTypes.AGENTS]: off,
      },
    },
  ]);
  const user = await mongoose.models.User.create({
    email: 'ana@example.com',
    role: 'support',
    provider: 'local',
  });
  await methods.setExtraRoles(String(user._id), ['sales'], 'support');
  return { id: String(user._id), role: 'support' };
}

const prompts = (role: IRole | null) => role?.permissions?.[PermissionTypes.PROMPTS];

it('adds up the permissions of every role the account holds, under the first one', async () => {
  const user = await setup();
  const role = await roleDocumentOf(user, methods.getRoleByName);
  expect(role?.name).toBe('support');
  expect(prompts(role)).toMatchObject({ [Permissions.USE]: true, [Permissions.CREATE]: true });
  expect(role?.permissions?.[PermissionTypes.AGENTS]?.[Permissions.USE]).toBe(false);
});

it('gives an older head, which asks for `role` alone, fewer and never more', async () => {
  const user = await setup();
  const summed = prompts(await roleDocumentOf(user, methods.getRoleByName));
  const older = prompts(await methods.getRoleByName(user.role));
  expect(older).toMatchObject({ [Permissions.USE]: true, [Permissions.CREATE]: false });
  const sum: Record<string, boolean | undefined> = { ...summed };
  for (const [bit, held] of Object.entries(older ?? {})) {
    expect([bit, held && !sum[bit]]).toEqual([bit, false]);
  }
});

it('takes the extra roles from the account, never from the user it is given', async () => {
  const user = await setup();
  await methods.setExtraRoles(user.id, [], 'support');
  const claimed = { ...user, extraRoles: ['sales'] };
  expect(await rolesOfUser(claimed)).toEqual(['support']);
  expect(await rolesOfUser({ ...user, role: 'sales' })).toEqual(['sales']);
});

it('keeps one read for the length of a request', async () => {
  const user = await setup();
  const request = {};
  expect(await rolesOfUser(user, request)).toEqual(['support', 'sales']);
  await methods.setExtraRoles(user.id, [], 'support');
  expect(await rolesOfUser(user, request)).toEqual(['support', 'sales']);
  expect(await rolesOfUser(user, {})).toEqual(['support']);
});
