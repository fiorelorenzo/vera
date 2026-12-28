/**
 * TENANT-ONLY. A person's own API key in the model client: theirs alone, nothing else spent in its place, asked about only for the people who
 * added one, its rows marked as theirs, and its refusal said without the provider's words.
 */
import mongoose from 'mongoose';
import { MongoMemoryServer } from 'mongodb-memory-server';
import { createModels } from '@librechat/data-schemas';
import type { IUser } from '@librechat/data-schemas';
import type { ProviderInitializeParams } from '~/types';
import {
  forgetOwnKeyHolder,
  syncOwnKeyHolders,
  noteOwnKeyHolder,
  ownKeyHoldings,
  ownKeyCallback,
  ownKeyFor,
  ownKeyRefusalCode,
} from './ownKey';
import {
  createTerminalRunErrorObserver,
  getUserFacingGenerationError,
} from '../agents/failures/terminal';
import { initializeAnthropic } from '../endpoints/anthropic/initialize';
import { initializeOpenAI } from '../endpoints/openai/initialize';
import { setTenantPlaceholderResolver } from './tenantPlaceholders';
import { ledgerTags } from '../agents/ledger';
import { createSafeUser } from './env';

const INSTALLATION = 'sk-installation';
const IDS = { ann: '6'.repeat(24), bob: '7'.repeat(24) };
/** A person as one request loads them: a fresh object each time. */
const ann = () => ({ id: IDS.ann, email: 'ann@example.com' });
const bob = () => ({ id: IDS.bob, email: 'bob@example.com' });

const MAP = {
  anthropic: { 'claude-sonnet-5': { providerId: 'claude', providerKind: 'anthropic' } },
  openAI: { 'gpt-5': { providerId: 'openai', providerKind: 'openai' } },
};

const ENV = [
  'TENANT_MODEL_PROVIDERS',
  'TENANT_SETTINGS_URL',
  'TENANT_SETTINGS_API_KEY',
  'ANTHROPIC_API_KEY',
  'OPENAI_API_KEY',
] as const;
const saved = ENV.map((name) => [name, process.env[name]] as const);

/** What the Settings service says of each person's key: by email, per provider. */
let keys: Record<string, object>;
let asked: string[];
let mongo: MongoMemoryServer;

beforeAll(async () => {
  mongo = await MongoMemoryServer.create();
  await mongoose.connect(mongo.getUri());
  createModels(mongoose);
}, 60_000);

afterAll(async () => {
  await mongoose.disconnect();
  await mongo.stop();
});

beforeEach(async () => {
  process.env.TENANT_MODEL_PROVIDERS = JSON.stringify(MAP);
  process.env.TENANT_SETTINGS_URL = 'http://127.0.0.1:1';
  process.env.TENANT_SETTINGS_API_KEY = 'service-bearer';
  process.env.ANTHROPIC_API_KEY = INSTALLATION;
  process.env.OPENAI_API_KEY = INSTALLATION;
  setTenantPlaceholderResolver((value, user) =>
    value.replace('{{VERA_IDENTITY:own-key}}', `${user?.email}`),
  );
  const User = mongoose.models.User as mongoose.Model<IUser>;
  await User.deleteMany({});
  await User.collection.insertMany(
    [ann(), bob()].map(({ id, email }) => ({
      _id: new mongoose.Types.ObjectId(id),
      email,
      role: 'USER',
    })),
  );
  await noteOwnKeyHolder(IDS.ann, ['claude', 'openai']);
  keys = { 'ann@example.com': { own: true, key: 'sk-ann-own' } };
  asked = [];
  jest.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
    const email = (init?.headers as Record<string, string>)['x-vera-identity'];
    asked.push(`${email} ${String(input).split('?')[1]}`);
    return new Response(JSON.stringify(keys[email] ?? { own: false }), { status: 200 });
  });
});

afterEach(() => {
  jest.restoreAllMocks();
  for (const [name, value] of saved) {
    if (value === undefined) {
      delete process.env[name];
    } else {
      process.env[name] = value;
    }
  }
});

const params = (user: object, endpoint: string, model: string): ProviderInitializeParams =>
  ({
    req: { user, body: {}, config: {} },
    endpoint,
    model_parameters: { model },
    db: { getUserKey: jest.fn(), getUserKeyValues: jest.fn() },
  }) as unknown as ProviderInitializeParams;

const anthropic = (user: object) =>
  initializeAnthropic(params(user, 'anthropic', 'claude-sonnet-5'));

