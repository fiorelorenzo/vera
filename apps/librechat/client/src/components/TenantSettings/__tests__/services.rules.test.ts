import { EMPTY_STAGED, buildRequest, stage } from '../ops';
import type { Staged } from '../ops';
import type { Path } from '../types';
import type { Account, AccountsAnswer } from '../accounts/types';
import { holdersText } from '../accounts/ops';
import { modelGroups, providersOf } from '../models/ops';
import {
  holderName,
  isCandidate,
  payerOf,
  serviceCandidates,
  serviceHolder,
  serviceModel,
  serviceOfHolder,
  serviceRows,
  setServiceModel,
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
      provider('gw', 'omp-gateway'),
      provider('bed', 'bedrock', { region: 'eu-west-1' }),
      provider('vtx', 'vertex', { region: 'europe-west1' }),
      provider('box', 'openai-compatible', { baseURL: 'https://box.example/v1' }),
    ],
    routing: { chat: 'claude/m1', memoryAgent: 'claude/m1' },
    services: { translation: { model: 'claude/m1' } },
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
  serviceHolders: ['service:translation', 'service:skills', 'service:research'],
  ...over,
});

/** What the foot bar would send after the edits are staged one after the other. */
function stageAll(base: unknown, from: Staged, edits: Array<{ path: Path; value: unknown }>) {
  return edits.reduce((staged, edit) => stage(staged, base, edit.path, edit.value), from);
}

describe('giving a service a model', () => {
  it('stages the service model path with the reference', () => {
    const edits = setServiceModel(config, EMPTY_STAGED, 'research', 'claude/m1');
    expect(edits).toEqual([
      { path: ['models', 'services', 'research', 'model'], value: 'claude/m1' },
    ]);
    const staged = stageAll(config, EMPTY_STAGED, edits);
    expect(buildRequest(staged, 'r1').ops).toEqual([
      { op: 'set', path: ['models', 'services', 'research', 'model'], value: 'claude/m1' },
    ]);
    expect(serviceModel(config, staged, 'research')).toBe('claude/m1');
  });

  it('stages nothing when the model chosen is the one the file already has', () => {
    const staged = stageAll(
      config,
      EMPTY_STAGED,
      setServiceModel(config, EMPTY_STAGED, 'translation', 'claude/m1'),
    );
    expect(Object.keys(staged.edits)).toEqual([]);
  });

  it('takes the whole entry away to switch a service off: an entry without a model is not valid', () => {
    const edits = setServiceModel(config, EMPTY_STAGED, 'translation', undefined);
    const staged = stageAll(config, EMPTY_STAGED, edits);
    expect(buildRequest(staged, 'r1').ops).toEqual([
      { op: 'unset', path: ['models', 'services', 'translation'] },
    ]);
    expect(serviceModel(config, staged, 'translation')).toBeUndefined();
  });

  it('stages nothing to switch off a service the file already has off, and drops a model staged on it', () => {
    expect(
      setServiceModel(config, EMPTY_STAGED, 'skills', undefined).some(
        (e) => e.value === undefined && e.path.length === 3,
      ),
    ).toBe(false);
    const on = stageAll(
      config,
      EMPTY_STAGED,
      setServiceModel(config, EMPTY_STAGED, 'skills', 'claude/m1'),
    );
    expect(Object.keys(on.edits)).toHaveLength(1);
    const off = stageAll(config, on, setServiceModel(config, on, 'skills', undefined));
    expect(Object.keys(off.edits)).toEqual([]);
  });

  it('changes a model that is staged away from the file: back to the file, then away again', () => {
    const other = stageAll(
      config,
      EMPTY_STAGED,
      setServiceModel(config, EMPTY_STAGED, 'translation', 'gpt/m1'),
    );
    expect(serviceModel(config, other, 'translation')).toBe('gpt/m1');
    const off = stageAll(config, other, setServiceModel(config, other, 'translation', undefined));
    expect(buildRequest(off, 'r1').ops).toEqual([
      { op: 'unset', path: ['models', 'services', 'translation'] },
    ]);
  });

  it('drops a pending switch-off when a model is chosen again', () => {
    const off = stageAll(
      config,
      EMPTY_STAGED,
      setServiceModel(config, EMPTY_STAGED, 'translation', undefined),
    );
    const back = stageAll(config, off, setServiceModel(config, off, 'translation', 'claude/m1'));
    expect(Object.keys(back.edits)).toEqual([]);
    const other = stageAll(config, off, setServiceModel(config, off, 'translation', 'gpt/m1'));
    expect(buildRequest(other, 'r1').ops).toEqual([
      { op: 'set', path: ['models', 'services', 'translation', 'model'], value: 'gpt/m1' },
    ]);
  });
});

