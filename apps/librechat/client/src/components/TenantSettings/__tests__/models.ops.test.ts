import { EMPTY_STAGED, stage } from '../ops';
import type { CredentialRow } from '../types';
import {
  buildAddProviderRequest,
  buildRemoveProviderRequest,
  buildReplaceKeyRequest,
  credentialName,
  keyChangedSinceTest,
  keyState,
  kindBlock,
  labelProblem,
  modelGroups,
  modelIdProblem,
  newCredentialRef,
  normalizeKey,
  parseLimit,
  priceFrom,
  providerIdFor,
  providersOf,
  readyModels,
  refLabel,
  roleModels,
  roleModelsPath,
  splitRef,
  toggleOffered,
  usesOfModel,
  usesOfProvider,
  withModel,
} from '../models/ops';

const config = {
  voices: [
    { id: 'main', label: 'Main', model: 'claude/claude-opus-5' },
    { id: 'side', label: 'Side', model: 'local/llama-3' },
  ],
  credentials: { CONN_LOCAL_KEY: 'conn_local_key.secret', ANTHROPIC_API_KEY: 'anthropic.secret' },
  servers: [],
  roles: [
    { name: 'Admins', admin: true, members: [] },
    { name: 'Staff', members: [], models: ['claude/claude-haiku-5', 'local/llama-3'] },
  ],
  access: { member: { models: ['local/llama-3'] } },
  models: {
    providers: [
      {
        id: 'claude',
        kind: 'anthropic',
        label: 'Claude',
        models: [
          { id: 'claude-opus-5', label: 'Opus' },
          { id: 'claude-haiku-5', label: 'Haiku' },
        ],
      },
      {
        id: 'local',
        kind: 'openai-compatible',
        label: 'Local',
        baseURL: 'https://llm.example.com/v1',
        credential: 'CONN_LOCAL_KEY',
        models: [
          { id: 'llama-3', label: 'Llama' },
          { id: 'org/model-x', label: 'X' },
        ],
      },
    ],
    routing: { chat: 'claude/claude-opus-5', memoryAgent: 'claude/claude-haiku-5' },
    titles: { language: 'conversation' },
    services: {
      titles: { model: 'claude/claude-haiku-5' },
      translation: { model: 'local/llama-3' },
    },
  },
};

const row = (over: Partial<CredentialRow>): CredentialRow => ({
  ref: 'ANTHROPIC_API_KEY',
  set: true,
  updatedAt: null,
  source: 'vault',
  editable: true,
  reason: null,
  usedBy: [],
  ...over,
});

describe('references', () => {
  it('splits at the first slash, so a model id may hold one', () => {
    expect(splitRef('local/org/model-x')).toEqual({ providerId: 'local', modelId: 'org/model-x' });
    expect(splitRef('nothing')).toBeNull();
    expect(splitRef('/x')).toBeNull();
    expect(splitRef('x/')).toBeNull();
    expect(splitRef(4)).toBeNull();
  });

  it('names a model by its label and provider, and leaves a reference nothing lists as it is', () => {
    expect(refLabel(config, 'local/org/model-x')).toBe('Local: X');
    expect(refLabel(config, 'local/org/model-x', false)).toBe('X');
    expect(refLabel(config, 'gone/model')).toBe('gone/model');
    expect(refLabel(config, 'plain text')).toBe('plain text');
  });

  it('lists every model as a reference, in provider order', () => {
    const refs = modelGroups(providersOf(config)).flatMap((g) => g.models.map((m) => m.ref));
    expect(refs).toEqual([
      'claude/claude-opus-5',
      'claude/claude-haiku-5',
      'local/llama-3',
      'local/org/model-x',
    ]);
  });
});

