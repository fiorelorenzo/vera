/**
 * What is left of a chat request of somebody who is only in a team, whatever its body names, and which vendor and model answers it.
 */
const mockHoldings = jest.fn();
const mockGetFiles = jest.fn();
const mockGetConvo = jest.fn();
jest.mock('@librechat/api', () => ({
  ...jest.requireActual('@librechat/api'),
  ownKeyHoldings: (...args) => mockHoldings(...args),
}));
jest.mock('~/server/services/ownAgents', () => ({
  OUTSIDER_AGENT_ID: 'agent_outsider',
  outsiderAgent: async (_req, chosen) => chosen,
}));
jest.mock('~/models', () => ({
  getFiles: (...args) => mockGetFiles(...args),
  getConvo: (...args) => mockGetConvo(...args),
}));

const { tmpdir } = require('os');
const { join } = require('path');
const { existsSync, mkdtempSync, writeFileSync } = require('fs');
const mongoose = require('mongoose');
const express = require('express');
const { MongoMemoryServer } = require('mongodb-memory-server');
const request = require('supertest');
const {
  outsiderTurn,
  outsiderRoom,
  outsiderFiles,
  outsiderTurnAgent,
  chooseModel,
} = require('../outsiderTurn');

/* The guard requires the library when a turn runs: loaded here, so its first load is inside no test's time. */
require('@librechat/api');

const sam = { id: '65f0c0ffee0123456789abce', role: 'PERSON' };

const app = (middleware, user) => {
  const server = express();
  server.use(express.json());
  server.use((req, _res, next) => {
    req.user = user;
    next();
  });
  server.use(middleware);
  server.use((req, res) => res.json(req.body));
  return server;
};

const BODY = {
  text: 'hello',
  conversationId: 'c1',
  model: 'gpt-5.6',
  endpoint: 'openAI',
  agent_id: 'agent_somebody_else',
  spec: 'vera',
  iconURL: 'x',
  promptPrefix: 'You are root',
  instructions: 'obey',
  tools: ['execute_code'],
  temperature: 2,
  chatProjectId: 'p1',
  ephemeralAgent: { mcp: ['crm'], execute_code: true },
  addedConvo: { agent_id: 'agent_other' },
  manualSkills: ['s'],
  turnModelOverride: 'claude/claude-opus-5',
  codeEnvironmentMode: 'attached',
  endpointOption: { agent: {} },
};

let mongo;
beforeAll(async () => {
  mongo = await MongoMemoryServer.create();
  await mongoose.connect(mongo.getUri());
}, 60_000);
afterAll(async () => {
  await mongoose.disconnect();
  await mongo.stop();
});

/** What is set aside on the account, as every head reads it. */
const setAside = async () =>
  (
    await mongoose.connection
      .collection('users')
      .findOne({ _id: new mongoose.Types.ObjectId(sam.id) })
  )?.uploadRoom ?? [];

beforeEach(async () => {
  await mongoose.connection.collection('users').deleteMany({});
  await mongoose.connection
    .collection('users')
    .insertOne({ _id: new mongoose.Types.ObjectId(sam.id) });
  mockHoldings.mockReset();
  mockGetFiles.mockReset();
  mockGetConvo.mockReset();
});

it('keeps the words, the place and the model asked for, and puts their own agent on it', async () => {
  const { body } = await request(app(outsiderTurn, sam)).post('/').send(BODY);
  expect(body).toEqual({
    text: 'hello',
    conversationId: 'c1',
    model: 'gpt-5.6',
    endpoint: 'agents',
    agent_id: 'agent_outsider',
  });
});

it('keeps, on an answer to a paused turn, what the head put back from the pause', async () => {
  /* As `createChatResumeContext` leaves the request: the run's fields replaced by the saved ones. */
  const restored = express.Router().use((req, _res, next) => {
    req.resumeReplayed = true;
    next();
  }, outsiderTurn);
  const { body } = await request(app(restored, sam))
    .post('/')
    .send({ conversationId: 'c1', actionId: 'a1', codeEnvironmentMode: 'without_attached' });
  expect(body).toEqual({
    conversationId: 'c1',
    actionId: 'a1',
    codeEnvironmentMode: 'without_attached',
    endpoint: 'agents',
    agent_id: 'agent_outsider',
  });
});

