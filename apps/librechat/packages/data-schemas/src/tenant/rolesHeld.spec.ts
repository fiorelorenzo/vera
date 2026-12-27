/** TENANT-ONLY: a person in several roles holds them all on the head, and only the role sync's writes say which. */
import mongoose from 'mongoose';
import { MongoMemoryServer } from 'mongodb-memory-server';
import { PrincipalType, PrincipalModel } from 'librechat-data-provider';
import type { IRole, IUser, AppConfig } from '~/types';
import { createUserGroupMethods, type UserGroupMethods } from '~/methods/userGroup';
import { createRoleMethods, type RoleMethods } from '~/methods/role';
import { createUserMethods, type UserMethods } from '~/methods/user';
import { EXTRA_ROLES_WRITER, rolesHeld } from './rolesHeld';
import { createConfigMethods } from '~/methods/config';
import { mergeConfigOverrides } from '~/app/resolution';
import { createModels } from '~/models';

let server: MongoMemoryServer;
let User: mongoose.Model<IUser>;
let Role: mongoose.Model<IRole>;
let principalsOf: UserGroupMethods['getUserPrincipals'];
let users: UserMethods;
let roles: RoleMethods;

beforeAll(async () => {
  process.env.TENANT_ACCESS = '{}';
  server = await MongoMemoryServer.create();
  await mongoose.connect(server.getUri());
  createModels(mongoose);
  User = mongoose.models.User as mongoose.Model<IUser>;
  Role = mongoose.models.Role as mongoose.Model<IRole>;
  principalsOf = createUserGroupMethods(mongoose).getUserPrincipals;
  users = createUserMethods(mongoose);
  roles = createRoleMethods(mongoose);
});

afterAll(async () => {
  delete process.env.TENANT_ACCESS;
  await mongoose.disconnect();
  await server.stop();
});

beforeEach(async () => {
  await User.deleteMany({});
  await Role.deleteMany({});
  await mongoose.models.Config.deleteMany({});
});

/** An account holding `role`, with `extraRoles` written as the role sync writes them. */
async function person(role: string, extraRoles: string[]): Promise<string> {
  const user = await User.create({ email: `${role}@example.com`, role, provider: 'local' });
  await User.updateOne({ _id: user._id }, { $set: { extraRoles, extraRolesFor: role } }).setOptions(
    { [EXTRA_ROLES_WRITER]: true },
  );
  return String(user._id);
}

/** A write past the model, as an older head's or another program's. */
const writeRaw = (id: string, set: Record<string, unknown>) =>
  User.collection.updateOne({ _id: new mongoose.Types.ObjectId(id) }, { $set: set });

const extraRolesOf = async (id: string) =>
  (await User.findById(id).select('extraRoles').lean())?.extraRoles;

const rolePrincipals = async (userId: string, role?: string) =>
  (await principalsOf({ userId, role }))
    .filter((principal) => principal.principalType === PrincipalType.ROLE)
    .map((principal) => String(principal.principalId));

describe('principals of a person in several roles', () => {
  it('has one for every role the account holds, the caller naming only the first', async () => {
    const id = await person('support', ['sales', 'USER']);
    expect(await rolePrincipals(id, 'support')).toEqual(['support', 'sales', 'USER']);
    expect(await rolePrincipals(id)).toEqual(['support', 'sales', 'USER']);
  });

  it('has them for a caller that already loaded the role and the source id', async () => {
    const userId = await person('support', ['sales']);
    const principals = await principalsOf({ userId, role: 'support', idOnTheSource: null });
    expect(principals.map((principal) => String(principal.principalId))).toContain('sales');
  });

  it('counts the extra roles only beside the role the account holds now', async () => {
    const id = await person('support', ['sales']);
    expect(await rolePrincipals(id, 'other')).toEqual(['other']);
  });

  it('leaves them aside once an older head has changed the role, which keeps them stored', async () => {
    const id = await person('support', ['sales']);
    await writeRaw(id, { role: 'USER' });
    expect(await extraRolesOf(id)).toEqual(['sales']);
    expect(await rolePrincipals(id)).toEqual(['USER']);
  });

  it('gives a guest its one role whatever is stored', async () => {
    const id = await person('support', ['sales']);
    await writeRaw(id, { role: 'GUEST', extraRolesFor: 'GUEST' });
    expect(await rolePrincipals(id)).toEqual(['GUEST']);
  });

  it('gives an older head, which reads `role` alone, less and never more', async () => {
    const id = await person('support', ['sales']);
    const now = await rolePrincipals(id);
    const stored = await User.collection.findOne({ _id: new mongoose.Types.ObjectId(id) });
    const asTheOlderHeadReadsIt = rolesHeld(stored?.role, { role: stored?.role });
    expect(now).toEqual(expect.arrayContaining(asTheOlderHeadReadsIt));
    expect(asTheOlderHeadReadsIt.length).toBeLessThan(now.length);
  });
});

