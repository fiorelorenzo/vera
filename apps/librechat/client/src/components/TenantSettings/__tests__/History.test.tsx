import React from 'react';
import { fireEvent, render, screen, within } from '@testing-library/react';
import History from '../areas/History';
import { formatWhen } from '~/utils';

jest.mock('~/hooks', () => {
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const en = require('~/locales/en/translation.json') as Record<string, string>;
  return {
    useLocalize: () => (key: string, values?: Record<string, string | number>) =>
      (en[key] ?? key).replace(/\{\{(\w+)\}\}/g, (_m: string, name: string) =>
        String(values?.[name] ?? ''),
      ),
  };
});
let mockLanguage = 'it';
jest.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (key: string) => key, i18n: { language: mockLanguage } }),
}));

const mockUndo = jest.fn();
const entries = [
  {
    id: 'abc123',
    subject: 'Update the voices',
    at: '2026-10-20T18:54:00.000Z',
    kind: 'change',
    undone: false,
    author: { name: 'Lorenzo', email: 'l@example.com' },
    details: null,
  },
  {
    id: 'jkl012',
    subject: 'Update the connectors',
    words: { en: 'Change connectors', it: 'Modifica connettori' },
    at: '2026-10-17T09:10:00.000Z',
    kind: 'change',
    undone: false,
    author: { name: 'Grace', email: 'g@example.com' },
    details: null,
  },
  {
    id: 'def456',
    subject: 'Modifiche fatte fuori da Impostazioni',
    at: '2026-10-19T09:10:00.000Z',
    kind: 'snapshot',
    undone: false,
    author: { name: 'Modificato a mano', email: 'operator@assistant.invalid' },
    details: null,
  },
  {
    id: 'ghi789',
    subject: 'Change Name',
    at: '2026-10-18T09:10:00.000Z',
    kind: 'change',
    undone: true,
    author: { name: 'Ada', email: 'a@example.com' },
    details: 'because the old one was too long',
  },
];
jest.mock('../useTenantSettings', () => ({
  useSettingsHistory: () => ({ data: { entries }, isLoading: false }),
  useSettingsAudit: () => ({
    data: {
      entries: [
        {
          seq: 3,
          at: '2026-10-20T18:54:00.000Z',
          actor: { email: 'l@example.com' },
          action: 'credential.set',
          target: 'LINEAR_SEAVIEW_API_KEY',
          outcome: 'ok',
        },
        {
          seq: 2,
          at: '2026-10-20T18:50:00.000Z',
          actor: { email: 'l@example.com' },
          action: 'change',
          target: '3f9a1c2b7d',
          outcome: 'ok',
        },
      ],
      chain: { ok: true },
    },
  }),
  useUndo: () => ({ mutate: mockUndo, error: null }),
  problemText: () => '',
}));

const props = (canWrite = true) =>
  ({ canWrite, onJob: jest.fn() }) as unknown as React.ComponentProps<typeof History>;

/** A row's three-dot menu: opened from the keyboard, then its undo chosen. */
const chooseUndo = (subject: string) => {
  fireEvent.keyDown(screen.getByRole('button', { name: `More actions for ${subject}` }), {
    key: 'Enter',
  });
  fireEvent.click(screen.getByRole('menuitem', { name: `Undo: ${subject}` }));
};

