import { render, screen, within } from '@testing-library/react';
import type { TModelChoiceGroup } from 'librechat-data-provider';
import { groupsOf } from '../modelChoice';
import { ModelGroupList } from '../ModelChoiceParts';

jest.mock('~/hooks', () => ({
  useLocalize: () => (key: string, options?: Record<string, string>) =>
    options != null ? `${key}:${Object.values(options).join('|')}` : key,
}));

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
    models: [
      { id: 'opus', label: 'Opus', ref: 'claude/opus#a1', endpoint: 'claude', alsoOn: ['Me'] },
    ],
  },
  {
    id: 'openai',
    providerId: 'openai',
    label: 'OpenAI',
    kind: 'openai',
    models: [{ id: 'gpt', label: 'GPT', ref: 'openai/gpt', endpoint: 'openai' }],
  },
];

describe('ModelGroupList', () => {
  test('draws each group with its mark, name, subtitle and models, read-only', () => {
    render(<ModelGroupList groups={groupsOf(groups)} />);
    const plan = within(screen.getByRole('group', { name: /Claude di Seaview/ }));
    expect(
      plan.getByText('com_tenant_settings_models_service_claude · tech@example.com'),
    ).toBeInTheDocument();
    expect(plan.getByText('Opus')).toBeInTheDocument();
    expect(plan.getByTestId('provider-glyph')).toBeInTheDocument();
    expect(
      within(screen.getByRole('group', { name: /OpenAI/ })).getByText('com_ui_model_api_key'),
    ).toBeInTheDocument();
    expect(screen.queryByRole('menuitemradio')).toBeNull();
    expect(screen.queryByRole('radio')).toBeNull();
  });

  test('says where the answer goes under every model that has another account, or only the selected one', () => {
    const { rerender } = render(<ModelGroupList groups={groupsOf(groups)} />);
    expect(screen.getByTestId('model-also-on')).toHaveTextContent('com_ui_model_also_on:Me');
    rerender(<ModelGroupList groups={groupsOf(groups)} alsoOn="selected" />);
    expect(screen.queryByTestId('model-also-on')).toBeNull();
    rerender(
      <ModelGroupList groups={groupsOf(groups)} alsoOn="selected" selectedRef="claude/opus#a1" />,
    );
    expect(screen.getByTestId('model-also-on')).toBeInTheDocument();
  });
});
