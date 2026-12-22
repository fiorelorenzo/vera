import { EMPTY_STAGED, buildRequest, stage } from '../ops';
import type { Staged } from '../ops';
import type { ModelJob } from '../types';
import type { Account, AccountsAnswer } from '../accounts/types';
import { holdersText } from '../accounts/ops';
import { modelGroups, providersOf } from '../models/ops';
import {
  defaultModel,
  holderName,
  isCandidate,
  payerOf,
  serviceCandidates,
  serviceHolder,
  serviceModel,
  serviceModelPath,
  serviceOfHolder,
  serviceRows,
  splitHolders,
} from '../models/services';
import type { ServiceId } from '../models/kinds';
import type { HolderId } from '../models/services';

const provider = (id: string, kind: string, extra: Record<string, unknown> = {}) => ({
  id,
  kind,
  label: id.toUpperCase(),
  models: [{ id: 'm1', label: `${id} one` }],
  ...extra,
});

const config = {
  models: {
    providers: [
      provider('claude', 'anthropic'),
      provider('gpt', 'openai'),
      provider('plan', 'subscription', { service: 'claude' }),
      provider('chatgpt', 'subscription', { service: 'codex' }),
      provider('bed', 'bedrock', { region: 'eu-west-1' }),
      provider('vtx', 'vertex', { region: 'europe-west1' }),
      provider('box', 'openai-compatible', { baseURL: 'https://box.example/v1' }),
    ],
    routing: { chat: 'claude/m1', memoryAgent: 'claude/m1' },
    services: { research: { model: 'claude/m1' } },
  },
};

/** The same file with the services replaced. */
const withServices = (services: Record<string, unknown>) => ({
  models: { ...config.models, services },
});

const everyModel = (...who: string[]) => who.map((entry) => ({ who: entry, models: ['*'] }));

const account = (over: Partial<Account> = {}): Account => ({
  id: 'claude-ada.json',
  service: 'claude',
  label: 'Ada work',
  email: 'ada@example.com',
  state: 'ok',
  addedAt: null,
  mine: false,
  given: false,
  owner: null,
  name: null,
  grants: everyModel('ada@example.com'),
  windows: [],
  ...over,
});

const answer = (accounts: Account[], over: Partial<AccountsAnswer> = {}): AccountsAnswer => ({
  proxy: { state: 'up' },
  services: [],
  accounts,
  people: ['ada@example.com'],
  serviceHolders: ['service:skills', 'service:research'],
  ...over,
});

const stageModel = (from: Staged, id: ServiceId, ref: string | undefined) =>
  stage(from, config, serviceModelPath(id), ref);

const job = (id: string, fallback: string | null, over: Partial<ModelJob> = {}): ModelJob => ({
  id,
  kind: id,
  path: ['models', 'services', id, 'model'],
  fallback,
  ...over,
});
const JOBS = [
  job('skills', 'gpt/m1', { inactive: 'skills' }),
  job('research', 'gpt/m1'),
  job('titles', 'box/m1'),
  job('cards', 'box/m1'),
  job('quickPrompts', 'box/m1'),
];

describe('the model a service runs on', () => {
  it('stages the chosen model, and back to the default takes only the model out', () => {
    const chosen = stageModel(EMPTY_STAGED, 'research', 'gpt/m1');
    expect(serviceModel(config, chosen, 'research')).toBe('gpt/m1');
    const back = stageModel(chosen, 'research', undefined);
    expect(buildRequest(back, 'r1').ops).toEqual([
      { op: 'unset', path: ['models', 'services', 'research', 'model'] },
    ]);
    expect(serviceModel(config, back, 'research')).toBeUndefined();
    expect(Object.keys(stageModel(EMPTY_STAGED, 'titles', undefined).edits)).toEqual([]);
  });

  it("is Vera's default while the file chooses none, and nothing where the feature is off", () => {
    expect(defaultModel(config, EMPTY_STAGED, 'titles', JOBS)).toBe('box/m1');
    expect(defaultModel(config, EMPTY_STAGED, 'skills', JOBS)).toBeUndefined();
    expect(payerOf(config, EMPTY_STAGED, 'titles', answer([]), JOBS)).toEqual({ kind: 'person' });
    expect(payerOf(config, EMPTY_STAGED, 'skills', answer([]), JOBS)).toEqual({ kind: 'off' });
  });

  it('lets the cards and quick prompts follow a title model chosen now', () => {
    const titles = stageModel(EMPTY_STAGED, 'titles', 'plan/m1');
    for (const id of ['cards', 'quickPrompts'] as const) {
      expect(defaultModel(config, titles, id, JOBS)).toBe('plan/m1');
      expect(defaultModel(config, EMPTY_STAGED, id, JOBS)).toBe('box/m1');
    }
  });

  it('pays a default on a plan with the accounts given to the service', () => {
    const jobs = [job('research', 'plan/m1')];
    const unset = withServices({});
    expect(payerOf(unset, EMPTY_STAGED, 'research', answer([]), jobs)).toEqual({
      kind: 'no_account',
      plan: 'claude',
    });
  });
});

