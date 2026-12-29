import { act, fireEvent, render, renderHook, screen, waitFor } from '@testing-library/react';
import { AccessRoleIds, PrincipalType, ResourceType } from 'librechat-data-provider';
import type { TPrincipal } from 'librechat-data-provider';
import GrantAudience from '../GrantAudience';
import useGrantDraft from '../useGrantDraft';
import '@testing-library/jest-dom';

const mockSend = jest.fn();
const mockRights = { people: true, everyone: false };
let mockData: { principals: TPrincipal[]; public: boolean } | undefined;
let mockReadError: Error | null = null;

jest.mock('@tanstack/react-query', () => ({
  ...jest.requireActual('@tanstack/react-query'),
  useQueryClient: () => ({ invalidateQueries: jest.fn() }),
}));
jest.mock('~/hooks', () => ({
  useLocalize: () => (key: string, options?: Record<string, unknown>) =>
    options == null ? key : `${key} ${JSON.stringify(options)}`,
  useAuthContext: () => ({ user: { id: 'me', role: 'USER' } }),
  useCanSharePublic: () => mockRights.everyone,
  usePeoplePickerPermissions: () => ({
    hasPeoplePickerAccess: mockRights.people,
    peoplePickerTypeFilter: null,
  }),
  useResourcePermissionState: (resourceType: ResourceType) => {
    const { getResourceConfig } = jest.requireActual('~/utils/resources');
    return {
      config: getResourceConfig(resourceType),
      permissionsData: mockData,
      updatePermissionsMutation: { isLoading: false, mutateAsync: mockSend },
      permissionsError: mockReadError,
      isFetchingPermissions: false,
      refetchPermissions: jest.fn(),
      currentShares: mockData?.principals ?? [],
      currentIsPublic: mockData?.public ?? false,
      currentPublicRole: undefined,
    };
  },
}));
jest.mock('~/data-provider/Teams', () => ({
  useTeams: () => undefined,
  useTeamPeople: () => new Map(),
  useTakeableTeams: () => [],
}));
jest.mock('~/data-provider', () => ({ useGetStartupConfig: () => ({ data: {} }) }));
jest.mock('@librechat/client', () => ({
  ...jest.requireActual('@librechat/client'),
  useToastContext: () => ({ showToast: jest.fn() }),
}));
jest.mock('../PeoplePicker/UnifiedPeopleSearch', () => ({
  __esModule: true,
  default: ({ onAddPeople }: { onAddPeople: (picked: TPrincipal[]) => void }) => (
    <button
      type="button"
      aria-label="pick-marta"
      onClick={() => onAddPeople([{ type: 'user' as PrincipalType, id: 'marta', name: 'Marta' }])}
    />
  ),
}));
jest.mock('../PeoplePickerAdminSettings', () => ({ __esModule: true, default: () => null }));

const me: TPrincipal = {
  type: PrincipalType.USER,
  id: 'me',
  name: 'Me',
  accessRoleId: AccessRoleIds.AGENT_OWNER,
};

const panel = () => (
  <GrantAudience
    resourceType={ResourceType.PROJECT}
    resourceDbId="p1"
    name="Atlas"
    testId="project-share"
    copyUrl="http://localhost/projects/p1"
    sees="what they see"
    ownerRow
  />
);
const draw = () => {
  const view = render(panel());
  /** The grants were read again: the same panel, drawn over the new answer. */
  return () => view.rerender(panel());
};

const viewer = (id: string, name: string): TPrincipal => ({
  type: PrincipalType.USER,
  id,
  name,
  accessRoleId: AccessRoleIds.PROJECT_VIEWER,
});

const openPanel = () => fireEvent.click(screen.getByTestId('audience-button'));

beforeEach(() => {
  mockSend.mockReset().mockResolvedValue({});
  mockRights.people = true;
  mockRights.everyone = false;
  mockData = { principals: [], public: false };
  mockReadError = null;
});

