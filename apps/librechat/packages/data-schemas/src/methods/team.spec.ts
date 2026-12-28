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
