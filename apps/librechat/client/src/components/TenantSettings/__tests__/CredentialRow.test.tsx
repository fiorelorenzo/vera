import React from 'react';
import { fireEvent, render, screen } from '@testing-library/react';
import { CredentialRow } from '../CredentialRow';
import type { CredentialRow as Row } from '../types';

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

const mockSet = jest.fn();
const mockRemove = jest.fn();
jest.mock('../useTenantSettings', () => ({
  useSetCredential: () => ({ mutate: mockSet, isLoading: false, error: null }),
  useRemoveCredential: () => ({ mutate: mockRemove, isLoading: false, error: null }),
  problemText: () => '',
}));

const servers = [{ name: 'crm', title: 'Sales CRM' }];

const row = (over: Partial<Row> = {}): Row => ({
  ref: 'CRM_API_KEY',
  set: true,
  updatedAt: null,
  source: 'vault',
  editable: true,
  reason: null,
  usedBy: ['server crm'],
  ...over,
});

describe('CredentialRow', () => {
  beforeEach(() => jest.clearAllMocks());

  it('shows set or not set, never a value, and names what uses it in words, never as `server crm`', () => {
    const { rerender } = render(<CredentialRow row={row()} canWrite servers={servers} />);
    expect(screen.getByText('Set', { selector: 'span' })).toBeTruthy();
    expect(screen.getByText('Sales CRM: key')).toBeTruthy();
    expect(screen.getByText(/Used by\s+Sales CRM/)).toBeTruthy();
    expect(document.body.textContent).not.toMatch(/server crm|CRM_API_KEY/);
    rerender(<CredentialRow row={row({ set: false })} canWrite servers={servers} />);
    expect(screen.getByText('Not set')).toBeTruthy();
  });

  it('sends the typed value once and clears the field before the request settles', () => {
    render(<CredentialRow row={row()} canWrite servers={servers} />);
    fireEvent.click(screen.getByText('Replace'));
    const input = screen.getByLabelText('Value of Sales CRM: key') as HTMLInputElement;
    expect(input.type).toBe('password');
    fireEvent.change(input, { target: { value: 'typed-secret-123' } });
    // The button that sends it says what it does: it replaces the key, it does not "save".
    expect(screen.queryByText('Save')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Replace' }));
    expect(mockSet).toHaveBeenCalledWith({ ref: 'CRM_API_KEY', value: 'typed-secret-123' });
    expect(screen.queryByLabelText('Value of Sales CRM: key')).toBeNull();
    expect(document.body.innerHTML).not.toContain('typed-secret-123');
  });

  it('asks before removing', () => {
    render(<CredentialRow row={row()} canWrite />);
    fireEvent.click(screen.getByText('Remove'));
    expect(mockRemove).not.toHaveBeenCalled();
    fireEvent.click(screen.getByText('Yes'));
    expect(mockRemove).toHaveBeenCalledWith('CRM_API_KEY');
  });

  it('says a key kept in another folder is set and managed by the installation, with no way to change it', () => {
    render(
      <CredentialRow
        row={row({ editable: false, shared: true, source: 'file', reason: 'x' })}
        canWrite
        servers={servers}
      />,
    );
    expect(screen.getByText('Set', { selector: 'span' })).toBeTruthy();
    expect(screen.getByText(/credentials folder/)).toBeTruthy();
    expect(screen.queryByText('Replace')).toBeNull();
    expect(screen.queryByText('Remove')).toBeNull();
  });

  it('offers no buttons for a credential the installation uses, or to a reader', () => {
    const { rerender } = render(
      <CredentialRow row={row({ editable: false, reason: 'x' })} canWrite />,
    );
    expect(screen.queryByText('Replace')).toBeNull();
    expect(screen.getByText(/not changed from here/)).toBeTruthy();
    rerender(<CredentialRow row={row()} canWrite={false} />);
    expect(screen.queryByText('Replace')).toBeNull();
    expect(screen.queryByText('Remove')).toBeNull();
  });
});
