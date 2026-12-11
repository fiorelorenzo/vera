import React from 'react';
import { render, screen } from '@testing-library/react';
import { ChangeSummary } from '../ChangeSummary';
import { EMPTY_STAGED, stage } from '../ops';

jest.mock('~/hooks', () => ({ useLocalize: () => (key: string) => key }));

const config = {
  voices: [{ id: 'main', label: 'Vera', model: 'claude/claude-opus-5' }],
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
    ],
  },
};

describe('the review of a model change', () => {
  it('names a voice model as the model and a provider list by its models, never by ids or paths', () => {
    let staged = stage(EMPTY_STAGED, config, ['voices', 0, 'model'], 'claude/claude-haiku-5');
    staged = stage(
      staged,
      config,
      ['models', 'providers', 0, 'models'],
      [{ id: 'claude-opus-5', label: 'Opus 5' }],
    );
    render(<ChangeSummary staged={staged} config={config} lang="en" />);
    const text = screen.getByTestId('change-summary').textContent ?? '';
    expect(text).toContain('Claude: models');
    expect(text).toContain('Claude: Opus');
    expect(text).toContain('Claude: Haiku');
    expect(text).toContain('Opus, Haiku');
    expect(text).toContain('Opus 5');
    expect(text).not.toContain('claude/claude-haiku-5');
    expect(text).not.toContain('providers[0]');
  });
});