describe('which models a service may be given', () => {
  const catalog = modelGroups(providersOf(config));
  const ids = (service: ServiceId) =>
    serviceCandidates(service, catalog).map((group) => String(group.provider.id));

  it('offers every provider to the services that only have to answer', () => {
    for (const service of ['skills', 'titles'] as const) {
      expect(ids(service)).toEqual(['claude', 'gpt', 'plan', 'chatgpt', 'bed', 'vtx', 'box']);
    }
  });

  it('offers research only a provider with a web search of its own: an API key of three kinds, or a plan', () => {
    expect(ids('research')).toEqual(['claude', 'gpt', 'plan', 'chatgpt']);
    for (const kind of ['bedrock', 'vertex', 'openai-compatible']) {
      const group = catalog.find((g) => g.provider.kind === kind)!;
      expect(isCandidate('research', catalog, group.models[0].ref)).toBe(false);
      expect(isCandidate('titles', catalog, group.models[0].ref)).toBe(true);
    }
    expect(isCandidate('research', catalog, 'plan/m1')).toBe(true);
    expect(isCandidate('research', catalog, undefined)).toBe(false);
  });

  it('drops a provider with no model left', () => {
    const empty = modelGroups([{ ...provider('claude', 'anthropic'), models: [] }]);
    expect(serviceCandidates('titles', empty)).toEqual([]);
  });
});

describe('who pays for a service', () => {
  const plan = (services: Record<string, unknown>) => withServices(services);

  it('is the provider key for a model on an API-key provider, named', () => {
    expect(payerOf(config, EMPTY_STAGED, 'research', answer([]))).toEqual({
      kind: 'key',
      provider: 'CLAUDE',
    });
    expect(payerOf(config, EMPTY_STAGED, 'research', undefined).kind).toBe('key');
  });

  it('is nothing for a service with no model', () => {
    expect(payerOf(config, EMPTY_STAGED, 'skills', answer([]))).toEqual({ kind: 'off' });
  });

  it('is the accounts given to that service for a model on a plan', () => {
    const given = account({
      id: 'a',
      grants: everyModel('ada@example.com', serviceHolder('research')),
    });
    const other = account({ id: 'b', grants: everyModel(serviceHolder('skills')) });
    const wrongPlan = account({
      id: 'c',
      service: 'codex',
      grants: everyModel(serviceHolder('research')),
    });
    const payer = payerOf(
      plan({ research: { model: 'plan/m1' } }),
      EMPTY_STAGED,
      'research',
      answer([given, other, wrongPlan]),
    );
    expect(payer).toEqual({ kind: 'accounts', plan: 'claude', accounts: [given] });
    const codex = payerOf(
      plan({ research: { model: 'chatgpt/m1' } }),
      EMPTY_STAGED,
      'research',
      answer([given, other, wrongPlan]),
    );
    expect(codex).toEqual({ kind: 'accounts', plan: 'codex', accounts: [wrongPlan] });
  });

  it('is a warning when a model on a plan has no account given to it', () => {
    const people = account({ grants: everyModel('ada@example.com') });
    expect(
      payerOf(plan({ skills: { model: 'plan/m1' } }), EMPTY_STAGED, 'skills', answer([people])),
    ).toEqual({
      kind: 'no_account',
      plan: 'claude',
    });
    expect(
      payerOf(plan({ skills: { model: 'plan/m1' } }), EMPTY_STAGED, 'skills', answer([])),
    ).toEqual({
      kind: 'no_account',
      plan: 'claude',
    });
  });

  it('does not guess while the accounts are unread, the proxy is not up, or the caller cannot see holders', () => {
    const file = plan({ skills: { model: 'plan/m1' } });
    expect(payerOf(file, EMPTY_STAGED, 'skills', undefined).kind).toBe('unknown');
    expect(
      payerOf(file, EMPTY_STAGED, 'skills', answer([], { proxy: { state: 'down' } })).kind,
    ).toBe('unknown');
    expect(payerOf(file, EMPTY_STAGED, 'skills', answer([], { people: undefined })).kind).toBe(
      'unknown',
    );
  });

  it('is the person whose chat it is for titles, whatever the model, and never an account', () => {
    expect(
      payerOf(plan({ titles: { model: 'plan/m1' } }), EMPTY_STAGED, 'titles', answer([])),
    ).toEqual({
      kind: 'person',
    });
    expect(
      payerOf(plan({ titles: { model: 'gpt/m1' } }), EMPTY_STAGED, 'titles', answer([])),
    ).toEqual({
      kind: 'person',
    });
    expect(payerOf(plan({}), EMPTY_STAGED, 'titles', answer([]))).toEqual({ kind: 'off' });
  });

  it('follows the staged model', () => {
    const staged = stageModel(EMPTY_STAGED, 'research', 'plan/m1');
    expect(payerOf(config, staged, 'research', answer([])).kind).toBe('no_account');
    expect(payerOf(config, EMPTY_STAGED, 'research', answer([])).kind).toBe('key');
  });
});

