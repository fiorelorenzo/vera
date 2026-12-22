import { EMPTY_STAGED, buildRequest, stage } from '../ops';
import type { Staged } from '../ops';
import type { ModelJob } from '../types';
import { holdersText } from '../accounts/ops';
import { modelGroups, providersOf } from '../models/ops';
import {
  defaultModel,
  holderName,
  isCandidate,
  serviceCandidates,
  serviceHolder,
  serviceModel,
  serviceModelPath,
  serviceOfHolder,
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

const stageModel = (from: Staged, id: ServiceId, ref: string | undefined) =>
  stage(from, config, serviceModelPath(id), ref);

const job = (id: string, fallback: string | null, over: Partial<ModelJob> = {}): ModelJob => ({
  id,
  kind: id,
  group: 'alone',
  help: '',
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
  });

  it('lets the cards and quick prompts follow a title model chosen now', () => {
    const titles = stageModel(EMPTY_STAGED, 'titles', 'plan/m1');
    for (const id of ['cards', 'quickPrompts'] as const) {
      expect(defaultModel(config, titles, id, JOBS)).toBe('plan/m1');
      expect(defaultModel(config, EMPTY_STAGED, id, JOBS)).toBe('box/m1');
    }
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
