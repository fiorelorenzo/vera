import type { TModelChoiceGroup } from 'librechat-data-provider';
import {
  answeringModel,
  groupsOf,
  labelForRef,
  missingPlan,
  resolveModelInUse,
  resolveVoiceModel,
  selectedRefOf,
  shortModelName,
} from '../modelChoice';

describe('shortModelName', () => {
  it.each([
    ['Claude Opus 5.6', 'Opus 5.6'],
    ['Claude Sonnet 5', 'Sonnet 5'],
    ['DeepSeek R1', 'R1'],
  ])('leaves the brand out of %s', (label, short) => {
    expect(shortModelName(label)).toBe(short);
  });

  it.each(['Gemini 3 Pro', 'GPT-5.5', 'GPT 5 mini', 'Mistral Large', 'o3 mini'])(
    'keeps %s whole: without its first word nothing would name it',
    (label) => {
      expect(shortModelName(label)).toBe(label);
    },
  );
});

const model = (provider: string, id: string, label: string, account?: string) => ({
  id,
  label,
  ref: account ? `${provider}/${id}#${account}` : `${provider}/${id}`,
  endpoint: provider,
});

const groups: TModelChoiceGroup[] = [
  {
    id: 'claude#a1',
    providerId: 'claude',
    accountId: 'a1',
    label: 'Claude di Seaview',
    name: 'Claude di Seaview',
    detail: 'tech@example.com',
    kind: 'subscription',
    service: 'claude',
    models: [model('claude', 'opus', 'Opus', 'a1'), model('claude', 'sonnet', 'Sonnet', 'a1')],
  },
  {
    id: 'claude#a2',
    providerId: 'claude',
    accountId: 'a2',
    label: 'me@example.com',
    name: null,
    detail: 'me@example.com',
    kind: 'subscription',
    service: 'claude',
    models: [model('claude', 'opus', 'Opus', 'a2')],
  },
  {
    id: 'openai',
    providerId: 'openai',
    label: 'OpenAI',
    kind: 'openai',
    models: [model('openai', 'gpt', 'GPT')],
  },
  { id: 'empty', providerId: 'empty', label: 'Empty', kind: 'google', models: [] },
];

const choices = groupsOf(groups).flatMap((group) => group.models);

describe('answeringModel', () => {
  /** A voice on a plan none of the person's accounts holds. */
  const agent = { provider: 'claude', model: 'fable' };
  const answer = (kept?: string, resolved?: string) =>
    answeringModel({ choices, agent, kept, resolved });

  it('names the model the voice answers them with, before the first message', () => {
    expect(answer(undefined, 'openai/gpt')).toEqual({ ref: 'openai/gpt', label: 'GPT' });
  });

  it('names the model the chat is on while they may still use it', () => {
    expect(answer('claude/sonnet', 'openai/gpt')).toEqual({
      ref: 'claude/sonnet',
      label: 'Sonnet',
    });
    expect(answer('claude/gone', 'openai/gpt')).toEqual({ ref: 'openai/gpt', label: 'GPT' });
  });

  it('names the voice’s own where nothing else is theirs, so the chip can say it needs a plan', () => {
    expect(answer()).toEqual({ ref: null, label: 'Fable' });
  });
});

describe('groupsOf', () => {
  it('keeps one group per account, plan or key in the server order, with its own models, and drops an empty one', () => {
    const grouped = groupsOf(groups);
    expect(grouped.map((group) => group.id)).toEqual(['claude#a1', 'claude#a2', 'openai']);
    expect(grouped[0]).toMatchObject({
      label: 'Claude di Seaview',
      detail: 'tech@example.com',
      kind: 'subscription',
      service: 'claude',
      accountId: 'a1',
    });
    expect(grouped[0].models.map((one) => one.ref)).toEqual(['claude/opus#a1', 'claude/sonnet#a1']);
    expect(grouped[2].accountId).toBeUndefined();
  });

  it('lists the same model of two accounts as two rows with distinct refs', () => {
    expect(choices.filter((one) => one.id === 'opus').map((one) => one.ref)).toEqual([
      'claude/opus#a1',
      'claude/opus#a2',
    ]);
  });
});

