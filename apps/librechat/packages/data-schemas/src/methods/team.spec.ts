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
