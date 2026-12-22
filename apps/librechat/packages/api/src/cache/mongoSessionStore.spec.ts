import mongoose from 'mongoose';
import { MongoMemoryServer } from 'mongodb-memory-server';
import type { SessionData } from 'express-session';

process.env.CREDS_KEY = process.env.CREDS_KEY ?? '0'.repeat(64);
process.env.CREDS_IV = process.env.CREDS_IV ?? '0'.repeat(32);

let server: MongoMemoryServer;
let Store: typeof import('./mongoSessionStore').MongoSessionStore;

beforeAll(async () => {
  Store = (await import('./mongoSessionStore')).MongoSessionStore;
  server = await MongoMemoryServer.create();
  await mongoose.connect(server.getUri());
});

afterAll(async () => {
  await mongoose.disconnect();
  await server.stop();
});

const data = (expires: Date) =>
  ({
    cookie: { expires },
    openidTokens: { refreshToken: 'provider-refresh-token' },
  }) as unknown as SessionData;

const read = (store: InstanceType<typeof Store>, sid: string) =>
  new Promise((resolve, reject) =>
    store.get(sid, (error, found) => (error ? reject(error) : resolve(found))),
  );

const write = (store: InstanceType<typeof Store>, sid: string, value: SessionData) =>
  new Promise<void>((resolve, reject) =>
    store.set(sid, value, (error) => (error ? reject(error) : resolve())),
  );

it('answers a session to a new store, as after a restart, and never in the clear', async () => {
  await write(new Store('openid:'), 'abc', data(new Date(Date.now() + 60_000)));
  await expect(read(new Store('openid:'), 'abc')).resolves.toMatchObject({
    openidTokens: { refreshToken: 'provider-refresh-token' },
  });
  const raw = await mongoose.connection
    .collection<{ _id: string; data: string }>('verasessions')
    .findOne({ _id: 'openid:abc' });
  expect(raw?.data).not.toContain('provider-refresh-token');
});

it('answers nothing for a session that expired or was destroyed', async () => {
  const store = new Store('openid:');
  await write(store, 'old', data(new Date(Date.now() - 1000)));
  await expect(read(store, 'old')).resolves.toBeNull();
  await write(store, 'gone', data(new Date(Date.now() + 60_000)));
  await new Promise((resolve) => store.destroy('gone', resolve));
  await expect(read(store, 'gone')).resolves.toBeNull();
});

it('answers nothing for a session it cannot decrypt', async () => {
  const store = new Store('openid:');
  await write(store, 'other', data(new Date(Date.now() + 60_000)));
  await mongoose.connection
    .collection<{ _id: string; data: string }>('verasessions')
    .updateOne({ _id: 'openid:other' }, { $set: { data: 'v3:00:00:00' } });
  await expect(read(store, 'other')).resolves.toBeNull();
});
