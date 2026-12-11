import React from 'react';
import { fireEvent, render, screen } from '@testing-library/react';
import { StoredReach, useReachOptions } from '../people/Pickers';

// Logos have their own tests (`components/Logo`): here no logo is fetched, so each mark is its letter.
jest.mock('~/components/Logo/logo', () => ({
  ...jest.requireActual('~/components/Logo/logo'),
  useLogo: () => null,
}));
jest.mock('~/components/Logo/useBrowserPalette', () => ({ useBrowserPalette: () => undefined }));

jest.mock('~/hooks', () => ({
  useLocalize: () => (key: string) => key,
}));

const config = {
  voices: [{ id: 'chat', label: 'Chat' }],
  servers: [
    { name: 'linear-acme', title: 'Linear Acme' },
    { name: 'dispatch', title: 'Dispatch' },
    { name: 'handoff-studio', title: 'Handoff Studio' },
    { name: 'browser-sam', title: 'Browser Sam' },
    { name: 'skills' },
  ],
};
const OWN = ['dispatch', 'handoff-studio', 'browser-sam', 'skills'];

function Probe({ connectors, onConnectors }: { connectors: unknown; onConnectors: () => void }) {
  const options = useReachOptions(config, 'en', OWN);
  return (
    <StoredReach
      voices={['*']}
      connectors={connectors}
      options={options}
      onVoices={jest.fn()}
      onConnectors={onConnectors}
    />
  );
}

describe('the connectors a role picks', () => {
  it('offers only real connectors, not the installation own services or a browser mount', () => {
    render(<Probe connectors={['linear-acme']} onConnectors={jest.fn()} />);
    expect(screen.getByLabelText('Linear Acme')).toBeChecked();
    for (const name of ['Dispatch', 'Handoff Studio', 'Browser Sam', 'Skills']) {
      expect(screen.queryByLabelText(name)).toBeNull();
    }
  });

  it('keeps a list that still names a service valid, shows it without the service, and stores what is ticked next', () => {
    const onConnectors = jest.fn();
    render(<Probe connectors={['linear-acme', 'dispatch']} onConnectors={onConnectors} />);
    expect(screen.queryByLabelText('dispatch')).toBeNull();
    fireEvent.click(screen.getByLabelText('Linear Acme'));
    // the last real one unticked is held, not stored, and nothing is rewritten behind the person's back
    expect(onConnectors).not.toHaveBeenCalled();
  });

  it('does not read a list naming only a service as "Everything"', () => {
    render(<Probe connectors={['dispatch']} onConnectors={jest.fn()} />);
    const everything = screen.getAllByLabelText('com_tenant_settings_people_scope_all')[1];
    expect(everything).not.toBeChecked();
    expect(screen.getByLabelText('dispatch')).toBeChecked();
  });
});
