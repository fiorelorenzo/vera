import '@testing-library/jest-dom/extend-expect';
import { render } from '@testing-library/react';
import { PermissionTypes, Permissions, SystemRoles } from 'librechat-data-provider';
import AdminSettingsDialog from '../AdminSettingsDialog';

/** Stable objects: a fresh `defaultValues` on every render would re-run the form reset effect forever. */
const mockSelector = {
  selectedRole: 'USER',
  isSelectedCustomRole: false,
  isCustomRoleLoading: false,
  isCustomRoleError: false,
  defaultValues: { use: true },
  roleDropdownItems: [],
};
const mockAuth = { user: { role: 'ADMIN' } };

jest.mock('~/hooks', () => ({
  useLocalize: () => (key: string) => key,
  useAuthContext: () => mockAuth,
  useRoleSelector: () => mockSelector,
}));

/**
 * LOR-695: role permissions have one source, the tenant file. An administrator is given no button that edits them from the
 * head, because the next `sync-roles` would undo the change and the switch would mislead in the meantime.
 */
describe('AdminSettingsDialog', () => {
  it('renders nothing, even for an administrator', () => {
    const { container } = render(
      <AdminSettingsDialog
        permissionType={PermissionTypes.AGENTS}
        sectionKey={'com_ui_agents' as never}
        permissions={[{ permission: Permissions.USE, labelKey: 'com_ui_agents' as never }]}
        menuId="agents-role-menu"
        mutation={{ mutate: jest.fn(), isLoading: false }}
      />,
    );

    expect(SystemRoles.ADMIN).toBe('ADMIN');
    expect(container).toBeEmptyDOMElement();
  });
});
