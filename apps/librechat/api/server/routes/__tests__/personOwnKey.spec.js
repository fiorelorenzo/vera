/**
 * TENANT-ONLY. A person account's own key, end to end with nothing of the signer stood in for: the head's route signs for them and the real
 * Settings service (`src/services/settings`, its own identity check) keeps the key, then the model client's question, signed by the head's
 * real placeholder resolver, reads it back.
 */
const { spawn } = require('node:child_process');
const { join } = require('node:path');
const express = require('express');
const mongoose = require('mongoose');
const request = require('supertest');
const { MongoMemoryServer } = require('mongodb-memory-server');
const { IDENTITY_ENV } = require('../../../test/identity');

const PERSON = {
  id: '6'.repeat(24),
  email: 'pat@outside.test',
  role: 'PERSON',
};

jest.mock('~/server/middleware', () => ({
  requireJwtAuth: (req, _res, next) => {
    req.user = { id: '6'.repeat(24), email: 'pat@outside.test', role: 'PERSON' };
    next();
  },
}));

const saved = { ...process.env };
let mongo;
let service;
let app;

beforeAll(async () => {
  Object.assign(process.env, IDENTITY_ENV, { TENANT_SETTINGS_API_KEY: 'settings-key-0001' });
  mongo = await MongoMemoryServer.create();
  await mongoose.connect(mongo.getUri());
  require('~/db/models');
  await mongoose.models.User.collection.insertOne({
    _id: new mongoose.Types.ObjectId(PERSON.id),
    email: PERSON.email,
    role: PERSON.role,
  });
  service = spawn(
    process.execPath,
    [join(__dirname, '../../../../../../src/services/settings/own-key-door.fixture.mjs')],
    {
      env: {
        PATH: process.env.PATH,
        HOME: process.env.HOME,
        VERA_IDENTITY_SIGNING_KEY_FILE: IDENTITY_ENV.VERA_IDENTITY_SIGNING_KEY_FILE,
        VERA_TENANT_ID: IDENTITY_ENV.VERA_TENANT_ID,
        TENANT_SETTINGS_API_KEY: process.env.TENANT_SETTINGS_API_KEY,
      },
      stdio: ['pipe', 'pipe', 'inherit'],
    },
  );
  const port = await new Promise((resolve, reject) => {
    service.once('exit', (code) => reject(new Error(`the service stopped with ${code}`)));
    service.stdout.once('data', (data) => resolve(Number(String(data).trim())));
  });
  process.env.TENANT_SETTINGS_URL = `http://127.0.0.1:${port}`;
  require('~/server/services/tenantMcp').registerTenantPlaceholders();
  app = express();
  app.use('/api/tenant/accounts', require('../tenantAccounts'));
}, 180_000);

afterAll(async () => {
  process.env = saved;
  service?.stdin.end();
  await mongoose.disconnect();
  await mongo.stop();
});

it('adds a key through the head, reads it for their own call, and removes it', async () => {
  const { ownKeyFor } = require('@librechat/api');
  const listed = await request(app).get('/api/tenant/accounts').expect(200);
  expect(listed.body.keys.offered.map((each) => each.provider)).toEqual([
    'vendor-anthropic',
    'vendor-openai',
    'vendor-google',
  ]);
  await request(app)
    .post('/api/tenant/accounts/keys')
    .send({ provider: 'vendor-openai', key: 'sk-pat-own' })
    .expect(200);
  const spend = { user: { ...PERSON }, endpoint: 'openAI', model: 'gpt-5.6' };
  await expect(ownKeyFor(spend)).resolves.toBe('sk-pat-own');
  await request(app).delete('/api/tenant/accounts/keys/vendor-openai').expect(200);
  await expect(ownKeyFor({ ...spend, user: { ...PERSON } })).rejects.toThrow('own_key_needed');
});
