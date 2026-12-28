/** TENANT-ONLY: the installation's own team is one record however often the head starts. */
import mongoose from 'mongoose';
import { MongoMemoryServer } from 'mongodb-memory-server';
import { createTeamMethods } from './team';
import { createModels } from '~/models';

let server: MongoMemoryServer;

beforeAll(async () => {
  server = await MongoMemoryServer.create();
  await mongoose.connect(server.getUri());
  createModels(mongoose);
  await mongoose.models.VeraTeam.init();
});

afterAll(async () => {
  await mongoose.disconnect();
  await server.stop();
});

it('keeps one home team through two starts at once and a later one', async () => {
  const { ensureHomeTeam } = createTeamMethods(mongoose);
  await Promise.all([ensureHomeTeam(), ensureHomeTeam()]);
  await ensureHomeTeam();
  const teams = await mongoose.models.VeraTeam.find({}).lean<Array<{ kind: string }>>();
  expect(teams.map((team) => team.kind)).toEqual(['home']);
});

it('hands a team its last owner leaves behind to the longest-standing administrator, else closes it', async () => {
  const { createTeam, handOnTeamsOf, listTeamMembers, findTeam } = createTeamMethods(mongoose);
  const [owner, early, admin] = [1, 2, 3].map(() => new mongoose.Types.ObjectId().toString());
  const shared = String((await createTeam('shared', owner))._id);
  const alone = String((await createTeam('alone', owner))._id);
  const { VeraMembership } = mongoose.models;
  await VeraMembership.create({ teamId: shared, userId: early, roles: ['member'], joinedAt: 1 });
  await VeraMembership.create({ teamId: shared, userId: admin, roles: ['administrator'] });

  expect(await handOnTeamsOf(owner)).toEqual([
    { teamId: shared, name: 'shared', heirId: admin },
    { teamId: alone, name: 'alone', heirId: null },
  ]);
  const heir = (await listTeamMembers(shared)).find((member) => String(member.userId) === admin);
  expect(heir?.roles).toContain('owner');
  expect(await findTeam(alone)).toBeNull();
});