describe('a provider key', () => {
  it("reads the provider's own credential, else its kind's default, and none for a kind without one", () => {
    expect(credentialName(config.models.providers[0])).toBe('ANTHROPIC_API_KEY');
    expect(credentialName(config.models.providers[1])).toBe('CONN_LOCAL_KEY');
    expect(credentialName({ kind: 'bedrock' })).toBeNull();
  });

  it('is set, missing, or not needed', () => {
    const [claude, local] = config.models.providers;
    expect(keyState(claude, [row({})])).toBe('set');
    expect(keyState(claude, [row({ set: false })])).toBe('unset');
    expect(keyState(claude, [])).toBe('unset');
    expect(keyState(local, [row({ ref: 'CONN_LOCAL_KEY' })])).toBe('set');
    expect(keyState({ kind: 'bedrock', id: 'aws' }, [])).toBe('none');
    expect(keyState({ kind: 'subscription', service: 'claude', id: 'plan' }, [])).toBe('none');
  });

  it('changed since the last test only when the key was written after it', () => {
    const test = { at: '2026-10-22T10:00:00.000Z', ok: true };
    expect(keyChangedSinceTest(row({ updatedAt: '2026-10-22T11:00:00.000Z' }), test)).toBe(true);
    expect(keyChangedSinceTest(row({ updatedAt: '2026-10-22T09:00:00.000Z' }), test)).toBe(false);
    expect(keyChangedSinceTest(row({ updatedAt: null }), test)).toBe(false);
    expect(keyChangedSinceTest(row({ updatedAt: '2026-10-22T11:00:00.000Z' }), undefined)).toBe(
      false,
    );
  });

  it('sends a vertex service account as one line and every other key trimmed', () => {
    const pasted = '{\n  "type": "service_account",\n  "project_id": "p"\n}';
    expect(normalizeKey('vertex', pasted)).toBe('{"type":"service_account","project_id":"p"}');
    expect(normalizeKey('vertex', '  not json  ')).toBe('not json');
    expect(normalizeKey('anthropic', '  sk-x \n')).toBe('sk-x');
    expect(normalizeKey('openai-compatible', '{"a": 1}')).toBe('{"a": 1}');
  });
});

describe('which kinds may be added', () => {
  const providers = config.models.providers;
  it('refuses a kind that is already there', () => {
    expect(kindBlock('anthropic', providers)).toBe('present');
    expect(kindBlock('openai', providers)).toBeNull();
    expect(kindBlock('bedrock', providers)).toBeNull();
  });

  it('refuses a kind that would share the one Anthropic connection of a provider that is there', () => {
    expect(kindBlock('vertex', providers)).toBe('shared');
    expect(kindBlock('vertex', [{ id: 'g', kind: 'omp-gateway' }])).toBe('shared');
    expect(kindBlock('anthropic', [{ id: 'g', kind: 'omp-gateway' }])).toBe('shared');
  });

  it('lets any number of custom services be added', () => {
    expect(kindBlock('openai-compatible', providers)).toBeNull();
  });

  it('lets a plan of either service sit beside anything, a Claude plan beside an Anthropic key included', () => {
    const codex = { id: 'p', kind: 'subscription', service: 'codex' };
    const claude = { id: 'c', kind: 'subscription', service: 'claude' };
    // The anthropic provider of this fixture holds the built-in Anthropic endpoint; a plan is a custom endpoint of its own.
    expect(kindBlock('subscription', providers)).toBeNull();
    expect(kindBlock('subscription', [codex, claude])).toBeNull();
    // A key, Vertex or the gateway is still one of three that share the built-in endpoint, plan or not.
    expect(kindBlock('anthropic', [claude])).toBeNull();
    expect(kindBlock('vertex', [claude])).toBeNull();
    expect(kindBlock('vertex', [claude, { id: 'k', kind: 'anthropic' }])).toBe('shared');
    expect(kindBlock('openai', [claude])).toBeNull();
  });
});

