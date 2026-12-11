import React from 'react';
import { fireEvent, render, screen, within } from '@testing-library/react';
import Agent from '../areas/Agent';
import { AGENT_ROLES, agentModelGroups } from '../agent/roles';
import { EMPTY_STAGED, stage } from '../ops';
import type { Staged } from '../ops';
import type { SchemaNode, SettingsState } from '../types';

jest.mock('~/hooks', () => {
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const strings = require('~/locales/en/translation.json') as Record<string, string>;
  return {
    useLocalize: () => (key: string, values?: Record<string, string | number>) =>
      (strings[key] ?? key).replace(/\{\{(\w+)\}\}/g, (_m: string, name: string) =>
        String(values?.[name] ?? ''),
      ),
  };
});

const meta = (label: string) => ({
  'x-assistant': {
    label: { en: label, it: label },
    help: { en: `${label} help` },
    group: 'dispatch',
    restart: 'live',
    editable: true,
    capability: 'settings.write',
  },
});
/** The schema the service serves for `dispatch.agent`, as far as the area reads it. */
const schema: SchemaNode = {
  properties: {
    dispatch: {
      properties: {
        agent: {
          properties: {
            memory: {
              properties: {
                enabled: { type: 'boolean', default: true, ...meta('Use the memory archive') },
                autoRecall: { type: 'boolean', ...meta('Recall at the start') },
                autoRetain: { type: 'boolean', ...meta('Keep the transcript') },
                recallBudget: { enum: ['low', 'mid', 'high'], ...meta('Recall depth') },
                recallTimeoutMs: { type: 'integer', default: 120000, ...meta('Recall wait') },
              },
            },
            rules: { type: 'string', ...meta('Standing instructions') },
            skills: {
              properties: {
                enabled: { type: 'boolean', default: true, ...meta('Give skills') },
                ignored: { type: 'array', items: { type: 'string' }, ...meta('Skills not used') },
              },
            },
          },
        },
      },
    },
  },
};

const config = {
  features: { dispatch: true },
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
        id: 'chatgpt',
        kind: 'subscription',
        service: 'codex',
        label: 'ChatGPT',
        models: [{ id: 'gpt-5', label: 'GPT 5' }],
      },
      {
        id: 'bedrock',
        kind: 'bedrock',
        label: 'Bedrock',
        region: 'eu-west-1',
        models: [{ id: 'eu.x', label: 'Bedrock X' }],
      },
      {
        id: 'box',
        kind: 'openai-compatible',
        label: 'Box',
        baseURL: 'https://llm.example.com/v1',
        credential: 'CONN_BOX',
        models: [{ id: 'llama', label: 'Llama' }],
      },
    ],
  },
  dispatch: { agent: { models: { default: 'claude/claude-opus-5' }, thinking: 'low' } },
};

const state = (over: Record<string, unknown> = {}): SettingsState =>
  ({
    revision: 'rev-1',
    config: { ...config, ...over },
    credentials: [],
    jobs: [],
    capabilities: ['settings.read', 'settings.write'],
  }) as unknown as SettingsState;

const setup = (over: Partial<React.ComponentProps<typeof Agent>> = {}) => {
  const onChange = jest.fn();
  const props = {
    schema,
    state: state(),
    staged: EMPTY_STAGED as Staged,
    lang: 'en',
    canWrite: true,
    catalog: { servers: {}, own: {} },
    onChange,
    onFile: jest.fn(),
    onJob: jest.fn(),
    ...over,
  } as React.ComponentProps<typeof Agent>;
  const view = render(<Agent {...props} />);
  return { ...view, onChange };
};

const role = (name: string) =>
  screen.getByText(name, { selector: 'span' }).closest('li') as HTMLElement;