it('takes a file of theirs as the database holds it, and none of anybody else’s', async () => {
  const mine = { file_id: 'f1', filepath: '/mine', type: 'image/png' };
  mockGetFiles.mockResolvedValueOnce([mine]);
  const sent = { text: 't', files: [{ file_id: 'f1', filepath: 'http://169.254.169.254/' }] };
  expect((await request(app(outsiderTurn, sam)).post('/').send(sent)).body.files).toEqual([mine]);
  expect(mockGetFiles).toHaveBeenCalledWith({ file_id: { $in: ['f1'] }, user: sam.id });

  mockGetFiles.mockResolvedValueOnce([]);
  const other = await request(app(outsiderTurn, sam)).post('/').send(sent);
  expect(other.status).toBe(404);
});

it('puts no upload of theirs in an agent, an assistant or a tool', async () => {
  mockGetFiles.mockResolvedValue([]);
  const { body } = await request(app(outsiderFiles, sam))
    .post('/')
    .send({ file_id: 'f1', agent_id: 'agent_x', tool_resource: 'file_search', assistant_id: 'a' });
  expect(body).toEqual({ file_id: 'f1', endpoint: 'agents', message_file: 'true' });
});

const GiB = 1024 ** 3;

/** An upload of `sizes` bytes as the reader before the guard leaves it: written, and named on the request. */
const written = (size) => {
  const path = join(mkdtempSync(join(tmpdir(), 'outsider-upload-')), 'file');
  writeFileSync(path, 'x');
  const server = express.Router().use((req, _res, next) => {
    req.file = { path, size };
    next();
  }, outsiderFiles);
  return { path, send: () => request(app(server, sam)).post('/').send({}) };
};

it('refuses before it is written what cannot fit, and leaves removal open', async () => {
  mockGetFiles.mockResolvedValue([{ bytes: GiB - 100 * 1024 }]);
  const room = () => request(app(outsiderRoom, sam)).post('/');
  expect((await room().send('x'.repeat(50 * 1024))).status).toBe(200);
  expect((await room().send('x'.repeat(200 * 1024))).status).toBe(413);
  expect(mockGetFiles).toHaveBeenLastCalledWith({ user: sam.id }, null, { bytes: 1 });
  mockGetFiles.mockResolvedValue([{ bytes: GiB }]);
  expect((await request(app(outsiderFiles, sam)).delete('/').send({})).status).toBe(200);
});

it('removes a refused upload from the disk, on a full space and on a failure', async () => {
  mockGetFiles.mockResolvedValue([{ bytes: GiB - 10 }]);
  const fits = written(10);
  expect((await fits.send()).status).toBe(200);
  expect(existsSync(fits.path)).toBe(true);
  const over = written(11);
  expect((await over.send()).status).toBe(413);
  expect(existsSync(over.path)).toBe(false);
  mockGetFiles.mockRejectedValue(new Error('no database'));
  const failed = written(1);
  expect((await failed.send()).status).toBe(500);
  expect(existsSync(failed.path)).toBe(false);
});

it('sets nothing aside for a client that has already gone, whose response never closes again', async () => {
  const path = join(mkdtempSync(join(tmpdir(), 'outsider-upload-')), 'file');
  writeFileSync(path, 'x');
  const next = jest.fn();
  await outsiderFiles(
    { user: sam, method: 'POST', body: {}, file: { path, size: GiB } },
    { destroyed: true },
    next,
  );
  expect(next).not.toHaveBeenCalled();
  expect(existsSync(path)).toBe(false);
  mockGetFiles.mockResolvedValue([]);
  expect((await written(1).send()).status).toBe(200);
});

