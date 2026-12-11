import React from 'react';
import { render, screen } from '@testing-library/react';
import '@testing-library/jest-dom';
import { ModelPicker } from '../models/ModelPicker';

jest.mock('@librechat/client', () => ({
  ProviderIcon: ({ provider }: { provider: string }) => <i data-testid={`logo-${provider}`} />,
}));
jest.mock('~/hooks', () => ({ useLocalize: () => (key: string) => key }));

const config = {
  models: {
    providers: [
      {
        id: 'claude',
        label: 'Anthropic',
        models: [
          { id: 'claude-haiku-5-5', label: 'claude-haiku-5-5' },
          { id: 'claude-opus-5', label: 'Opus, the big one' },
        ],
      },
    ],
  },
};

describe('ModelPicker names', () => {
  it('reads an id the catalogue has no label for as a name, keeps the id in the tooltip and draws the logo', () => {
    render(
      <ModelPicker config={config} label="Model" value={undefined} onChange={() => undefined} />,
    );
    const haiku = screen.getByText('Claude Haiku 5.5');
    expect(haiku.closest('label')).toHaveAttribute('title', 'claude-haiku-5-5');
    expect(screen.getByText('Opus, the big one').closest('label')).toHaveAttribute(
      'title',
      'claude-opus-5',
    );
    expect(screen.queryByText('claude-haiku-5-5')).toBeNull();
    expect(screen.getAllByTestId(/^logo-/)).toHaveLength(2);
  });
});