describe('GrantAudience', () => {
  it('shows no button to a person who may not share', () => {
    mockRights.people = false;
    draw();
    expect(screen.queryByTestId('audience-button')).toBeNull();
  });

  it('writes nothing before Share is pressed, and then what was chosen', async () => {
    draw();
    openPanel();
    expect(screen.getByTestId('project-share-save')).toBeDisabled();
    fireEvent.click(screen.getByLabelText('pick-marta'));
    expect(mockSend).not.toHaveBeenCalled();

    fireEvent.click(screen.getByTestId('project-share-save'));
    await waitFor(() => expect(mockSend).toHaveBeenCalledTimes(1));
    expect(mockSend.mock.calls[0][0].data).toEqual({
      updated: [
        expect.objectContaining({ id: 'marta', accessRoleId: AccessRoleIds.PROJECT_VIEWER }),
      ],
      removed: [],
    });
  });

  it('keeps the choices and says so when the save fails, and drops them when closed', async () => {
    jest.spyOn(console, 'error').mockImplementation(() => undefined);
    mockSend.mockRejectedValue(new Error('nope'));
    draw();
    openPanel();
    fireEvent.click(screen.getByLabelText('pick-marta'));
    fireEvent.click(screen.getByTestId('project-share-save'));

    expect(await screen.findByTestId('project-share-error')).toHaveTextContent(
      'com_ui_permissions_failed_update',
    );
    expect(screen.getByTestId('project-share-people')).toHaveTextContent('Marta');
    expect(screen.getByTestId('project-share-save')).toBeEnabled();

    fireEvent.click(screen.getByLabelText('com_ui_close'));
    openPanel();
    expect(screen.getByTestId('project-share-people')).not.toHaveTextContent('Marta');
    expect(screen.queryByTestId('project-share-error')).toBeNull();
  });

  it('keeps an edit over grants read again, and neither gives back nor takes away what changed elsewhere', async () => {
    mockData = { principals: [viewer('zed', 'Zed')], public: false };
    const readAgain = draw();
    openPanel();
    fireEvent.click(screen.getByLabelText('pick-marta'));

    mockData = { principals: [viewer('dan', 'Dan')], public: false };
    readAgain();
    const people = screen.getByTestId('project-share-people');
    expect(people).toHaveTextContent('Marta');
    expect(people).toHaveTextContent('Dan');
    expect(people).not.toHaveTextContent('Zed');

    fireEvent.click(screen.getByTestId('project-share-save'));
    await waitFor(() => expect(mockSend).toHaveBeenCalledTimes(1));
    expect(mockSend.mock.calls[0][0].data).toEqual({
      updated: [expect.objectContaining({ id: 'marta' })],
      removed: [],
    });
  });

  it('keeps the panel and the choices when the grants cannot be read again, and waits to save', () => {
    const readAgain = draw();
    openPanel();
    fireEvent.click(screen.getByLabelText('pick-marta'));

    mockReadError = new Error('down');
    readAgain();
    expect(screen.getByTestId('project-share-load-error')).toBeInTheDocument();
    expect(screen.getByTestId('project-share-people')).toHaveTextContent('Marta');
    expect(screen.getByTestId('project-share-save')).toBeDisabled();
  });

  it('does not count the person looking among those who see it', () => {
    mockData = { principals: [me], public: false };
    draw();
    expect(screen.getByTestId('audience-button')).toHaveAttribute('data-state-audience', 'private');
  });
});

describe('useGrantDraft', () => {
  it('refuses to save an agent left without an owner', async () => {
    mockData = { principals: [me], public: false };
    const { result } = renderHook(() =>
      useGrantDraft(ResourceType.AGENT, 'a1', { insights: false }),
    );
    act(() => result.current.setRole('user-me', AccessRoleIds.AGENT_VIEWER));
    expect(result.current.hasAtLeastOneOwner).toBe(false);
    expect(result.current.canSave).toBe(false);
  });
});