describe('selectedRefOf', () => {
  it('marks the row whose ref equals the stored one', () => {
    expect(selectedRefOf(choices, 'claude/opus#a2')).toBe('claude/opus#a2');
    expect(selectedRefOf(choices, 'openai/gpt')).toBe('openai/gpt');
  });

  it('marks no row for an account that is not offered, even when another account holds the model', () => {
    expect(selectedRefOf(choices, 'claude/opus#gone')).toBeNull();
  });

  it('marks the row of an old ref without an account only when exactly one group holds the model', () => {
    expect(selectedRefOf(choices, 'claude/sonnet')).toBe('claude/sonnet#a1');
    expect(selectedRefOf(choices, 'claude/opus')).toBeNull();
    expect(selectedRefOf(choices, 'claude/unknown')).toBeNull();
    expect(selectedRefOf(choices, null)).toBeNull();
  });
});

describe('labelForRef', () => {
  it('names a ref by its row, and an account-less or unoffered-account ref by the model through its base ref', () => {
    expect(labelForRef(choices, 'claude/opus#a2')).toBe('Opus');
    expect(labelForRef(choices, 'claude/opus')).toBe('Opus');
    expect(labelForRef(choices, 'claude/opus#gone')).toBe('Opus');
  });

  it('derives a readable name from the model id, without the account, when nothing lists it', () => {
    expect(labelForRef([], 'claude/claude-opus-5-5#a9')).toBe('Claude Opus 5.5');
  });
});

describe('resolveModelInUse', () => {
  it('names the account the stored ref picked, and none for a key or an old ref', () => {
    expect(
      resolveModelInUse({ choices, conversationRef: 'claude/opus#a2', voice: null })?.account,
    ).toBe('me@example.com');
    expect(
      resolveModelInUse({ choices, conversationRef: 'claude/opus', voice: null })?.account,
    ).toBeNull();
    expect(
      resolveModelInUse({ choices, projectRef: 'openai/gpt', voice: null })?.account,
    ).toBeNull();
  });
});

describe('resolveVoiceModel', () => {
  const agent = { provider: 'claude', model: 'sonnet' };
  const labels = { anthropic: { 'claude-sonnet-5-5': 'Sonnet 5.5' } };
  const anthropicAgent = { provider: 'anthropic', model: 'claude-sonnet-5-5' };

  it('names the voice model from the choices, with the base ref (the voice runs on no account)', () => {
    expect(resolveVoiceModel(choices, agent, {})).toEqual({
      ref: 'claude/sonnet',
      label: 'Sonnet',
    });
  });

  it('names a model the role does not list by the catalog label, never its raw id', () => {
    expect(resolveVoiceModel([], anthropicAgent, labels)).toEqual({
      ref: null,
      label: 'Sonnet 5.5',
    });
  });

  it('derives a readable name from the id when no label is known, and is safe against odd ids', () => {
    expect(resolveVoiceModel([], anthropicAgent)).toEqual({
      ref: null,
      label: 'Claude Sonnet 5.5',
    });
    expect(resolveVoiceModel([], { provider: 'anthropic', model: 'constructor' }, labels)).toEqual({
      ref: null,
      label: 'Constructor',
    });
  });
});

describe('missingPlan', () => {
  it('names the plan when the model in use is a plan model no offered group holds', () => {
    const only = groups.filter((group) => group.id !== 'claude#a1');
    const offered = groupsOf(only).flatMap((group) => group.models);
    expect(missingPlan({ groups: only, choices: offered, ref: 'claude/sonnet#a1' })).toBe('claude');
  });

  it('says nothing when another account holds the model, whatever account the ref names', () => {
    expect(missingPlan({ groups, choices, ref: 'claude/opus#gone' })).toBeNull();
  });

  it('says nothing when the plan cannot be derived, or the model is a key model', () => {
    expect(missingPlan({ groups, choices, ref: 'codex/gpt#a1' })).toBeNull();
    expect(missingPlan({ groups, choices, ref: 'openai/other' })).toBeNull();
  });

  it('derives the plan of a voice model that is not among the choices from its endpoint', () => {
    expect(
      missingPlan({ groups, choices, ref: null, agent: { provider: 'claude', model: 'haiku' } }),
    ).toBe('claude');
    expect(
      missingPlan({ groups, choices, ref: null, agent: { provider: 'openai', model: 'x' } }),
    ).toBeNull();
  });
});