describe('provider ids', () => {
  it("is the kind's own name for a built-in kind, numbered when taken", () => {
    expect(providerIdFor('openai', 'Whatever', [])).toBe('openai');
    expect(providerIdFor('bedrock', 'x', ['bedrock'])).toBe('bedrock-2');
  });

  it('comes from the name for a custom service, never a name LibreChat keeps', () => {
    expect(providerIdFor('openai-compatible', 'Our Llama Box', [])).toBe('our-llama-box');
    expect(providerIdFor('openai-compatible', 'Google', [])).toBe('google-2');
    expect(providerIdFor('openai-compatible', 'Agents', [])).toBe('agents-2');
    expect(providerIdFor('openai-compatible', '3Dgen', [])).toBe('p-3dgen');
    expect(providerIdFor('openai-compatible', 'Local', ['local'])).toBe('local-2');
    expect(providerIdFor('openai-compatible', 'é', [])).toBe('');
    expect(providerIdFor('subscription', 'Claude plan', [])).toBe('claude-plan');
    expect(providerIdFor('subscription', 'Claude plan', ['claude-plan'])).toBe('claude-plan-2');
    expect(providerIdFor('subscription', 'Google', [])).toBe('google-2');
    expect(providerIdFor('openai-compatible', 'Mødel Åpp', [])).toMatch(/^[a-z][a-z0-9-]*$/);
  });

  it('judges a name and a model id by what a person can see', () => {
    expect(labelProblem('  ')).toBe('empty');
    expect(labelProblem('x'.repeat(61))).toBe('long');
    expect(labelProblem('Claude')).toBeNull();
    expect(modelIdProblem('', [])).toBe('empty');
    expect(modelIdProblem('a b', [])).toBe('space');
    expect(modelIdProblem('a', ['a'])).toBe('taken');
    expect(modelIdProblem('org/model', ['a'])).toBeNull();
  });
});

describe('the models a dialog sends', () => {
  it('keeps only complete rows, each id once', () => {
    expect(
      readyModels([
        { id: ' a ', label: '  Model   A ' },
        { id: 'a', label: 'Again' },
        { id: 'b', label: '' },
        { id: '', label: 'No id' },
        { id: 'has space', label: 'x' },
        { id: 'org/c', label: 'C' },
      ]),
    ).toEqual([
      { id: 'a', label: 'Model A' },
      { id: 'org/c', label: 'C' },
    ]);
  });

  it('adds an offered model as a row and takes it away again, never touching a typed row', () => {
    const typed = [{ id: 'mine', label: 'Mine' }];
    const added = toggleOffered(typed, { id: 'm1', label: 'M one' });
    expect(added).toEqual([...typed, { id: 'm1', label: 'M one' }]);
    expect(toggleOffered(added, { id: 'm1' })).toEqual(typed);
    expect(toggleOffered([{ id: '', label: '' }], { id: 'm2' })).toEqual([
      { id: 'm2', label: 'm2' },
    ]);
  });

  it('reads a price from four texts: none, a full one, or a problem that is never stored', () => {
    const blank = { input: '', output: '', cacheRead: '', cacheWrite: '' };
    expect(priceFrom(blank)).toEqual({ kind: 'none' });
    expect(priceFrom({ ...blank, input: '3', output: '15,5' })).toEqual({
      kind: 'price',
      price: { input: 3, output: 15.5 },
    });
    expect(priceFrom({ input: '3', output: '15', cacheRead: '0.3', cacheWrite: '3.75' })).toEqual({
      kind: 'price',
      price: { input: 3, output: 15, cacheRead: 0.3, cacheWrite: 3.75 },
    });
    expect(priceFrom({ ...blank, input: '3' })).toEqual({ kind: 'problem', problem: 'both' });
    expect(priceFrom({ ...blank, input: '-1', output: '2' })).toEqual({
      kind: 'problem',
      problem: 'bad',
    });
    expect(priceFrom({ ...blank, input: 'abc', output: '2' })).toEqual({
      kind: 'problem',
      problem: 'bad',
    });
  });

  it("changes one model's label or price and takes a price away with null", () => {
    const models = [
      { id: 'a', label: 'A', price: { input: 1, output: 2 } },
      { id: 'b', label: 'B' },
    ];
    expect(withModel(models, 'a', { label: 'A2' })[0]).toEqual({
      id: 'a',
      label: 'A2',
      price: { input: 1, output: 2 },
    });
    expect(withModel(models, 'a', { price: null })[0]).toEqual({ id: 'a', label: 'A' });
    expect(withModel(models, 'b', { price: { input: 5, output: 6 } })[1].price).toEqual({
      input: 5,
      output: 6,
    });
    expect(models[0].price).toEqual({ input: 1, output: 2 });
  });

  it('reads a token limit only as a whole number above zero', () => {
    expect(parseLimit('200000')).toBe(200000);
    expect(parseLimit(' 8 ')).toBe(8);
    // The grouping a person reads in the field is accepted back, in either language's separator.
    for (const grouped of ['1.000.000', '1,000,000', '1 000 000']) {
      expect(parseLimit(grouped)).toBe(1000000);
    }
    for (const bad of ['', '0', '-5', '1.5', '1e3', 'abc', '1234567890', '1.00']) {
      expect(parseLimit(bad)).toBeNull();
    }
  });
});