describe('the rows of the services table', () => {
  it('are one per service in order, each with its model, what it may take and who pays', () => {
    const rows = serviceRows(config, EMPTY_STAGED, answer([]));
    expect(rows.map((row) => row.id)).toEqual([
      'skills',
      'research',
      'titles',
      'quickPrompts',
      'cards',
    ]);
    expect(rows.map((row) => row.ref)).toEqual([
      undefined,
      'claude/m1',
      undefined,
      undefined,
      undefined,
    ]);
    expect(rows.map((row) => row.payer.kind)).toEqual(['off', 'key', 'off', 'off', 'off']);
    expect(rows[1].candidates.map((group) => String(group.provider.id))).toEqual([
      'claude',
      'gpt',
      'plan',
      'chatgpt',
    ]);
    expect(rows[0].candidates).toHaveLength(7);
  });
});

describe('quick prompts', () => {
  it("are offered every model, and unset they are paid by the title model's provider", () => {
    const rows = serviceRows(
      withServices({ titles: { model: 'gpt/m1' } }),
      EMPTY_STAGED,
      answer([]),
    );
    const quick = rows.find((row) => row.id === 'quickPrompts')!;
    expect(quick.ref).toBeUndefined();
    expect(quick.payer.kind).toBe('key');
    const kinds = quick.candidates.map((group) => String(group.provider.kind));
    expect(kinds).toContain('subscription');
    expect(kinds.length).toBeGreaterThan(0);
  });

  it("on a plan are paid by each person's own account", () => {
    expect(
      payerOf(
        withServices({ titles: { model: 'plan/m1' } }),
        EMPTY_STAGED,
        'quickPrompts',
        answer([]),
      ),
    ).toEqual({ kind: 'person' });
  });
});

describe('approval cards', () => {
  it("unset are paid by the title model's provider, and on a plan by each person's own account", () => {
    const cards = serviceRows(
      withServices({ titles: { model: 'gpt/m1' } }),
      EMPTY_STAGED,
      answer([]),
    ).find((row) => row.id === 'cards')!;
    expect(cards.ref).toBeUndefined();
    expect(cards.payer.kind).toBe('key');
    expect(
      payerOf(withServices({ cards: { model: 'plan/m1' } }), EMPTY_STAGED, 'cards', answer([])),
    ).toEqual({ kind: 'person' });
    expect(payerOf(config, EMPTY_STAGED, 'cards', answer([])).kind).toBe('off');
  });
});

describe('a service as someone an account is given to', () => {
  const nameOf = (id: HolderId) =>
    ({
      skills: 'Learned skills',
      research: 'Web research',
      memory: 'Memory',
      titles: 'Titles',
      quickPrompts: 'Quick prompts',
      cards: 'Approval cards',
    })[id];

  it('is told apart from a person by its prefix, and only for a service that can hold an account', () => {
    expect(serviceHolder('skills')).toBe('service:skills');
    expect(serviceOfHolder('service:skills')).toBe('skills');
    expect(serviceOfHolder('service:memory')).toBe('memory');
    expect(serviceOfHolder('service:titles')).toBeNull();
    expect(serviceOfHolder('service:nothing')).toBeNull();
    expect(serviceOfHolder('ada@example.com')).toBeNull();
  });

  it('reads as the service name, never as the raw holder, and a person as their email', () => {
    expect(holderName('service:research', nameOf)).toBe('Web research');
    expect(holderName('service:memory', nameOf)).toBe('Memory');
    expect(holderName('ada@example.com', nameOf)).toBe('ada@example.com');
    expect(holderName('service:nothing', nameOf)).toBe('service:nothing');
  });

  it('splits a holders list into people and services, in the order given', () => {
    expect(splitHolders(['a@x.io', 'service:skills', 'b@x.io', 'service:research'])).toEqual({
      people: ['a@x.io', 'b@x.io'],
      services: ['service:skills', 'service:research'],
    });
  });

  it("names the holders of an account's row with the service names", () => {
    const text = holdersText(
      {
        mine: false,
        given: false,
        grants: [
          { who: 'a@x.io', models: ['*'] },
          { who: 'service:research', models: ['*'] },
        ],
      },
      (holder) => holderName(holder, nameOf),
    );
    expect(text).toEqual({ key: 'holders', names: 'a@x.io, Web research' });
  });
});