describe('a person’s own API key', () => {
  it('learns at start who keeps a key, asking until the service answers, and only adds notes', async () => {
    const fetch = jest
      .spyOn(globalThis, 'fetch')
      .mockRejectedValueOnce(new Error('connect ECONNREFUSED'))
      .mockResolvedValueOnce(new Response('', { status: 503 }))
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            holders: [
              { userId: IDS.bob, providers: ['claude'] },
              { userId: IDS.ann, providers: ['gemini'] },
              { userId: '8'.repeat(24), providers: ['claude'] },
            ],
          }),
        ),
      );
    await syncOwnKeyHolders({ firstRetryMs: 1 });
    expect(fetch).toHaveBeenCalledTimes(3);
    expect(String(fetch.mock.calls[2][0])).toBe('http://127.0.0.1:1/v1/accounts/own-key-holders');
    expect(fetch.mock.calls[2][1]?.headers).toEqual({
      accept: 'application/json',
      authorization: 'Bearer service-bearer',
    });
    expect(await ownKeyHoldings(IDS.bob)).toEqual(['claude']);
    expect(await ownKeyHoldings(IDS.ann)).toEqual(['claude', 'openai', 'gemini']);
    /* Somebody the head does not know gets no record made for them. */
    expect(await mongoose.models.User.countDocuments({})).toBe(2);
  });

  it('pays their calls, and the service is never asked about somebody who added none', async () => {
    const [hers, his] = await Promise.all([anthropic(ann()), anthropic(bob())]);
    expect(hers.llmConfig).toMatchObject({ apiKey: 'sk-ann-own' });
    expect(his.llmConfig).toMatchObject({ apiKey: INSTALLATION });
    expect(asked).toEqual(['ann@example.com provider=claude']);
    const openai = await initializeOpenAI(params(ann(), 'openAI', 'gpt-5'));
    expect(openai.llmConfig).toMatchObject({ apiKey: 'sk-ann-own' });
  });

  it('marks the rows of the provider it answered for, and of no other', async () => {
    const user = ann();
    await anthropic(user);
    const context = { endpoint: 'anthropic', ownKeyProviders: createSafeUser(user).ownKeyAnswered };
    expect(ledgerTags(context, 'claude-sonnet-5').ownKey).toBe(true);
    /* A summary on another endpoint than the voice's is read by its model. */
    expect(ledgerTags(context, 'gpt-5').ownKey).toBeUndefined();
    expect(ledgerTags({ ...context, endpoint: 'openAI' }, 'claude-sonnet-5').ownKey).toBe(true);
  });

  it('never becomes the installation’s key later in the request that used it', async () => {
    const user = ann();
    await anthropic(user);
    const copy = createSafeUser(user);
    await forgetOwnKeyHolder(IDS.ann, 'claude');
    await forgetOwnKeyHolder(IDS.ann, 'openai');
    keys = {};
    await expect(anthropic(user)).rejects.toThrow('own_key_off');
    await expect(ownKeyFor({ user: copy, endpoint: 'anthropic' })).rejects.toThrow('own_key_off');
    /* The next request: the key is gone, and so is the question about it. */
    const next = await anthropic(ann());
    expect(next.llmConfig).toMatchObject({ apiKey: INSTALLATION });
  });

  it('is not spent once switched off mid-chat, and nothing is spent in its place', async () => {
    await expect(anthropic(ann())).resolves.toBeDefined();
    keys['ann@example.com'] = { own: true, off: true, reason: 'permission' };
    const refused = await anthropic(ann()).catch((error: Error) => error);
    expect(refused).toBeInstanceOf(Error);
    expect(getUserFacingGenerationError(refused, undefined, 'failed')).toContain('own_key_off');
  });

  it('is not asked about for a guest, an unlisted provider kind or without a Settings service', async () => {
    await expect(
      ownKeyFor({ user: { ...ann(), role: 'GUEST' }, endpoint: 'anthropic' }),
    ).resolves.toBeUndefined();
    await expect(ownKeyFor({ user: ann(), endpoint: 'bedrock' })).resolves.toBeUndefined();
    delete process.env.TENANT_SETTINGS_URL;
    await expect(ownKeyFor({ user: ann(), endpoint: 'anthropic' })).resolves.toBeUndefined();
    expect(asked).toEqual([]);
  });

  it('waits for a service that is restarting, and refuses one that cannot say', async () => {
    jest
      .spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(new Response('', { status: 503 }))
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ own: true, key: 'sk-ann-own' }), { status: 200 }),
      );
    await expect(ownKeyFor({ user: ann(), endpoint: 'anthropic' })).resolves.toBe('sk-ann-own');
    jest.spyOn(globalThis, 'fetch').mockResolvedValueOnce(new Response('', { status: 401 }));
    await expect(ownKeyFor({ user: ann(), endpoint: 'anthropic' })).rejects.toThrow(
      'own_key_service_away',
    );
  }, 15_000);

  it.each([
    [401, 'Incorrect API key provided: sk-ann***own', 'own_key_refused'],
    [429, 'insufficient_quota: You exceeded your current quota', 'own_key_no_credit'],
    [400, 'Your credit balance is too low to access the API', 'own_key_no_credit'],
  ])(
    'says a %i from the provider as the person’s key, without its words',
    (status, words, code) => {
      const error = Object.assign(new Error(words), { status, error: { message: words } });
      const observer = createTerminalRunErrorObserver({
        logger: { error: jest.fn() },
        source: 'test',
        protectionEnabled: false,
      });
      observer.modelCallback.handleLLMError(error);
      ownKeyCallback.handleLLMError(error);
      expect(ownKeyRefusalCode(error)).toBe(code);
      expect(JSON.stringify([error.message, error.stack, error])).not.toContain(words);
      expect(observer.getUserFacingError(error, () => 'other')).toContain(`"type":"${code}"`);
    },
  );

  it('leaves any other failure to the usual words', () => {
    const error = Object.assign(new Error('Overloaded'), { status: 529 });
    ownKeyCallback.handleLLMError(error);
    expect(ownKeyRefusalCode(error)).toBeUndefined();
    expect(error.message).toBe('Overloaded');
  });
});
