const net = require('node:net');
const { MongoMemoryServer } = require('mongodb-memory-server');

describe('the in-memory Mongo of a spec', () => {
  let taken;
  beforeAll(async () => {
    taken = net.createServer();
    await new Promise((resolve) => taken.listen(0, '127.0.0.1', resolve));
    jest.spyOn(console, 'warn').mockImplementation(() => {});
  });
  afterAll(async () => {
    jest.restoreAllMocks();
    await new Promise((resolve) => taken.close(resolve));
  });

  it('starts on another port when its port was taken after it was chosen', async () => {
    const { port } = taken.address();
    const choose = jest
      .spyOn(MongoMemoryServer.prototype, 'getNewPort')
      .mockImplementationOnce(async () => port);
    const server = await MongoMemoryServer.create();
    expect(choose).toHaveBeenCalledTimes(2);
    expect(server.instanceInfo.port).not.toBe(port);
    await server.stop();
  });

  it('still fails when the spec asked for that port itself', async () => {
    const { port } = taken.address();
    jest.spyOn(MongoMemoryServer.prototype, 'getNewPort').mockImplementationOnce(async () => port);
    await expect(MongoMemoryServer.create({ instance: { port } })).rejects.toThrow(
      /already in use/,
    );
  });
});
