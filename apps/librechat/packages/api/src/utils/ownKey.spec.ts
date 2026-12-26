/**
 * TENANT-ONLY. A person's own API key in the model client: theirs alone, nothing else spent in its place, and its refusal said without the
 * provider's words.
 */
import { initializeAnthropic } from '../endpoints/anthropic/initialize';
import { initializeOpenAI } from '../endpoints/openai/initialize';
import {
  createTerminalRunErrorObserver,
  getUserFacingGenerationError,
} from '../agents/failures/terminal';
import { ownKeyCallback, ownKeyFor, ownKeyRefusalCode } from './ownKey';
import { setTenantPlaceholderResolver } from './tenantPlaceholders';
import type { ProviderInitializeParams } from '~/types';

const INSTALLATION = 'sk-installation';
const ANN = { id: 'u-ann', email: 'ann@example.com' };
const BOB = { id: 'u-bob', email: 'bob@example.com' };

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

beforeEach(() => {
  process.env.TENANT_MODEL_PROVIDERS = JSON.stringify(MAP);
  process.env.TENANT_SETTINGS_URL = 'http://127.0.0.1:1';
  process.env.TENANT_SETTINGS_API_KEY = 'service-bearer';
  process.env.ANTHROPIC_API_KEY = INSTALLATION;
  process.env.OPENAI_API_KEY = INSTALLATION;
  setTenantPlaceholderResolver((value, user) =>
    value.replace('{{VERA_IDENTITY:settings}}', `${user?.email}`),
  );
  keys = { [ANN.email]: { own: true, key: 'sk-ann-own' } };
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
  it('pays their calls and nobody else’s', async () => {
    const [hers, his] = await Promise.all([anthropic(ANN), anthropic(BOB)]);
    expect(hers.llmConfig).toMatchObject({ apiKey: 'sk-ann-own' });
    expect(his.llmConfig).toMatchObject({ apiKey: INSTALLATION });
    expect(asked.sort()).toEqual([
      'ann@example.com provider=claude',
      'bob@example.com provider=claude',
    ]);
    const openai = await initializeOpenAI(params(ANN, 'openAI', 'gpt-5'));
    expect(openai.llmConfig).toMatchObject({ apiKey: 'sk-ann-own' });
  });

  it('is not spent once switched off mid-chat, and nothing is spent in its place', async () => {
    await expect(anthropic(ANN)).resolves.toBeDefined();
    keys[ANN.email] = { own: true, off: true, reason: 'permission' };
    const refused = await anthropic(ANN).catch((error: Error) => error);
    expect(refused).toBeInstanceOf(Error);
    expect(getUserFacingGenerationError(refused, undefined, 'failed')).toContain('own_key_off');
  });

  it('is not asked about for a guest, an unlisted provider kind or without a Settings service', async () => {
    await expect(
      ownKeyFor({ user: { ...ANN, role: 'GUEST' }, endpoint: 'anthropic' }),
    ).resolves.toBeUndefined();
    await expect(ownKeyFor({ user: ANN, endpoint: 'bedrock' })).resolves.toBeUndefined();
    delete process.env.TENANT_SETTINGS_URL;
    await expect(ownKeyFor({ user: ANN, endpoint: 'anthropic' })).resolves.toBeUndefined();
    expect(asked).toEqual([]);
  });

  it('waits for a service that is restarting, and refuses one that cannot say', async () => {
    jest
      .spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(new Response('', { status: 503 }))
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ own: true, key: 'sk-ann-own' }), { status: 200 }),
      );
    await expect(ownKeyFor({ user: ANN, endpoint: 'anthropic' })).resolves.toBe('sk-ann-own');
    jest.spyOn(globalThis, 'fetch').mockResolvedValueOnce(new Response('', { status: 401 }));
    await expect(ownKeyFor({ user: ANN, endpoint: 'anthropic' })).rejects.toThrow(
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