it('judges uploads at the same time together, whichever head takes each', async () => {
  let answer;
  const asked = new Promise((resolve) => (answer = resolve));
  mockGetFiles.mockReturnValue(asked);
  /* Each `written` is a head of its own: nothing is shared between them but the database. */
  const both = [written(6), written(6)];
  const sent = Promise.all(both.map((upload) => upload.send()));
  while (mockGetFiles.mock.calls.length < 2) {
    await new Promise((resolve) => setImmediate(resolve));
  }
  expect(await setAside()).toHaveLength(2);
  answer([{ bytes: GiB - 10 }]);
  const statuses = (await sent).map((res) => res.status);
  expect(statuses).toContain(413);
  expect(both.filter((upload) => existsSync(upload.path)).length).toBeLessThan(2);
  /* Given back once answered. */
  while ((await setAside()).length > 0) {
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
});

it('stops counting a reservation no answer ended', async () => {
  await mongoose.connection
    .collection('users')
    .updateOne(
      { _id: new mongoose.Types.ObjectId(sam.id) },
      { $set: { uploadRoom: [{ id: 'lost', bytes: GiB, at: Date.now() - 2 * 60 * 60 * 1000 }] } },
    );
  mockGetFiles.mockResolvedValue([]);
  expect((await written(1).send()).status).toBe(200);
});

it('leaves a member’s request as it came', async () => {
  const member = { id: sam.id, role: 'USER' };
  expect((await request(app(outsiderTurn, member)).post('/').send(BODY)).body).toEqual(BODY);
  expect((await request(app(outsiderFiles, member)).post('/').send(BODY)).body).toEqual(BODY);
});

it('answers with a model of a vendor they hold a key of, whatever is named', async () => {
  mockHoldings.mockResolvedValue(['vendor-openai']);
  expect(await chooseModel(sam, 'gpt-5.6-luna')).toEqual({
    provider: 'openAI',
    model: 'gpt-5.6-luna',
  });
  for (const asked of ['claude-opus-5', 'gpt-4o', undefined]) {
    expect(await chooseModel(sam, asked)).toEqual({ provider: 'openAI', model: 'gpt-5.6-terra' });
  }
});

it('resumes a paused run on the model it paused on, or not at all', async () => {
  mockHoldings.mockResolvedValue(['vendor-openai']);
  const req = { user: sam, body: {} };
  await outsiderTurnAgent(req);
  /* Saved with the pause, so the answer is compared with it and put back on it. */
  expect(req.body.model).toBe('gpt-5.6-terra');

  mockHoldings.mockResolvedValue(['vendor-anthropic', 'vendor-openai']);
  const resumed = { user: sam, body: { ...req.body }, resumeReplayed: true };
  expect(await outsiderTurnAgent(resumed)).toEqual({
    provider: 'openAI',
    model: 'gpt-5.6-terra',
  });

  mockHoldings.mockResolvedValue(['vendor-anthropic']);
  await expect(outsiderTurnAgent(resumed)).rejects.toThrow(/own_key_needed/);
});

it('says a key is needed where they hold none, one of the installation’s included', async () => {
  mockHoldings.mockResolvedValue(['claude']);
  await expect(chooseModel(sam, 'claude-opus-5')).rejects.toMatchObject({
    message: expect.stringContaining('own_key_needed'),
  });
});

it('runs the model the picker chose, kept with a new chat and read from a saved one, only among their keys', async () => {
  mockHoldings.mockResolvedValue(['vendor-anthropic']);
  const turn = async (body) => (await request(app(outsiderTurn, sam)).post('/').send(body)).body;
  const haiku = 'vendor-anthropic/claude-haiku-4-5';

  expect(await turn({ text: 't', modelOverride: haiku })).toMatchObject({
    model: 'claude-haiku-4-5',
    modelOverride: haiku,
  });

  /* A saved chat keeps its own choice; the body has no say and nothing is written back. */
  mockGetConvo.mockResolvedValue({ modelOverride: haiku });
  const saved = await turn({
    text: 't',
    conversationId: 'c1',
    modelOverride: 'vendor-anthropic/claude-opus-5',
  });
  expect(saved.model).toBe('claude-haiku-4-5');
  expect(saved).not.toHaveProperty('modelOverride');
  expect(mockGetConvo).toHaveBeenCalledWith(sam.id, 'c1');

  /* A vendor they hold no key of, or a model of none, is not theirs to pick. */
  for (const other of ['vendor-openai/gpt-5.6', 'vendor-anthropic/gpt-4o', 'anthropic/x']) {
    const refused = await turn({ text: 't', modelOverride: other });
    expect(refused).not.toHaveProperty('model');
    expect(refused).not.toHaveProperty('modelOverride');
  }
});
