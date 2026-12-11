import React from 'react';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { clearTTSCache, hasLegacyTTSCache, hasCachedTTSAudio } from '~/utils';
import { DeleteCache } from '../DeleteCache';

jest.mock('~/hooks', () => {
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const strings = require('~/locales/en/translation.json') as Record<string, string>;
  return { useLocalize: () => (key: string) => strings[key] ?? key };
});

jest.mock('~/utils', () => ({
  ...jest.requireActual('~/utils'),
  clearTTSCache: jest.fn(),
  hasLegacyTTSCache: jest.fn(),
  hasCachedTTSAudio: jest.fn(),
}));

const mockClear = clearTTSCache as jest.Mock;
const mockHasLegacy = hasLegacyTTSCache as jest.Mock;
const mockHasCached = hasCachedTTSAudio as jest.Mock;

describe('the delete cache row', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockHasLegacy.mockResolvedValue(false);
    mockHasCached.mockReturnValue(false);
  });

  it('is not offered to press while nothing is stored', async () => {
    render(<DeleteCache />);
    await waitFor(() => expect(mockHasLegacy).toHaveBeenCalled());
    expect(screen.getByRole('button', { name: 'Clear cache' })).toBeDisabled();
  });

  it('says so and stays open when clearing fails, instead of loading for ever, then clears and closes on a retry', async () => {
    mockHasCached.mockReturnValue(true);
    mockClear.mockRejectedValueOnce(new Error('quota')).mockResolvedValue(undefined);
    render(<DeleteCache />);
    const trigger = await screen.findByRole('button', { name: 'Clear cache' });
    await waitFor(() => expect(trigger).not.toBeDisabled());
    fireEvent.click(trigger);
    const confirm = () =>
      within(screen.getByRole('dialog')).getByRole('button', { name: 'Clear cache' });
    await act(async () => {
      fireEvent.click(confirm());
    });
    expect(await within(screen.getByRole('dialog')).findByRole('alert')).toBeTruthy();
    expect(confirm()).not.toBeDisabled();
    await act(async () => {
      fireEvent.click(confirm());
    });
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(mockClear).toHaveBeenCalledTimes(2);
  });

  it("stays available when an earlier build's cache could not be deleted", async () => {
    mockHasLegacy.mockResolvedValue(true);
    render(<DeleteCache />);
    await waitFor(() => expect(screen.getByRole('button', { name: 'Clear cache' })).toBeEnabled());
  });
});
