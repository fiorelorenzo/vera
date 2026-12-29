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
jest.mock('~/models', () => ({
  getFiles: (...args) => mockGetFiles(...args),
  getConvo: (...args) => mockGetConvo(...args),
}));

const express = require('express');
const request = require('supertest');
const { outsiderTurn, outsiderFiles, chooseModel } = require('../outsiderTurn');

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

beforeEach(() => {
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
  const { body } = await request(app(outsiderFiles, sam))
    .post('/')
    .send({ file_id: 'f1', agent_id: 'agent_x', tool_resource: 'file_search', assistant_id: 'a' });
  expect(body).toEqual({ file_id: 'f1', endpoint: 'agents', message_file: 'true' });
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
