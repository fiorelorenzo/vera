import React from 'react';
import { fireEvent, render, screen } from '@testing-library/react';
import { MemberCard, RoleCard } from '../people/RoleCard';
import { VoicePickerToggle } from '../people/Pickers';
import { roleShapeProblems } from '../people/ops';
import { EMPTY_STAGED, stage } from '../ops';
import type { Staged } from '../ops';

// The people's names, avatars and memory counts are decoration the areas read from the head: none is asked here.
jest.mock('../usePeople', () => ({
  usePeopleProfiles: () => ({}),
  useMemoryCounts: () => undefined,
}));
jest.mock('~/hooks', () => ({
  useLocalize: () => (key: string) => key,
}));

const LABEL = 'com_tenant_settings_people_voice_picker';

const config = {
  access: { member: { grants: [], voices: ['*'], connectors: ['*'] } },
  roles: [
    { name: 'sales', capabilities: {}, members: ['sam@example.com'], voicePicker: true },
    { name: 'support', capabilities: {}, members: ['lia@example.com'] },
    { name: 'ops', admin: true, capabilities: {}, members: ['boss@example.com'] },
  ],
};
const options = { voices: [], connectors: [] };

const card = (
  index: number,
  onChange = jest.fn(),
  canManage = true,
  staged: Staged = EMPTY_STAGED,
) =>
  render(
    <RoleCard
      index={index}
      config={config}
      staged={staged}
      canManage={canManage}
      options={options}
      personal={false}
      onChange={onChange}
      onAddPerson={jest.fn()}
      onLink={jest.fn()}
      onEndAccess={jest.fn()}
      onChangeAddress={jest.fn()}
      language="en"
    />,
  );

describe('the voice picker switch of a role', () => {
  it('is a tick that is off unless the role says true, and stores the choice as a boolean on the role', () => {
    const onChange = jest.fn();
    const { unmount } = card(0, onChange);
    const on = screen.getByLabelText(LABEL, { exact: false });
    expect(on).toBeChecked();
    fireEvent.click(on);
    expect(onChange).toHaveBeenCalledWith(['roles', 0, 'voicePicker'], false);
    unmount();

    const turnedOn = jest.fn();
    card(1, turnedOn);
    const off = screen.getByLabelText(LABEL, { exact: false });
    expect(off).not.toBeChecked();
    fireEvent.click(off);
    expect(turnedOn).toHaveBeenCalledWith(['roles', 1, 'voicePicker'], true);
  });

  it('is on the administrator role too, which is how the owner keeps it for themself', () => {
    const onChange = jest.fn();
    card(2, onChange);
    const box = screen.getByLabelText(LABEL, { exact: false });
    expect(box).not.toBeChecked();
    fireEvent.click(box);
    expect(onChange).toHaveBeenCalledWith(['roles', 2, 'voicePicker'], true);
  });

  it('shows a staged change before it is saved', () => {
    card(1, jest.fn(), true, stage(EMPTY_STAGED, config, ['roles', 1, 'voicePicker'], true));
    expect(screen.getByLabelText(LABEL, { exact: false })).toBeChecked();
  });

  it('cannot be changed without users.manage', () => {
    card(1, jest.fn(), false);
    expect(screen.getByLabelText(LABEL, { exact: false })).toBeDisabled();
  });

  it('is on the built-in member role, for everyone in no role', () => {
    const onChange = jest.fn();
    render(
      <MemberCard
        config={config}
        staged={EMPTY_STAGED}
        canManage
        options={options}
        personal={false}
        onChange={onChange}
      />,
    );
    const box = screen.getByLabelText(LABEL, { exact: false });
    expect(box).not.toBeChecked();
    fireEvent.click(box);
    expect(onChange).toHaveBeenCalledWith(['access', 'member', 'voicePicker'], true);
  });

  it('reads an absent key as off', () => {
    render(<VoicePickerToggle value={undefined} onChange={jest.fn()} />);
    expect(screen.getByLabelText(LABEL, { exact: false })).not.toBeChecked();
  });

  it('is a key a role may carry, and only as true or false', () => {
    expect(roleShapeProblems({ name: 'x', capabilities: {}, voicePicker: true })).toEqual([]);
    expect(roleShapeProblems({ name: 'x', capabilities: {}, voicePicker: 'yes' })).toContain(
      'voicePicker must be true or false',
    );
  });
});