describe('what uses a model', () => {
  it('finds voices, routing and services by provider and by model', () => {
    expect(usesOfProvider(config, 'claude')).toEqual([
      { kind: 'voice', voice: 'main' },
      { kind: 'chat' },
      { kind: 'memory' },
      { kind: 'service', id: 'titles' },
    ]);
    expect(usesOfProvider(config, 'local')).toEqual([
      { kind: 'voice', voice: 'side' },
      { kind: 'service', id: 'translation' },
    ]);
    expect(usesOfModel(config, 'claude', 'claude-haiku-5')).toEqual([
      { kind: 'memory' },
      { kind: 'service', id: 'titles' },
    ]);
    expect(usesOfModel(config, 'local', 'llama-3')).toEqual([
      { kind: 'voice', voice: 'side' },
      { kind: 'service', id: 'translation' },
    ]);
    expect(usesOfModel(config, 'local', 'org/model-x')).toEqual([]);
    expect(usesOfProvider(config, 'nobody')).toEqual([]);
  });
});

describe('the request that adds a provider', () => {
  const KEY = 'sk-super-secret-123';
  const input = {
    kind: 'openai-compatible' as const,
    id: 'my-box',
    label: '  My   box ',
    baseURL: ' https://llm.example.com/v1 ',
    models: [{ id: 'm', label: 'M' }],
    ref: 'CONN_MY_BOX_KEY',
    key: `  ${KEY} `,
    revision: 'rev1',
  };

  it('names the new credential in the map, sets the provider to it and carries the key only in the credentials list', () => {
    const request = buildAddProviderRequest(input);
    expect(request.ops).toEqual([
      { op: 'set', path: ['credentials', 'CONN_MY_BOX_KEY'], value: 'conn_my_box_key.secret' },
      {
        op: 'append',
        path: ['models', 'providers'],
        value: {
          id: 'my-box',
          kind: 'openai-compatible',
          label: 'My box',
          credential: 'CONN_MY_BOX_KEY',
          baseURL: 'https://llm.example.com/v1',
          models: [{ id: 'm', label: 'M' }],
        },
      },
    ]);
    expect(request.credentials).toEqual([{ ref: 'CONN_MY_BOX_KEY', action: 'set', value: KEY }]);
    expect(request.expectedRevision).toBe('rev1');
    expect(JSON.stringify(request.ops)).not.toContain(KEY);
  });

  it('sends nothing about a key or an address for bedrock, and a region where it is needed', () => {
    const request = buildAddProviderRequest({
      kind: 'bedrock',
      id: 'bedrock',
      label: 'Bedrock',
      baseURL: 'https://ignored.example.com',
      region: ' eu-west-1 ',
      models: [{ id: 'eu.x', label: 'X' }],
      ref: null,
      key: 'ignored',
      revision: 'r',
    });
    expect(request.credentials).toEqual([]);
    expect(request.ops).toEqual([
      {
        op: 'append',
        path: ['models', 'providers'],
        value: {
          id: 'bedrock',
          kind: 'bedrock',
          label: 'Bedrock',
          region: 'eu-west-1',
          models: [{ id: 'eu.x', label: 'X' }],
        },
      },
    ]);
  });

  it('sends a pasted vertex service account as one line', () => {
    const request = buildAddProviderRequest({
      kind: 'vertex',
      id: 'vertex',
      label: 'Vertex',
      region: 'europe-west1',
      models: [{ id: 'c', label: 'C' }],
      ref: 'CONN_VERTEX_KEY',
      key: '{\n "type": "service_account"\n}',
      revision: 'r',
    });
    expect(request.credentials).toEqual([
      { ref: 'CONN_VERTEX_KEY', action: 'set', value: '{"type":"service_account"}' },
    ]);
  });

  it('generates a CONN_ name that is free and fits the credential pattern', () => {
    const ref = newCredentialRef('my-box', config, [row({ ref: 'CONN_MY_BOX_KEY' })]);
    expect(ref).toBe('CONN_MY_BOX_KEY_2');
    expect(newCredentialRef('x'.repeat(40), config, [])).toMatch(/^CONN_[A-Z0-9_]{1,50}$/);
    expect(newCredentialRef('my-box', config, [])).toBe('CONN_MY_BOX_KEY');
  });
});

