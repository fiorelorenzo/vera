/**
 * TENANT-ONLY (LOR-761): the voice picker is drawn for a person whose role has it on and absent for one whose role has it off,
 * whatever the list of voices holds (the list stays for the conversations already on another voice).
 */
import React from 'react';
import { render, screen } from '@testing-library/react';
import type { TStartupConfig } from 'librechat-data-provider';

jest.mock('../ModelSelectorChatContext', () => ({
  ModelSelectorChatProvider: ({ children }: { children: React.ReactNode }) => <>{children}</>,
}));

jest.mock('../ModelSelectorContext', () => ({
  ModelSelectorProvider: ({ children }: { children: React.ReactNode }) => <>{children}</>,
  useModelSelectorContext: () => ({ selectedValues: {}, modelSpecs: [], mappedEndpoints: [] }),
}));

/* The menu itself is another spec's business: a marker stands for "the picker was drawn". */
jest.mock('../CustomMenu', () => ({
  CustomMenu: () => <div data-testid="the-picker" />,
}));

jest.mock('../DialogManager', () => ({ __esModule: true, default: () => null }));
jest.mock('../components', () => ({
  renderModelSpecs: () => null,
  renderEndpoints: () => null,
  renderSearchResults: () => null,
  renderCustomGroups: () => null,
}));
jest.mock('../utils', () => ({ getSelectedIcon: () => null, getDisplayValue: () => '' }));
jest.mock('~/hooks/useKeyboardShortcuts', () => ({
  useShortcutHint: () => '',
  useShortcutAriaKey: () => '',
}));
jest.mock('~/hooks', () => ({ useLocalize: () => (key: string) => key }));

import ModelSelector from '../ModelSelector';

const voices = [
  { name: 'vera', label: 'Vera', preset: { endpoint: 'agents', agent_id: 'agent_vera' } },
  { name: 'support', label: 'Support', preset: { endpoint: 'agents', agent_id: 'agent_support' } },
];

const config = (extra: Partial<TStartupConfig>) =>
  ({ modelSpecs: { list: voices }, interface: { modelSelect: false }, ...extra }) as TStartupConfig;

describe('the voice picker in the chat header', () => {
  it('is drawn when the role has the picker on, and on a head that predates the switch', () => {
    const { unmount } = render(<ModelSelector startupConfig={config({ voicePicker: true })} />);
    expect(screen.queryByTestId('the-picker')).not.toBeNull();
    unmount();
    render(<ModelSelector startupConfig={config({})} />);
    expect(screen.queryByTestId('the-picker')).not.toBeNull();
  });

  it('is not drawn when the role has it off, though the config still lists the voices', () => {
    render(<ModelSelector startupConfig={config({ voicePicker: false })} />);
    expect(screen.queryByTestId('the-picker')).toBeNull();
  });
});
