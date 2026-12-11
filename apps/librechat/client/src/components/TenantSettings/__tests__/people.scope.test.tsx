import React from 'react';
import { fireEvent, render, screen } from '@testing-library/react';
import { StoredScope } from '../people/ScopePicker';

// The keys of this area are merged into the translation files by the orchestrator, so the mock answers the key itself.
jest.mock('~/hooks', () => ({
  useLocalize: () => (key: string) => key,
}));

const options = [
  { value: 'vera', label: 'Vera' },
  { value: 'ops', label: 'Ops' },
];

const draw = (list: unknown, onList = jest.fn()) => {
  render(
    <StoredScope
      legend="Which voices"
      options={options}
      empty="none"
      list={list}
      onList={onList}
    />,
  );
  return onList;
};

describe('StoredScope', () => {
  it('shows everything for a list holding *, with no tick list', () => {
    draw(['*']);
    expect(screen.getByLabelText('com_tenant_settings_people_scope_all')).toBeChecked();
    expect(screen.queryByLabelText('Vera')).toBeNull();
  });

  it('stores only what is ticked, and never stores an empty list', () => {
    const onList = draw(['*']);
    fireEvent.click(screen.getByLabelText('com_tenant_settings_people_scope_only'));
    // "Only these" with nothing ticked is held, not stored, and says what to do.
    expect(onList).not.toHaveBeenCalled();
    expect(screen.getByText('com_tenant_settings_people_scope_pick_any')).toBeTruthy();
    fireEvent.click(screen.getByLabelText('Vera'));
    expect(onList).toHaveBeenCalledWith(['vera']);
  });

  it('goes back to everything as ["*"]', () => {
    const onList = draw(['vera']);
    expect(screen.getByLabelText('Vera')).toBeChecked();
    fireEvent.click(screen.getByLabelText('com_tenant_settings_people_scope_all'));
    expect(onList).toHaveBeenCalledWith(['*']);
  });

  it('unticking the last one is held, not turned into everything', () => {
    const onList = draw(['vera']);
    fireEvent.click(screen.getByLabelText('Vera'));
    expect(onList).not.toHaveBeenCalled();
    expect(screen.getByText('com_tenant_settings_people_scope_pick_any')).toBeTruthy();
  });
});