describe('Settings > History', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockLanguage = 'it';
  });

  it('asks before undoing, names what will be undone, and undoes nothing until yes', () => {
    render(<History {...props()} />);
    chooseUndo('Update the voices');
    const dialog = screen.getByRole('dialog');
    expect(within(dialog).getByText(/Undo “Update the voices”\?/)).toBeTruthy();
    expect(mockUndo).not.toHaveBeenCalled();
    fireEvent.click(within(dialog).getByRole('button', { name: 'Cancel' }));
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(mockUndo).not.toHaveBeenCalled();
    chooseUndo('Update the voices');
    fireEvent.click(
      within(screen.getByRole('dialog')).getByRole('button', { name: 'Undo change' }),
    );
    expect(mockUndo).toHaveBeenCalledTimes(1);
    expect(mockUndo.mock.calls[0][0]).toEqual({ commit: 'abc123' });
  });

  it('offers undo on a Settings change only: not on a hand edit, not on one already undone, not to a reader', () => {
    const { rerender } = render(<History {...props()} />);
    expect(screen.getAllByRole('button', { name: /^More actions for / })).toHaveLength(2);
    const rows = screen.getAllByRole('row');
    const byHand = rows.find((row) => within(row).queryByText('Edited by hand'));
    expect(byHand).toBeTruthy();
    expect(within(byHand as HTMLElement).queryByRole('button')).toBeNull();
    expect(screen.getByText('undone')).toBeTruthy();
    rerender(<History {...props(false)} />);
    expect(screen.queryByRole('button', { name: /^More actions for / })).toBeNull();
  });

  it("labels a hand edit in words in the reader's language, and shows a change by its summary, its note and its author", () => {
    render(<History {...props()} />);
    expect(screen.getByText('Changes made outside Settings')).toBeTruthy();
    expect(screen.getByText('Edited by hand')).toBeTruthy();
    expect(screen.queryByText('operator@assistant.invalid')).toBeNull();
    expect(screen.getByText('Update the voices')).toBeTruthy();
    expect(screen.getByText('Lorenzo')).toBeTruthy();
    expect(screen.getByText('because the old one was too long')).toBeTruthy();
  });

  it("shows what a change was in the reader's language, not the English subject the commit carries", () => {
    const { rerender } = render(<History {...props()} />);
    expect(screen.getByText('Modifica connettori')).toBeTruthy();
    expect(screen.queryByText('Update the connectors')).toBeNull();
    mockLanguage = 'en';
    rerender(<History {...props()} />);
    expect(screen.getByText('Change connectors')).toBeTruthy();
  });

  it('draws a ledger: a header row of titles, and one row of cells per change', () => {
    render(<History {...props()} />);
    const history = screen.getByRole('table', { name: 'History' });
    expect(
      within(history)
        .getAllByRole('columnheader')
        .map((h) => h.textContent),
    ).toEqual(['When', 'What changed', 'Who', 'Action']);
    expect(within(history).getAllByRole('row')).toHaveLength(1 + entries.length);
  });

  it('gives the table roles to plain elements: a list element may not carry rowgroup or row', () => {
    render(<History {...props()} />);
    for (const name of ['History', 'Activity']) {
      expect(within(screen.getByRole('table', { name })).queryByRole('listitem')).toBeNull();
      expect(screen.getByRole('table', { name }).querySelector('ul, ol, li')).toBeNull();
    }
  });

  it('writes the activity trail in words: a key by its name, no version or job ids', () => {
    render(<History {...props()} />);
    const trail = screen.getByRole('table', { name: 'Activity' });
    expect(within(trail).getByText(/set a key/)).toBeTruthy();
    expect(within(trail).getByText(/Linear Seaview API Key/)).toBeTruthy();
    expect(within(trail).queryByText(/3f9a1c2b7d|LINEAR_SEAVIEW_API_KEY/)).toBeNull();
  });

  it('writes dates in the language of the person, not of the browser', () => {
    const { container, rerender } = render(<History {...props()} />);
    const at = '2026-10-20T18:54:00.000Z';
    expect(container.textContent).toContain(formatWhen(at, 'it'));
    expect(formatWhen(at, 'it', { now: new Date('2026-12-01T10:00:00Z') })).toMatch(/ott/);
    expect(formatWhen(at, 'en', { now: new Date('2026-12-01T10:00:00Z') })).toMatch(/Oct/);
    mockLanguage = 'en';
    rerender(<History {...props()} />);
    expect(container.textContent).toContain(formatWhen(at, 'en'));
    expect(container.textContent).not.toMatch(/\d{2}\/\d{2}\/\d{4}, \d/);
  });
});