describe('the models of the coding agent, by role', () => {
  it('offers a role only the models of the providers the agent can reach, never Bedrock or an OpenAI-compatible endpoint', () => {
    setup();
    const main = role('Main');
    expect(within(main).getByRole('radio', { name: 'Opus' })).toBeChecked();
    expect(within(main).getByRole('radio', { name: 'GPT 5' })).toBeTruthy();
    expect(within(main).queryByRole('radio', { name: 'Bedrock X' })).toBeNull();
    expect(within(main).queryByRole('radio', { name: 'Llama' })).toBeNull();
    expect(screen.getByTestId('agent-models').querySelectorAll('li')).toHaveLength(
      AGENT_ROLES.length,
    );
    expect(agentModelGroups(config).map((g) => g.provider.id)).toEqual(['claude', 'chatgpt']);
  });

  it('stages the model chosen at the role, and "its own choice" takes the role away again', () => {
    const { onChange } = setup();
    fireEvent.click(within(role('Fast')).getByRole('radio', { name: 'Haiku' }));
    expect(onChange).toHaveBeenCalledWith(
      ['dispatch', 'agent', 'models', 'smol'],
      'claude/claude-haiku-5',
    );
    fireEvent.click(within(role('Main')).getByRole('radio', { name: "The agent's own choice" }));
    expect(onChange).toHaveBeenCalledWith(['dispatch', 'agent', 'models', 'default'], undefined);
    // A role that holds nothing reads as the agent's own choice.
    expect(
      within(role('Fast')).getByRole('radio', { name: "The agent's own choice" }),
    ).toBeChecked();
  });

  it('shows what is staged over what is saved, and marks the role as changed', () => {
    const staged = stage(
      EMPTY_STAGED,
      config,
      ['dispatch', 'agent', 'models', 'default'],
      'chatgpt/gpt-5',
    );
    setup({ staged });
    expect(within(role('Main')).getByRole('radio', { name: 'GPT 5' })).toBeChecked();
    expect(role('Main').textContent).toContain('*');
  });

  it('says so, with where to fix it, when no provider is one the agent can reach', () => {
    const none = { models: { providers: [config.models.providers[2]] } };
    setup({ state: state(none) });
    expect(
      screen.getByText(/None of this installation's providers is one the coding agent can reach/),
    ).toBeTruthy();
    expect(screen.queryByTestId('agent-models')).toBeNull();
  });
});

describe('thinking, memory, rules and skills', () => {
  it("stages a thinking level, and the agent's own default takes it away", () => {
    const { onChange } = setup();
    expect(screen.getByRole('radio', { name: 'Low' })).toBeChecked();
    fireEvent.click(screen.getByRole('radio', { name: 'Very high' }));
    expect(onChange).toHaveBeenCalledWith(['dispatch', 'agent', 'thinking'], 'xhigh');
    fireEvent.click(screen.getByRole('radio', { name: "The agent's own default" }));
    expect(onChange).toHaveBeenCalledWith(['dispatch', 'agent', 'thinking'], undefined);
  });

  it('reads a setting the file does not mention as the default the service uses: memory and skills on', () => {
    const { onChange } = setup();
    const memory = screen.getByRole('switch', { name: 'Use the memory archive' });
    expect(memory).toBeChecked();
    expect(screen.getByRole('switch', { name: 'Give skills' })).toBeChecked();
    // The agent recalls at the start and keeps the transcript unless told not to.
    expect(screen.getByRole('switch', { name: 'Recall at the start' })).toBeChecked();
    expect(screen.getByRole('switch', { name: 'Keep the transcript' })).toBeChecked();
    fireEvent.click(memory);
    expect(onChange).toHaveBeenCalledWith(['dispatch', 'agent', 'memory', 'enabled'], false);
    // The recall depth the service uses when none is set is the middle one.
    expect(screen.getByRole('radio', { name: 'Balanced' })).toBeChecked();
    fireEvent.click(screen.getByRole('radio', { name: 'Deep' }));
    expect(onChange).toHaveBeenCalledWith(['dispatch', 'agent', 'memory', 'recallBudget'], 'high');
  });

  it("stages the installation's standing instructions, and an emptied text unsets them", () => {
    const { onChange, unmount } = setup();
    fireEvent.change(screen.getByRole('textbox', { name: 'Standing instructions' }), {
      target: { value: 'Keep commits small.' },
    });
    expect(onChange).toHaveBeenCalledWith(['dispatch', 'agent', 'rules'], 'Keep commits small.');
    unmount();
    const saved = setup({
      state: state({ dispatch: { agent: { rules: 'Keep commits small.' } } }),
    });
    const rules = screen.getByRole('textbox', { name: 'Standing instructions' });
    expect(rules).toHaveValue('Keep commits small.');
    fireEvent.change(rules, { target: { value: '' } });
    expect(saved.onChange).toHaveBeenCalledWith(['dispatch', 'agent', 'rules'], undefined);
  });

  it('stages the skills the agent does not use as a list of names', () => {
    const { onChange } = setup();
    fireEvent.change(screen.getByLabelText('Skills not used'), {
      target: { value: 'hallmark\nui-brief-first\n' },
    });
    expect(onChange).toHaveBeenCalledWith(
      ['dispatch', 'agent', 'skills', 'ignored'],
      ['hallmark', 'ui-brief-first'],
    );
  });
});

describe('a person who may only read', () => {
  it('sees every setting and can change none', () => {
    const { container } = setup({ canWrite: false });
    expect(screen.getByText(/You can look at these settings but not change them/)).toBeTruthy();
    for (const control of container.querySelectorAll('input, textarea, button[role="switch"]')) {
      expect(control).toBeDisabled();
    }
  });
});
