const crypto = require('node:crypto');
const mongoose = require('mongoose');
const { MongoMemoryServer } = require('mongodb-memory-server');
const { createModels } = require('@librechat/data-schemas');
const machines = require('../machines');

/** A person's machines when an administrator ends their access (LOR-1465): the key reaches memory, skills and secrets with no session, so it must stop. */
describe('machines of a person whose access ended', () => {
  let server;
  let models;
  let sue;
  let sam;
  const key = () => `vm_${crypto.randomBytes(32).toString('hex')}`;
  const receives = { memory: true, skills: true, rules: true };

  const machine = (user, id, secret, extra = {}) =>
    models.Machine.create({
      user: String(user._id),
      id,
      name: id,
      receives,
      keyHash: machines.sha256(secret),
      keyPrefix: secret.slice(0, 8),
      ...extra,
    });

  beforeAll(async () => {
    server = await MongoMemoryServer.create();
    await mongoose.connect(server.getUri());
    models = createModels(mongoose);
  });

  afterAll(async () => {
    await mongoose.disconnect();
    await server.stop();
  });

  beforeEach(async () => {
    await Promise.all(
      [models.User, models.Machine, models.MachinePairing].map((m) => m.deleteMany({})),
    );
    sue = await models.User.create({
      email: 'sue@example.com',
      name: 'Sue',
      username: 'sue',
      provider: 'local',
    });
    sam = await models.User.create({
      email: 'sam@example.com',
      name: 'Sam',
      username: 'sam',
      provider: 'local',
    });
  });

  it('revokes every live key of that person and no one else’s', async () => {
    const [a, b, c] = [key(), key(), key()];
    await machine(sue, 'laptop', a);
    await machine(sue, 'desktop', b);
    await machine(sam, 'sams-laptop', c);
    expect(await machines.authenticateKey(a)).toMatchObject({ user: { email: 'sue@example.com' } });

    expect(await machines.revokeAllMachines(sue._id)).toBe(2);

    expect(await machines.authenticateKey(a)).toBeNull();
    expect(await machines.authenticateKey(b)).toBeNull();
    expect(await machines.authenticateKey(c)).toMatchObject({ user: { email: 'sam@example.com' } });
    expect(
      await models.Machine.countDocuments({ user: String(sue._id), revokedAt: { $ne: null } }),
    ).toBe(2);
    expect(await machines.revokeAllMachines(sue._id)).toBe(0);
  });

  it.each(['GUEST', 'PERSON'])(
    'answers nothing to a key whose account is now %s, listed address or not',
    async (role) => {
      const secret = key();
      await machine(sue, 'laptop', secret);
      await models.User.updateOne({ _id: sue._id }, { $set: { role } });
      expect(await machines.authenticateKey(secret)).toBeNull();
    },
  );

  it('burns the pairings the person had open, and no one else’s', async () => {
    const pairing = (user, requestId) =>
      models.MachinePairing.collection.insertOne({
        user: String(user._id),
        requestId,
        // The collection holds a unique index on ticketHash: two raw rows without one collide once the index is built.
        ticketHash: `ticket-${requestId}`,
        state: 'open',
      });
    await pairing(sue, 'r1');
    await pairing(sam, 'r2');
    await machines.revokeAllMachines(sue._id);
    expect(await models.MachinePairing.countDocuments({ user: String(sue._id) })).toBe(0);
    expect(await models.MachinePairing.countDocuments({ user: String(sam._id) })).toBe(1);
  });

  it('answers nothing to a key whose person was marked, even one nobody revoked', async () => {
    const secret = key();
    await machine(sue, 'laptop', secret);
    await models.User.updateOne({ _id: sue._id }, { $set: { accessEndedAt: new Date() } });

    expect(await machines.authenticateKey(secret)).toBeNull();
  });
});