describe('who writes extraRoles', () => {
  it('is only the writer: a new account and an ordinary update set none', async () => {
    const user = await User.create({
      email: 'new@example.com',
      role: 'USER',
      provider: 'local',
      extraRoles: ['sales'],
    });
    const id = String(user._id);
    expect(await extraRolesOf(id)).toBeUndefined();
    await users.updateUser(id, { extraRoles: ['sales'], name: 'New' });
    await User.updateOne({ _id: id }, { $addToSet: { extraRoles: 'sales' } });
    user.extraRoles = ['sales'];
    await user.save();
    expect(await extraRolesOf(id)).toBeUndefined();
  });

  it('adds none through a path, a rename, a pipeline, a bulk write, an insert or a replacement', async () => {
    const user = await User.create({ email: 'raw@example.com', role: 'USER', provider: 'local' });
    const _id = user._id;
    await User.updateOne({ _id }, { $set: { 'extraRoles.0': 'sales', extraRolesFor: 'USER' } });
    await User.updateOne({ _id }, { $set: { nickname: ['sales'] } }, { strict: false });
    await User.updateOne({ _id }, { $rename: { nickname: 'extraRoles' } }, { strict: false });
    await expect(
      User.updateOne({ _id }, [{ $set: { extraRoles: ['sales'], extraRolesFor: 'USER' } }]),
    ).rejects.toThrow(/role sync alone/);
    await User.bulkWrite([
      { updateOne: { filter: { _id }, update: { $addToSet: { extraRoles: 'sales' } } } },
      { updateMany: { filter: { _id }, update: { $set: { extraRolesFor: 'USER' } } } },
    ]);
    const extras = { extraRoles: ['sales'], extraRolesFor: 'USER' };
    await User.replaceOne(
      { _id },
      { email: 'raw@example.com', role: 'USER', provider: 'local', ...extras },
    );
    await User.insertMany([
      { email: 'many@example.com', role: 'USER', provider: 'local', ...extras },
    ]);
    const stored = await User.collection.find({ extraRoles: { $exists: true } }).toArray();
    const marked = await User.collection.find({ extraRolesFor: { $exists: true } }).toArray();
    expect([stored, marked]).toEqual([[], []]);
  });

  it('keeps them through a sign-in that writes the same role, and drops them when the role changes', async () => {
    const id = await person('support', ['sales']);
    await users.updateUser(id, { role: 'support', extraRoles: ['stale'] });
    expect(await extraRolesOf(id)).toEqual(['sales']);
    await users.updateUser(id, { role: 'USER' });
    expect(await extraRolesOf(id)).toBeUndefined();
  });

  it('merges the configuration of their own role over the others where the two disagree', async () => {
    const userId = await person('support', ['sales']);
    const config = createConfigMethods(mongoose);
    const layer = (name: string, overrides: Record<string, unknown>) =>
      config.upsertConfig(PrincipalType.ROLE, name, PrincipalModel.ROLE, overrides, 10);
    /* `sales` is written last, so identity order alone would let it win. */
    await layer('support', { interface: { modelSelect: false, parameters: true } });
    await layer('sales', { interface: { modelSelect: true, parameters: false, sidePanel: false } });
    const principals = await principalsOf({ userId, role: 'support' });
    const merged = mergeConfigOverrides(
      { interfaceConfig: {} } as AppConfig,
      await config.getApplicableConfigs(principals),
    );
    /* False over true and true over false alike: the own role's, and what only the other sets. */
    expect(merged.interfaceConfig).toMatchObject({
      modelSelect: false,
      parameters: true,
      sidePanel: false,
    });
  });

  it('drops them from a document whose role is saved', async () => {
    const id = await person('support', ['sales']);
    const user = await User.findById(id);
    user!.role = 'USER';
    await user!.save();
    expect(await extraRolesOf(id)).toBeUndefined();
  });

  it('takes a deleted or renamed role from those who hold it beside another', async () => {
    await new Role({ name: 'sales' }).save();
    const id = await person('support', ['sales', 'ops']);
    await roles.deleteRoleByName('sales');
    expect(await extraRolesOf(id)).toEqual(['ops']);
    await roles.updateUsersByRole('ops', 'operations');
    expect(await extraRolesOf(id)).toEqual([]);
  });
});
