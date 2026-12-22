import React from 'react';
import { fireEvent, render, screen } from '@testing-library/react';
import { MachineScope } from '../connectors/MachineScope';

jest.mock('~/hooks', () => ({ useLocalize: () => (key: string) => key }));
jest.mock('../useAllMachines', () => ({
  useAllMachines: () => ({
    data: {
      machines: [
        {
          id: 'laptop',
          name: 'Laptop',
          revokedAt: null,
          owner: { email: 'Ada@example.com', name: 'Ada' },
        },
        {
          id: 'old',
          name: 'Old',
          revokedAt: '2026-01-01',
          owner: { email: 'ada@example.com', name: 'Ada' },
        },
      ],
    },
  }),
}));

const setup = (value: unknown, unset: 'all' | 'none' = 'all') => {
  const onChange = jest.fn();
  render(<MachineScope value={value} unset={unset} canList disabled={false} onChange={onChange} />);
  fireEvent.click(screen.getByRole('button', { name: /machines_title/ }));
  return onChange;
};
const radio = (choice: string) =>
  screen.getByRole('radio', { name: `com_tenant_settings_connectors_machines_${choice}` });

describe('which connected machines get a connector', () => {
  it('shows what an unset scope does, and stages the choice made', () => {
    const onChange = setup(undefined, 'none');
    expect(radio('none')).toBeChecked();
    fireEvent.click(radio('all'));
    expect(onChange).toHaveBeenCalledWith('all');
  });

  it('lists the live machines by owner and id, and ticks one', () => {
    const onChange = setup([]);
    expect(screen.queryByRole('checkbox', { name: /Old/ })).toBeNull();
    fireEvent.click(screen.getByRole('checkbox', { name: /Laptop/ }));
    expect(onChange).toHaveBeenCalledWith(['ada@example.com/laptop']);
  });
});
