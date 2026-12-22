import userEvent from '@testing-library/user-event';
import { render, screen, within } from '@testing-library/react';
import type { TConversation } from 'librechat-data-provider';
import type { NextAccount } from '../../SpendChip/spendModel';
import ModelChip from '../ModelChip';

jest.mock('~/hooks', () => {
  const en = jest.requireActual('~/locales/en/translation.json') as Record<string, string>;
  return {
    useLocalize: () => (key: string, options?: Record<string, string | number>) =>
      (en[key] ?? key).replace(/\{\{(\w+)\}\}/g, (_match, name: string) =>
        String(options?.[name] ?? ''),
      ),
  };
});
jest.mock('react-i18next', () => ({ useTranslation: () => ({ i18n: { language: 'en' } }) }));
jest.mock('~/data-provider', () => ({
  useSetConversationModelOverrideMutation: () => ({ mutate: jest.fn(), isLoading: false }),
}));

const model = { ref: 'plan/sonnet', label: 'Sonnet', providerKind: 'subscription' };
const group = (accountId: string, label: string) => ({
  id: `p#${accountId}`,
  kind: 'subscription',
  service: 'claude',
  accountId,
  label,
  detail: null,
  models: [{ ...model, ref: `${accountId}/sonnet` }],
});
jest.mock('../useModelChoice', () => ({
  __esModule: true,
  default: () => ({
    available: true,
    groups: [group('ada', 'Ada'), group('work', 'Work')],
    inUse: { label: 'Sonnet', account: 'Ada', ref: 'ada/sonnet', source: 'voice' },
    needsPlan: null,
    hasOverride: false,
    fallback: null,
    selectedRef: 'ada/sonnet',
    current: { ...model, providerService: 'claude' },
  }),
}));

const account: NextAccount = {
  service: 'claude',
  accountId: 'ada',
  accountLabel: 'ada@example.com',
  reason: 'least-used',
  windows: [
    { id: '5h', utilization: 0.42, resetsAt: null },
    { id: '7d', utilization: 0.82, resetsAt: null },
  ],
};
jest.mock('../../SpendChip/useSpend', () => ({
  useNextAccount: () => {
    const { tightestWindow } = jest.requireActual('../../SpendChip/spendModel');
    return {
      account,
      isLoading: false,
      alerts: [0.8, 0.95],
      tightest: tightestWindow(account.windows, [0.8, 0.95]),
    };
  },
}));
jest.mock('~/components/TenantSettings/usage/useUsage', () => ({
  useUsageWindows: () => ({
    data: {
      readings: [{ accountId: 'work', limits: [{ id: '7d', usedFraction: 0.1, resetsAt: null }] }],
    },
  }),
}));

const mount = () =>
  render(
    <ModelChip
      conversation={{ conversationId: 'c1', endpoint: 'agents' } as TConversation}
      setConversation={jest.fn()}
      disabled={false}
    />,
  );

describe('the model chip', () => {
  it('carries the plan rings and says every window of the account in words', () => {
    mount();
    const button = screen.getByTestId('model-chip-button');
    const rings = within(button).getAllByTestId('usage-ring');
    expect(rings.map((ring) => ring.getAttribute('data-window'))).toEqual(['7d', '5h']);
    expect(screen.getByTestId('spend-chip-percent')).toHaveTextContent('82%');
    expect(button).toHaveAccessibleName(/Claude plan · ada@example\.com/);
    expect(button).toHaveAccessibleName(/Weekly window: 82% used, Getting close/);
  });

  it('lists each account’s own windows under its heading', async () => {
    mount();
    await userEvent.click(screen.getByTestId('model-chip-button'));
    const [mine, other] = screen.getAllByTestId('model-chip-windows');
    expect(mine).toHaveTextContent(/5-hour window.*Weekly window|Weekly window.*5-hour window/);
    expect(other).toHaveTextContent('10% used');
    expect(other).not.toHaveTextContent('5-hour window');
  });
});
