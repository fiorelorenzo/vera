import React from 'react';
import { act, fireEvent, render, screen, within } from '@testing-library/react';
import { ClearChats } from '../ClearChats';
import { RevokeKeys } from '../RevokeKeys';

const mockClear = jest.fn();
const mockRevoke = jest.fn();

jest.mock('librechat-data-provider/react-query', () => ({
  useClearConversationsMutation: () => ({ mutate: mockClear }),
  useRevokeAllUserKeysMutation: () => ({ mutate: mockRevoke }),
}));
jest.mock('~/utils', () => ({
  ...jest.requireActual('~/utils'),
  clearAllConversationStorage: jest.fn(),
}));
jest.mock('~/hooks', () => {
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const strings = require('~/locales/en/translation.json') as Record<string, string>;
  return {
    useLocalize: () => (key: string) => strings[key] ?? key,
    useNewConvo: () => ({ newConversation: jest.fn() }),
  };
});

/**
 * C2 (2026-12-01, One settings page for everyone): a revoke or a clear is a red outline on its row, said by its name; nothing runs until the person
 * confirms in the dialog, where the irreversible one is solid red.
 */
describe.each([
  ['clear all chats', ClearChats, mockClear, 'Delete all chats'],
  ['revoke keys', RevokeKeys, mockRevoke, 'Revoke keys'],
] as const)('the %s row', (_name, Row, mutation, action) => {
  beforeEach(() => jest.clearAllMocks());

  it('names the action and says what it does, with a red outline and no solid red', () => {
    render(<Row />);
    const trigger = screen.getByRole('button', { name: action });
    expect(trigger.className).toContain('border-border-destructive');
    expect(trigger.className).not.toContain('bg-surface-destructive');
    expect(trigger.className).toContain('min-h-11');
  });

  it('runs nothing on the row; the dialog asks first, and confirming runs it once', () => {
    render(<Row />);
    fireEvent.click(screen.getByRole('button', { name: action }));
    expect(mutation).not.toHaveBeenCalled();
    const dialog = screen.getByRole('dialog');
    const confirm = within(dialog).getByRole('button', { name: action });
    expect(confirm.className.includes('bg-surface-destructive')).toBe(true);
    fireEvent.click(confirm);
    expect(mutation).toHaveBeenCalledTimes(1);
  });
});

describe.each([
  ['clear all chats', ClearChats, mockClear, 'Delete all chats'],
  ['revoke keys', RevokeKeys, mockRevoke, 'Revoke keys'],
] as const)('the %s confirmation while it runs', (_name, Row, mutation, action) => {
  beforeEach(() => jest.clearAllMocks());

  const confirmButton = () =>
    within(screen.getByRole('dialog')).getByRole('button', { name: action });

  it('cannot be pressed twice while it is running, and closes when it succeeds', () => {
    render(<Row />);
    fireEvent.click(screen.getByRole('button', { name: action }));
    fireEvent.click(confirmButton());
    fireEvent.click(confirmButton());
    expect(mutation).toHaveBeenCalledTimes(1);
    act(() => mutation.mock.calls[0][1].onSuccess());
    expect(screen.queryByRole('dialog')).toBeNull();
  });

  it('stays open and says so when it fails, and can be tried again', () => {
    render(<Row />);
    fireEvent.click(screen.getByRole('button', { name: action }));
    fireEvent.click(confirmButton());
    act(() => mutation.mock.calls[0][1].onError(new Error('boom')));
    expect(within(screen.getByRole('dialog')).getByRole('alert')).toBeTruthy();
    fireEvent.click(confirmButton());
    expect(mutation).toHaveBeenCalledTimes(2);
  });
});
