/**
 * TENANT-ONLY: the voice picker is drawn for a person whose role has it on and absent for one whose role has it off,
 * whatever the list of voices holds (the list stays for the conversations already on another voice).
 */
import React from 'react';
import { render, screen } from '@testing-library/react';
import type { TStartupConfig } from 'librechat-data-provider';

jest.mock('../ModelSelectorChatContext', () => ({
  ModelSelectorChatProvider: ({ children }: { children: React.ReactNode }) => <>{children}</>,
}));

/** The voices the picker was handed. */
const mockOffered = jest.fn();
jest.mock('../ModelSelectorContext', () => ({
  ModelSelectorProvider: ({
    children,
    startupConfig,
  }: {
    children: React.ReactNode;
    startupConfig?: { modelSpecs?: { list: { label: string }[] } };
  }) => {
    mockOffered(startupConfig?.modelSpecs?.list.map((spec) => spec.label));
    return <>{children}</>;
  },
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

const specs = (list: object[]) => ({ list }) as TStartupConfig['modelSpecs'];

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

  it('is drawn with it off for a person with an agent of their own, beside the start voice', () => {
    const own = { name: `own-${'a'.repeat(24)}`, label: 'Ledger', preset: voices[0].preset };
    const list = [{ ...voices[0], default: true }, voices[1], own];
    render(
      <ModelSelector startupConfig={config({ voicePicker: false, modelSpecs: specs(list) })} />,
    );
    expect(screen.queryByTestId('the-picker')).not.toBeNull();
    expect(mockOffered).toHaveBeenLastCalledWith(['Vera', 'Ledger']);
  });

  it('waits for a second agent where people make their own', () => {
    const one = specs([voices[0]]);
    const { unmount } = render(<ModelSelector startupConfig={config({ modelSpecs: one })} />);
    expect(screen.queryByTestId('the-picker')).not.toBeNull();
    unmount();
    render(<ModelSelector startupConfig={config({ modelSpecs: one, ownAgents: true })} />);
    expect(screen.queryByTestId('the-picker')).toBeNull();
  });
});
