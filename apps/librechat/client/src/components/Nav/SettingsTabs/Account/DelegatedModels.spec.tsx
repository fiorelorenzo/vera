import React from 'react';
import { fireEvent, render, screen, within } from '@testing-library/react';
import DelegatedModels from './DelegatedModels';

const mockMutate = jest.fn();
let mockSaved: Array<{ voice: string; model: string }> | undefined;
jest.mock('~/data-provider', () => ({
  useGetUserQuery: () => ({ data: { personalization: { delegatedModels: mockSaved } } }),
  useSetDelegatedModelMutation: () => ({ mutate: mockMutate, isLoading: false }),
  useGetStartupConfig: () => ({
    data: {
      modelSpecs: { list: [{ name: 'studio', label: 'Studio' }] },
      delegatedVoices: [{ voice: 'studio', label: 'Sonnet 5' }],
      modelChoices: ['a', 'b'].map((account) => ({
        id: `plan#${account}`,
        providerId: 'plan',
        label: account,
        models: [{ id: 'opus', label: 'Opus 5' }],
      })),
    },
  }),
}));
jest.mock('~/hooks', () => ({
  useLocalize: () => (key: string, values?: { model?: string }) =>
    values?.model == null ? key : `${key} ${values.model}`,
}));

beforeEach(() => {
  mockMutate.mockClear();
  mockSaved = undefined;
});

const open = () => fireEvent.click(screen.getByTestId('chat-model-studio-choice'));

describe('the person’s models for delegated work', () => {
  it('offers the installation default first, then each granted model once, and saves the pick', () => {
    render(<DelegatedModels />);
    expect(screen.getByText('Studio')).toBeTruthy();
    open();
    const options = within(screen.getByRole('listbox')).getAllByRole('option');
    expect(options.map((option) => option.textContent)).toEqual([
      'com_ui_chat_models_installation_named Sonnet 5',
      'Opus 5',
    ]);
    fireEvent.click(options[1]);
    expect(mockMutate).toHaveBeenCalledWith({ voice: 'studio', model: 'plan/opus' });
  });

  it('shows the saved choice, and goes back to the installation default with null', () => {
    mockSaved = [{ voice: 'studio', model: 'plan/opus' }];
    render(<DelegatedModels />);
    expect(screen.getByTestId('chat-model-studio-choice').textContent).toContain('Opus 5');
    open();
    fireEvent.click(within(screen.getByRole('listbox')).getAllByRole('option')[0]);
    expect(mockMutate).toHaveBeenCalledWith({ voice: 'studio', model: null });
  });
});
