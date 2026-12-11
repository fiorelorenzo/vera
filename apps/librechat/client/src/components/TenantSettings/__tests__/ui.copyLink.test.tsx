import React from 'react';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { CopyLink } from '../ui';

jest.mock('~/hooks', () => {
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const strings = require('~/locales/en/translation.json') as Record<string, string>;
  return { useLocalize: () => (key: string) => strings[key] ?? key };
});

const LINK = 'https://accounts.google.example.test/o/oauth2/auth?state=abc&code_challenge=xyz';

describe('CopyLink (LOR-843)', () => {
  const original = navigator.clipboard;
  afterEach(() => {
    Object.defineProperty(navigator, 'clipboard', { value: original, configurable: true });
  });

  it('puts the whole link on the clipboard and says it did', async () => {
    const writeText = jest.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, 'clipboard', { value: { writeText }, configurable: true });
    render(<CopyLink link={LINK} />);
    fireEvent.click(screen.getByRole('button', { name: 'Copy link' }));
    expect(writeText).toHaveBeenCalledWith(LINK);
    expect(await screen.findByRole('button', { name: 'Copied' })).toBeTruthy();
    expect(screen.getByRole('status').textContent).toBe('Copied');
  });

  it('shows the link to copy by hand when the page has no clipboard', async () => {
    Object.defineProperty(navigator, 'clipboard', { value: undefined, configurable: true });
    render(<CopyLink link={LINK} />);
    fireEvent.click(screen.getByRole('button', { name: 'Copy link' }));
    const field = screen.getByRole('textbox', { name: 'Sign-in link' }) as HTMLInputElement;
    expect(field.value).toBe(LINK);
    expect(screen.queryByRole('button', { name: 'Copied' })).toBeNull();
  });

  it('shows the link when the browser refuses the copy', async () => {
    const writeText = jest.fn().mockRejectedValue(new Error('denied'));
    Object.defineProperty(navigator, 'clipboard', { value: { writeText }, configurable: true });
    render(<CopyLink link={LINK} />);
    fireEvent.click(screen.getByRole('button', { name: 'Copy link' }));
    await waitFor(() =>
      expect(
        (screen.getByRole('textbox', { name: 'Sign-in link' }) as HTMLInputElement).value,
      ).toBe(LINK),
    );
  });
});
