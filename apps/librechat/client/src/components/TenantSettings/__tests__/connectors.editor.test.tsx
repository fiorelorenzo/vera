import React from 'react';
import { fireEvent, render, screen } from '@testing-library/react';
import { ConnectorEditor } from '../connectors/ConnectorEditor';
import { EMPTY_STAGED } from '../ops';
import type { CredentialRow } from '../types';

// The locale fragments are merged into the translation files by the orchestrator, so a key may still read as itself here.
jest.mock('~/hooks', () => ({
  useLocalize: () => (key: string) => key,
}));

jest.mock('../useTenantSettings', () => ({
  useSetCredential: () => ({ mutate: jest.fn(), isLoading: false, error: null }),
  useRemoveCredential: () => ({ mutate: jest.fn(), isLoading: false, error: null }),
  problemText: () => '',
}));

const config = {
  voices: [
    { id: 'main', label: 'Main', servers: ['crm'] },
    { id: 'side', label: 'Side', servers: [] },
  ],
  servers: [
    {
      name: 'crm',
      title: 'Sales CRM',
      transport: { kind: 'streamable-http', url: 'https://crm.example.com/mcp' },
      auth: { kind: 'header', header: 'Authorization', ref: 'CONN_CRM_KEY', scheme: 'Bearer' },
      approval: { ask: ['delete_contact'], deny: [] },
    },
  ],
};

const credential: CredentialRow = {
  ref: 'CONN_CRM_KEY',
  set: true,
  updatedAt: null,
  source: 'vault',
  editable: true,
  reason: null,
  usedBy: ['server crm'],
};

const props = (over: Partial<React.ComponentProps<typeof ConnectorEditor>> = {}) => ({
  server: config.servers[0],
  index: 0,
  config,
  staged: EMPTY_STAGED,
  catalog: {
    servers: {
      crm: [
        { name: 'delete_contact', key: 'delete_contact_mcp_crm', cost: 10 },
        { name: 'list_contacts', key: 'list_contacts_mcp_crm', cost: 10 },
      ],
    },
    own: {},
  },
  lang: 'en',
  canWrite: true,
  canKeys: true,
  canPeople: false,
  credential,
  removeBlocked: false,
  onChange: jest.fn(),
  onRemove: jest.fn(),
  onDone: jest.fn(),
  ...over,
});

describe('ConnectorEditor', () => {
  it("stages the voice change as that voice's own new list", () => {
    const p = props();
    render(<ConnectorEditor {...p} />);
    fireEvent.click(screen.getByLabelText('Side'));
    expect(p.onChange).toHaveBeenCalledWith(['voices', 1, 'servers'], ['crm']);
  });

  it('says in words that a connector needs a voice once the last one is unticked', () => {
    const p = props();
    const { rerender } = render(<ConnectorEditor {...p} />);
    expect(screen.queryByText('com_tenant_settings_connectors_who_last')).toBeNull();
    fireEvent.click(screen.getByLabelText('Main'));
    expect(p.onChange).toHaveBeenCalledWith(['voices', 0, 'servers'], []);
    rerender(
      <ConnectorEditor
        {...p}
        staged={{
          ...EMPTY_STAGED,
          edits: { '["voices",0,"servers"]': { path: ['voices', 0, 'servers'], value: [] } },
        }}
      />,
    );
    expect(screen.getByText('com_tenant_settings_connectors_who_last')).toBeTruthy();
  });

  it('binds the "ask first" list to the connector\'s own approval list, by tool name', () => {
    const p = props();
    render(<ConnectorEditor {...p} />);
    expect((screen.getByLabelText('Delete contact') as HTMLInputElement).checked).toBe(true);
    expect((screen.getByLabelText('List contacts') as HTMLInputElement).checked).toBe(false);
    fireEvent.click(screen.getByLabelText('List contacts'));
    expect(p.onChange).toHaveBeenCalledWith(
      ['servers', 0, 'approval', 'ask'],
      ['delete_contact', 'list_contacts'],
    );
  });

  it('keeps removing off while other edits wait, and when the key cannot be changed', () => {
    const { rerender } = render(<ConnectorEditor {...props({ removeBlocked: true })} />);
    const remove = () =>
      screen.getByText('com_tenant_settings_connectors_remove') as HTMLButtonElement;
    expect(remove().disabled).toBe(true);
    rerender(<ConnectorEditor {...props({ canKeys: false })} />);
    expect(remove().disabled).toBe(true);
    const p = props();
    rerender(<ConnectorEditor {...p} />);
    fireEvent.click(remove());
    expect(p.onRemove).toHaveBeenCalledTimes(1);
  });

  it('shows a key kept by the installation as set and cannot be removed with the connector, and says why', () => {
    const managed = { ...credential, editable: false, shared: true, source: 'file' as const };
    render(<ConnectorEditor {...props({ credential: managed })} />);
    expect(screen.getByText('com_tenant_settings_cred_managed_file')).toBeTruthy();
    expect(screen.getByText('com_tenant_settings_cred_set')).toBeTruthy();
    expect(
      (screen.getByText('com_tenant_settings_connectors_remove') as HTMLButtonElement).disabled,
    ).toBe(true);
    expect(screen.getByText('com_tenant_settings_connectors_remove_managed')).toBeTruthy();
  });

  it('says each person signs in with their own account for an OAuth connector, not that no key is needed', () => {
    const oauth = { ...config.servers[0], auth: { kind: 'oauth' } };
    render(<ConnectorEditor {...props({ server: oauth, credential: undefined })} />);
    expect(screen.getByText('com_tenant_settings_connectors_key_person')).toBeTruthy();
    expect(screen.queryByText('com_tenant_settings_connectors_key_none')).toBeNull();
  });
});