describe('which models a service may be given', () => {
  const catalog = modelGroups(providersOf(config));
  const ids = (service: ServiceId) =>
    serviceCandidates(service, catalog).map((group) => String(group.provider.id));

  it('offers every provider to the services that only have to answer', () => {
    for (const service of ['translation', 'skills', 'titles'] as const) {
      expect(ids(service)).toEqual(['claude', 'gpt', 'plan', 'chatgpt', 'gw', 'bed', 'vtx', 'box']);
    }
  });

  it('offers research only a provider with a web search of its own: an API key of three kinds, or a plan', () => {
    expect(ids('research')).toEqual(['claude', 'gpt', 'plan', 'chatgpt']);
    for (const kind of ['omp-gateway', 'bedrock', 'vertex', 'openai-compatible']) {
      const group = catalog.find((g) => g.provider.kind === kind)!;
      expect(isCandidate('research', catalog, group.models[0].ref)).toBe(false);
      expect(isCandidate('translation', catalog, group.models[0].ref)).toBe(true);
    }
    expect(isCandidate('research', catalog, 'plan/m1')).toBe(true);
    expect(isCandidate('research', catalog, undefined)).toBe(false);
  });

  it('drops a provider with no model left', () => {
    const empty = modelGroups([{ ...provider('claude', 'anthropic'), models: [] }]);
    expect(serviceCandidates('translation', empty)).toEqual([]);
  });
});

describe('who pays for a service', () => {
  const plan = (services: Record<string, unknown>) => withServices(services);

  it('is the provider key for a model on an API-key provider, named', () => {
    expect(payerOf(config, EMPTY_STAGED, 'translation', answer([]))).toEqual({
      kind: 'key',
      provider: 'CLAUDE',
    });
    expect(payerOf(config, EMPTY_STAGED, 'translation', undefined).kind).toBe('key');
  });

  it('is nothing for a service with no model', () => {
    expect(payerOf(config, EMPTY_STAGED, 'skills', answer([]))).toEqual({ kind: 'off' });
  });

  it('is the accounts given to that service for a model on a plan', () => {
    const given = account({
      id: 'a',
      grants: everyModel('ada@example.com', serviceHolder('research')),
    });
    const other = account({ id: 'b', grants: everyModel(serviceHolder('translation')) });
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
    const staged = stageAll(
      config,
      EMPTY_STAGED,
      setServiceModel(config, EMPTY_STAGED, 'translation', 'plan/m1'),
    );
    expect(payerOf(config, staged, 'translation', answer([])).kind).toBe('no_account');
    expect(payerOf(config, EMPTY_STAGED, 'translation', answer([])).kind).toBe('key');
  });
});

describe('the rows of the services table', () => {
  it('are one per service in order, each with its model, what it may take and who pays', () => {
    const rows = serviceRows(config, EMPTY_STAGED, answer([]));
    expect(rows.map((row) => row.id)).toEqual([
      'translation',
      'skills',
      'research',
      'titles',
      'quickPrompts',
      'cards',
    ]);
    expect(rows.map((row) => row.ref)).toEqual([
      'claude/m1',
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
    ]);
    expect(rows.map((row) => row.payer.kind)).toEqual(['key', 'off', 'off', 'off', 'off', 'off']);
    expect(rows[2].candidates.map((group) => String(group.provider.id))).toEqual([
      'claude',
      'gpt',
      'plan',
      'chatgpt',
    ]);
    expect(rows[0].candidates).toHaveLength(8);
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
      translation: 'Translation',
      skills: 'Learned skills',
      research: 'Web research',
      memory: 'Memory',
      titles: 'Titles',
      quickPrompts: 'Quick prompts',
      cards: 'Approval cards',
    })[id];

  it('is told apart from a person by its prefix, and only for a service that can hold an account', () => {
    expect(serviceHolder('translation')).toBe('service:translation');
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
    expect(splitHolders(['a@x.io', 'service:skills', 'b@x.io', 'service:translation'])).toEqual({
      people: ['a@x.io', 'b@x.io'],
      services: ['service:skills', 'service:translation'],
    });
  });

  it("names the holders of an account's row with the service names", () => {
    const text = holdersText(
      {
        mine: false,
        given: false,
        grants: [
          { who: 'a@x.io', models: ['*'] },
          { who: 'service:translation', models: ['*'] },
        ],
      },
      (holder) => holderName(holder, nameOf),
    );
    expect(text).toEqual({ key: 'holders', names: 'a@x.io, Translation' });
  });
});
