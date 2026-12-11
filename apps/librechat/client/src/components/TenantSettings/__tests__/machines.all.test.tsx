import React from 'react';
import { fireEvent, render, screen, within } from '@testing-library/react';
import Machines from '../areas/Machines';
import type { OwnedMachine } from '../useAllMachines';
import type { AreaProps } from '../areas/types';

let mockAnswer: { isLoading: boolean; isError: boolean; data?: { machines: OwnedMachine[] } };
jest.mock('../useAllMachines', () => ({ useAllMachines: () => mockAnswer }));
jest.mock('../usePeople', () => ({ usePeopleProfiles: () => ({}) }));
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

const machine = (over: Partial<OwnedMachine> = {}): OwnedMachine => ({
  id: 'laptop',
  name: 'Laptop',
  os: 'macOS',
  hostname: 'laptop.local',
  createdAt: '2026-11-01T10:00:00.000Z',
  lastSeenAt: new Date().toISOString(),
  lastSyncAt: new Date().toISOString(),
  clientVersion: '0.1.0-rc.41',
  agents: [],
  receives: { memory: true, skills: true, rules: false, connectors: true },
  keyPrefix: 'abcd',
  memoryOnly: false,
  revokedAt: null,
  skills: null,
  revision: null,
  hooks: { 'reflect-gate': true, 'gmail-format-guard': true, 'ui-render-reminder': true },
  hookStates: [],
  hooksChangedAt: null,
  owner: { email: 'giulia@example.com', name: 'Giulia', avatar: null },
  ...over,
});

const area = () => render(<Machines {...({ lang: 'en' } as AreaProps)} />);

describe('everyone’s machines', () => {
  beforeEach(() => {
    mockAnswer = { isLoading: false, isError: false, data: { machines: [machine()] } };
  });

  it('lists each machine with its owner, state, receives and client version, and no details or actions', () => {
    area();
    const row = screen.getByTestId('machine-laptop');
    expect(within(row).getByText('Laptop')).toBeTruthy();
    expect(within(row).getByText('Giulia')).toBeTruthy();
    expect(within(row).getByText('0.1.0-rc.41')).toBeTruthy();
    expect(within(row).getByText('Memory · Skills · Connectors')).toBeTruthy();
    expect(within(row).queryByRole('button')).toBeNull();
    expect(screen.getByRole('columnheader', { name: 'Owner' })).toBeTruthy();
  });

  it('says so for a machine whose person the head no longer has', () => {
    mockAnswer = {
      isLoading: false,
      isError: false,
      data: { machines: [machine({ owner: null })] },
    };
    area();
    expect(screen.getByText('No owner')).toBeTruthy();
  });

  it('shows a guided empty state, and an error in words', () => {
    mockAnswer = { isLoading: false, isError: false, data: { machines: [] } };
    const { unmount } = area();
    expect(screen.getByText('No machine yet')).toBeTruthy();
    unmount();
    mockAnswer = { isLoading: false, isError: true };
    area();
    expect(screen.getByText('The machines are not available right now.')).toBeTruthy();
  });

  it('filters by person when more than one has a machine, as the browsers do', () => {
    mockAnswer = {
      isLoading: false,
      isError: false,
      data: {
        machines: [
          machine({ id: 'laptop', name: 'Laptop' }),
          machine({ id: 'desk', name: 'Desk' }),
          machine({
            id: 'box',
            name: 'Box',
            owner: { email: 'marco@example.com', name: 'Marco', avatar: null },
          }),
        ],
      },
    };
    area();
    expect(screen.getByRole('radio', { name: 'All 3' })).toBeTruthy();
    fireEvent.click(screen.getByRole('radio', { name: 'Marco 1' }));
    expect(screen.getByTestId('machine-box')).toBeTruthy();
    expect(screen.queryByTestId('machine-laptop')).toBeNull();
    fireEvent.click(screen.getByRole('radio', { name: 'Giulia 2' }));
    expect(screen.getByTestId('machine-laptop')).toBeTruthy();
    expect(screen.getByTestId('machine-desk')).toBeTruthy();
    expect(screen.queryByTestId('machine-box')).toBeNull();
  });

  it('has no filter when one person has every machine', () => {
    area();
    expect(screen.queryByRole('radiogroup', { name: 'Show the machines of' })).toBeNull();
  });
});
