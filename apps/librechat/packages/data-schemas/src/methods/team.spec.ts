/** TENANT-ONLY: the installation's own team is one record however often the head starts. */
import mongoose from 'mongoose';
import { MongoMemoryServer } from 'mongodb-memory-server';
import { createTeamMethods } from './team';
import { createModels } from '~/models';

let server: MongoMemoryServer;

beforeAll(async () => {
  server = await MongoMemoryServer.create();
  /* No index is built behind the method's back: it has to see to its own. */
  mongoose.set('autoIndex', false);
  await mongoose.connect(server.getUri());
  createModels(mongoose);
});

afterAll(async () => {
  await mongoose.disconnect();
  await server.stop();
});

it('keeps one home team through two starts at once and a later one', async () => {
  const { ensureHomeTeam } = createTeamMethods(mongoose);
  await Promise.all(Array.from({ length: 20 }, () => ensureHomeTeam()));
  await ensureHomeTeam();
  const teams = await mongoose.models.VeraTeam.find({}).lean<Array<{ kind: string }>>();
  expect(teams.map((team) => team.kind)).toEqual(['home']);
  /* What keeps it one however the two starts land. */
  const indexes = await mongoose.models.VeraTeam.collection.indexes();
  expect(indexes.some((index) => index.unique === true && index.key.kind === 1)).toBe(true);
});

it('hands a team its last owner leaves behind to the longest-standing administrator, else closes it', async () => {
  const { createTeam, handOnTeamsOf, listTeamMembers, findTeam } = createTeamMethods(mongoose);
  const [owner, early, admin, ended] = [1, 2, 3, 4].map(() =>
    new mongoose.Types.ObjectId().toString(),
  );
  const shared = String((await createTeam('shared', owner))._id);
  const alone = String((await createTeam('alone', owner))._id);
  const { VeraMembership } = mongoose.models;
  await VeraMembership.create({ teamId: shared, userId: early, roles: ['member'], joinedAt: 1 });
  await VeraMembership.create({ teamId: shared, userId: admin, roles: ['administrator'] });
  /* Longer standing and an administrator, but their access has ended: never an heir, and no owner either. */
  await VeraMembership.create({
    teamId: shared,
    userId: ended,
    roles: ['owner', 'administrator'],
    joinedAt: 0,
  });
  const closed: string[] = [];

  expect(
    await handOnTeamsOf(owner, {
      eligible: async (ids) => ids.filter((id) => id !== ended),
      closing: async (teamId) => closed.push(teamId),
    }),
  ).toEqual([
    { teamId: shared, name: 'shared', heirId: admin },
    { teamId: alone, name: 'alone', heirId: null },
  ]);
  const heir = (await listTeamMembers(shared)).find((member) => String(member.userId) === admin);
  expect(heir?.roles).toContain('owner');
  expect(await findTeam(alone)).toBeNull();
  expect(closed).toEqual([alone]);
});

it('removes what was granted to a team as it closes it, and nothing else', async () => {
  const { createTeam, closeTeam, ensureHomeTeam, findHomeTeam } = createTeamMethods(mongoose);
  const owner = new mongoose.Types.ObjectId().toString();
  const [closed, kept] = [await createTeam('closed', owner), await createTeam('kept', owner)];
  await ensureHomeTeam();
  const home = (await findHomeTeam())!;
  const { AclEntry, VeraMembership } = mongoose.models;
  const row = (principalType: string, principalId: unknown) => ({
    principalType,
    principalId,
    resourceType: 'project',
    resourceId: new mongoose.Types.ObjectId(),
    permBits: 1,
  });
  /* By hand: the writer of grants to teams is above this package. */
  await AclEntry.collection.insertMany([
    row('team', closed._id),
    row('team', closed._id),
    row('team', kept._id),
    row('team', home._id),
    row('user', closed._id),
  ]);

  /* A grant written while the team is being marked closed goes too. */
  const marking = mongoose.models.VeraTeam.updateOne.bind(mongoose.models.VeraTeam);
  const late = jest
    .spyOn(mongoose.models.VeraTeam, 'updateOne')
    .mockImplementation(((...args: Parameters<typeof marking>) =>
      AclEntry.collection
        .insertOne(row('team', closed._id))
        .then(() => marking(...args))) as unknown as typeof mongoose.models.VeraTeam.updateOne);

  await closeTeam(String(closed._id));
  late.mockRestore();
  await closeTeam(String(home._id));

  const left = await AclEntry.find().lean<Array<{ principalType: string; principalId: unknown }>>();
  expect(left.map((each) => `${each.principalType} ${String(each.principalId)}`).sort()).toEqual(
    [`team ${String(kept._id)}`, `team ${String(home._id)}`, `user ${String(closed._id)}`].sort(),
  );
  expect(await VeraMembership.countDocuments({ teamId: closed._id })).toBe(0);
});

it('keeps the memberships of a close that stopped before its last step, for it to be asked again', async () => {
  const { createTeam, closeTeam, findTeam, findClosedTeam, listTeamMembers } =
    createTeamMethods(mongoose);
  const owner = new mongoose.Types.ObjectId().toString();
  const id = String((await createTeam('half', owner))._id);
  expect(await findClosedTeam(id)).toBeNull();
  await expect(closeTeam(id, () => Promise.reject(new Error('cut')))).rejects.toThrow('cut');
  expect(await findTeam(id)).toBeNull();
  expect(await findClosedTeam(id)).not.toBeNull();
  expect(await listTeamMembers(id)).toHaveLength(1);
  await closeTeam(id);
  expect(await listTeamMembers(id)).toHaveLength(0);
});
