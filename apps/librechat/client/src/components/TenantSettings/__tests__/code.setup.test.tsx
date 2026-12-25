import React from 'react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router-dom';
import { render, screen, waitFor } from '@testing-library/react';
import Activate from '../code/Activate';
import LinearSetup from '../code/LinearSetup';
import VoiceTools from '../code/VoiceTools';
import type { AreaProps } from '../areas/types';

jest.mock('~/hooks', () => {
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const strings = require('~/locales/en/translation.json') as Record<string, string>;
  return {
    useLocalize: () => (key: string, values?: Record<string, string | number>) =>
      (strings[key] ?? key).replace(/\{\{(\w+)\}\}/g, (_m: string, name: string) =>
        String(values?.[name] ?? ''),
      ),
  };
});
const mockChange = jest.fn();
jest.mock('../useTenantSettings', () => ({
  ...jest.requireActual('../useTenantSettings'),
  useSaveChange: () => ({ mutate: mockChange, isLoading: false, isSuccess: false, error: null }),
}));
jest.mock('@tanstack/react-query', () => ({
  ...jest.requireActual('@tanstack/react-query'),
  useQueryClient: () => ({ invalidateQueries: jest.fn() }),
}));
const mockFinish = jest.fn();
const mockStart = jest.fn();
jest.mock('../code/useCodeAdmin', () => ({
  finishLinear: (answer: unknown) => mockFinish(answer),
  startLinear: (id: string) => mockStart(id),
  useCodeWrite: () => ({ mutate: jest.fn(), isLoading: false, error: null }),
}));

beforeEach(() => sessionStorage.clear());

const linear = (at = '/settings?area=code', installed = false, app: Record<string, string> = {}) =>
  render(
    <MemoryRouter initialEntries={[at]}>
      <LinearSetup
        domain="vera.example.com"
        installation={installed ? { id: 'linear', tracker: 'linear', app } : undefined}
        checks={
          installed
            ? ({ linear: [{ id: 'linear', connected: false }], webhookRefusedAt: null } as never)
            : undefined
        }
        lang="en"
        onJob={jest.fn()}
      />
    </MemoryRouter>,
  );

it('does not count a connector a person called code as the tools of Vera Code', () => {
  render(
    <VoiceTools
      voices={[{ id: 'chat', label: 'Vera', servers: ['code'] }]}
      servers={[{ name: 'code', auth: { ref: 'MCP_MINE' } }]}
      onJob={jest.fn()}
    />,
  );
  expect(screen.queryByRole('checkbox')).toBeNull();
  expect(screen.getByText(/already called code/)).toBeTruthy();
});

it('turns Vera Code on with Escalation, which its questions go through', async () => {
  const state = { revision: 'r1', config: { features: { escalation: false } } };
  render(<Activate {...({ state, canWrite: true, onJob: jest.fn() } as unknown as AreaProps)} />);
  await userEvent.click(screen.getByRole('button', { name: 'Turn Vera Code on' }));
  expect(mockChange.mock.calls[0][0]).toEqual({
    expectedRevision: 'r1',
    ops: [
      { op: 'set', path: ['features', 'code'], value: true },
      { op: 'set', path: ['features', 'escalation'], value: true },
    ],
  });
});

it('walks to the keys once the app is made, and remembers it', async () => {
  const first = linear();
  expect(screen.getByText('https://vera.example.com/api/tenant/code/linear/callback')).toBeTruthy();
  await userEvent.click(screen.getByRole('button', { name: "I've made it" }));
  first.unmount();
  linear();
  expect(screen.getByLabelText('Client secret')).toHaveProperty('type', 'password');
});

it('asks what Linear answered once, from the address, and says it', async () => {
  mockFinish.mockResolvedValue({ connected: false, problem: 'denied' });
  linear('/settings?area=code#linear?state=abc&error=access_denied', true);
  await waitFor(() => expect(screen.getByRole('alert').textContent).toContain('cancelled'));
  expect(mockFinish).toHaveBeenCalledTimes(1);
  expect(mockFinish).toHaveBeenCalledWith({ state: 'abc', error: 'access_denied' });
});

it('says which address to approve from when Linear would bring back elsewhere', async () => {
  mockStart.mockRejectedValue({ response: { data: { error: 'main_domain' } } });
  linear('/settings?area=code', true);
  await userEvent.click(screen.getByRole('button', { name: 'Connect Linear' }));
  await userEvent.click(screen.getByRole('button', { name: 'Go and approve' }));
  await waitFor(() =>
    expect(screen.getByText(/https:\/\/vera\.example\.com:? open Vera/)).toBeTruthy(),
  );
});

it('waits to be asked before walking through a tracker that is already there', () => {
  linear('/settings?area=code', true);
  expect(screen.queryByRole('button', { name: 'Go and approve' })).toBeNull();
  expect(screen.getByRole('button', { name: 'Connect Linear' })).toBeTruthy();
});

it('offers no change of keys that were put there by hand', async () => {
  linear('/settings?area=code', true, { clientId: 'CONN_VERA_CODE_LINEAR_ID' });
  await userEvent.click(screen.getByRole('button', { name: 'Connect Linear' }));
  expect(screen.getByRole('button', { name: 'Go and approve' })).toBeTruthy();
  expect(screen.queryByRole('button', { name: 'Change the keys' })).toBeNull();
});