describe('the request that replaces a key', () => {
  it('writes the value under the credential own name with no change to the map', () => {
    const request = buildReplaceKeyRequest('anthropic', 'ANTHROPIC_API_KEY', ' new-key ', 'rev9');
    expect(request).toEqual({
      ops: [],
      credentials: [{ ref: 'ANTHROPIC_API_KEY', action: 'set', value: 'new-key' }],
      expectedRevision: 'rev9',
    });
  });
});

describe('the request that removes a provider', () => {
  it("takes the provider's models off the role lists, then the provider, then the head's own key", () => {
    const request = buildRemoveProviderRequest(config, 'local', 'rev2');
    expect(request.ops).toEqual([
      { op: 'set', path: ['roles', 1, 'models'], value: ['claude/claude-haiku-5'] },
      { op: 'set', path: ['access', 'member', 'models'], value: [] },
      { op: 'unset', path: ['models', 'providers', 1] },
      { op: 'unset', path: ['credentials', 'CONN_LOCAL_KEY'] },
    ]);
    expect(request.credentials).toEqual([{ ref: 'CONN_LOCAL_KEY', action: 'remove' }]);
    expect(request.expectedRevision).toBe('rev2');
  });

  it("leaves an installation's own key alone, and a key another provider or a connector still uses", () => {
    const claude = buildRemoveProviderRequest(config, 'claude', 'r');
    expect(claude.credentials).toEqual([]);
    expect(claude.ops.some((op) => op.path[0] === 'credentials')).toBe(false);
    const shared = {
      ...config,
      servers: [{ name: 'crm', auth: { kind: 'header', ref: 'CONN_LOCAL_KEY' } }],
    };
    expect(buildRemoveProviderRequest(shared, 'local', 'r').credentials).toEqual([]);
  });

  it('throws for a provider that is not there', () => {
    expect(() => buildRemoveProviderRequest(config, 'nobody', 'r')).toThrow(/nobody/);
  });
});

describe('role lists', () => {
  it('lives under the role by its index and under the member role', () => {
    expect(roleModelsPath(1)).toEqual(['roles', 1, 'models']);
    expect(roleModelsPath('member')).toEqual(['access', 'member', 'models']);
  });

  it('reads what is staged over what is saved, and an unset list as empty', () => {
    expect(roleModels(config, EMPTY_STAGED, 1)).toEqual(['claude/claude-haiku-5', 'local/llama-3']);
    expect(roleModels(config, EMPTY_STAGED, 0)).toEqual([]);
    const staged = stage(EMPTY_STAGED, config, ['roles', 1, 'models'], ['local/llama-3']);
    expect(roleModels(config, staged, 1)).toEqual(['local/llama-3']);
  });
});
