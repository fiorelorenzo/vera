/** TENANT-ONLY: who a team passes to when its owner is erased, and that they are told. */
const mongoose = require('mongoose');
const { MongoMemoryServer } = require('mongodb-memory-server');
const { createModels } = require('@librechat/data-schemas');
const { handOnTeams } = require('../tenantTeamSuccession');

/* Loaded before any hook: compiling the built packages for the first time, on a busy machine, takes longer than a hook's time. */
createModels(mongoose);
const db = require('~/models');

let server;

beforeAll(async () => {
  server = await MongoMemoryServer.create();
  await mongoose.connect(server.getUri());
}, 60_000);

afterAll(async () => {
  await mongoose.disconnect();
  await server.stop();
});

it('passes over ended, guest and leaving accounts, and tells the heir', async () => {
  const account = async (name, extra = {}) =>
    String(
      (
        await mongoose.models.User.create({
          name,
          email: `${name}@example.com`,
          provider: 'local',
          role: 'USER',
          ...extra,
        })
      )._id,
    );
  const owner = await account('owner');
  const teamId = String((await db.createTeam('Red', owner))._id);
  const join = async (userId, joinedAt) =>
    mongoose.models.VeraMembership.create({ teamId, userId, roles: ['member'], joinedAt });
  await join(await account('ended', { accessEndedAt: new Date() }), 1);
  await join(await account('guest', { role: 'GUEST' }), 2);
  await join(await account('leaving'), 3);
  const heir = await account('heir');
  await join(heir, 4);
  const teamHandedOn = jest.fn();

  const handed = await handOnTeams(owner, {
    erasing: async () => new Set(['owner@example.com', 'leaving@example.com']),
    mail: () => ({ teamHandedOn }),
  });

  expect(handed).toEqual([{ teamId, name: 'Red', heirId: heir }]);
  expect(teamHandedOn).toHaveBeenCalledWith('heir@example.com', 'Red');
});
