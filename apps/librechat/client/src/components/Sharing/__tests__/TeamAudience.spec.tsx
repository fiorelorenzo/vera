/** TENANT-ONLY: the person's teams as rows of the panel that says who sees a project, and what a change of them says. */
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { AccessRoleIds, PrincipalType, ResourceType } from 'librechat-data-provider';
import type { TPrincipal } from 'librechat-data-provider';
import GrantAudience from '../GrantAudience';
import '@testing-library/jest-dom';

const mockSend = jest.fn();
const mockInvalidate = jest.fn();
let mockData: {
  principals: TPrincipal[];
  public: boolean;
  projectTeam?: { owning?: { id: string; name: string; returnsTo: string }; detaches: boolean };
};
let mockTeams: { teams: object[]; mayMake: boolean } | undefined;
let mockPeople: Map<string, Set<string>>;

jest.mock('@tanstack/react-query', () => ({
  ...jest.requireActual('@tanstack/react-query'),
  useQueryClient: () => ({ invalidateQueries: mockInvalidate }),
}));
jest.mock('~/hooks', () => ({
  useLocalize: () => (key: string, options?: Record<string, unknown>) =>
    options == null ? key : `${key} ${JSON.stringify(options)}`,
  useAuthContext: () => ({ user: { id: 'me', role: 'USER' } }),
  useCanSharePublic: () => false,
  usePeoplePickerPermissions: () => ({
    hasPeoplePickerAccess: true,
    peoplePickerTypeFilter: null,
  }),
  useResourcePermissionState: (resourceType: ResourceType) => {
    const { getResourceConfig } = jest.requireActual('~/utils/resources');
    return {
      config: getResourceConfig(resourceType),
      permissionsData: mockData,
      updatePermissionsMutation: { isLoading: false, mutateAsync: mockSend },
      permissionsError: null,
      isFetchingPermissions: false,
      refetchPermissions: jest.fn(),
      currentShares: mockData.principals,
      currentIsPublic: false,
      currentPublicRole: undefined,
    };
  },
}));
jest.mock('~/data-provider', () => ({ useGetStartupConfig: () => ({ data: {} }) }));
jest.mock('~/data-provider/Teams', () => ({
  useTeams: () => mockTeams,
  useTeamPeople: () => mockPeople,
}));
/** A select as the DOM has one, so that a level is chosen as a person chooses it. */
jest.mock('../AudiencePeople', () => ({
  ...jest.requireActual('../AudiencePeople'),
  LevelSelect: ({
    levels,
    value,
    disabled,
    onChange,
    onRemove,
    testId,
  }: {
    levels: Array<{ id: string }>;
    value?: string;
    disabled: boolean;
    onChange: (role: string) => void;
    onRemove?: () => void;
    testId: string;
  }) => (
    <select
      data-testid={testId}
      value={value ?? 'remove'}
      disabled={disabled}
      onChange={(event) =>
        event.target.value === 'remove' ? onRemove?.() : onChange(event.target.value)
      }
    >
      <option value="remove" />
      {levels.map((level) => (
        <option key={level.id} value={level.id}>
          {level.id}
        </option>
      ))}
    </select>
  ),
}));
jest.mock('@librechat/client', () => ({
  ...jest.requireActual('@librechat/client'),
  useToastContext: () => ({ showToast: jest.fn() }),
}));
jest.mock('../PeoplePicker/UnifiedPeopleSearch', () => ({
  __esModule: true,
  default: () => null,
}));
jest.mock('../PeoplePickerAdminSettings', () => ({ __esModule: true, default: () => null }));

const VIEW = AccessRoleIds.PROJECT_VIEWER;
const EDIT = AccessRoleIds.PROJECT_EDITOR;
const team = (id: string, name: string, kind: string, can: string[], people: number) => ({
  id,
  name,
  kind,
  can,
  people,
  roles: [],
});
const TEAMS = [
  team('home', 'Acme', 'home', [], 3),
  team('rebase', 'Rebase', 'made', ['content.add', 'content.take'], 3),
  team('quiet', 'Quiet', 'made', [], 2),
];
const granted = (type: PrincipalType, id: string, name: string): TPrincipal => ({
  type,
  id,
  name,
  accessRoleId: VIEW,
});

const open = () => {
  render(
    <GrantAudience
      resourceType={ResourceType.PROJECT}
      resourceDbId="p1"
      name="Atlas"
      testId="share"
      copyUrl="http://localhost/projects/p1"
      sees="what they see"
    />,
  );
  fireEvent.click(screen.getByTestId('audience-button'));
};
const level = (id: string) => screen.queryByTestId(`share-team-level-${id}`);
const choose = (id: string, value: string) => fireEvent.change(level(id)!, { target: { value } });
const save = () => fireEvent.click(screen.getByTestId('share-save'));

beforeEach(() => {
  mockSend.mockReset().mockResolvedValue({});
  mockInvalidate.mockReset();
  mockData = { principals: [], public: false };
  mockTeams = { teams: TEAMS, mayMake: false };
  mockPeople = new Map([
    ['home', new Set(['me', 'sara', 'noa'])],
    ['rebase', new Set(['me', 'sara', 'elio'])],
  ]);
});

describe('teams in the share panel', () => {
  it('says nothing of teams where the installation has none', () => {
    mockTeams = undefined;
    open();
    expect(screen.queryByTestId('share-teams')).toBeNull();
    expect(screen.queryByTestId('share-seen-by')).toBeNull();
  });

  it('lists the teams a project may be given to, and not one where the person puts nothing', () => {
    open();
    expect(level('home')).toHaveValue('remove');
    expect(level('rebase')).toHaveValue('remove');
    expect(level('quiet')).toBeNull();
  });

  it('gives a team a level, says who will see it and that it becomes the team’s', async () => {
    open();
    choose('rebase', EDIT);
    expect(screen.getByTestId('share-seen-by')).toHaveTextContent('"count":2');
    expect(screen.getByTestId('share-becomes')).toHaveTextContent('com_audience_team_becomes');
    /* An editor's grant, and nothing to detach. */
    expect(screen.queryByTestId('share-read')).toBeNull();
    expect(screen.queryByTestId('share-detaches')).toBeNull();
    save();
    await waitFor(() => expect(mockSend).toHaveBeenCalledTimes(1));
    expect(mockSend.mock.calls[0][0].data).toEqual({
      updated: [expect.objectContaining({ type: 'team', id: 'rebase', accessRoleId: EDIT })],
      removed: [],
    });
    /* The page reads the project again: its giver may no longer do what an owner does. */
    await waitFor(() => expect(mockInvalidate).toHaveBeenCalledWith(['project', 'p1']));
  });

  it('says what giving takes from the giver only where it does', () => {
    mockData.projectTeam = { detaches: true };
    open();
    choose('rebase', VIEW);
    expect(screen.getByTestId('share-read')).toHaveTextContent('com_audience_team_only_read');
    expect(screen.getByTestId('share-detaches')).toBeInTheDocument();
    choose('rebase', 'remove');
    choose('home', EDIT);
    expect(screen.queryByTestId('share-becomes')).toBeNull();
  });

  it('asks in its own words before taking it from the team that owns it, alone in its save', () => {
    mockData.principals = [
      granted(PrincipalType.USER, 'sara', 'Sara'),
      granted(PrincipalType.TEAM, 'rebase', 'Rebase'),
    ];
    mockData.projectTeam = {
      owning: { id: 'rebase', name: 'Rebase', returnsTo: 'Noa' },
      detaches: false,
    };
    open();
    choose('rebase', 'remove');
    expect(screen.queryByTestId('share-still')).toBeNull();
    save();
    expect(screen.getByTestId('share-take')).toHaveTextContent(
      'com_audience_team_take_out_owned_named {"name":"Noa"}',
    );
    fireEvent.change(screen.getByTestId('share-level-user-sara'), { target: { value: 'remove' } });
    expect(screen.getByTestId('share-two-steps')).toHaveTextContent('com_audience_team_one_step');
    expect(screen.getByTestId('share-save')).toBeDisabled();
  });

  it('names the first made team chosen as the one a project becomes the own of', () => {
    mockTeams = {
      teams: [...TEAMS, team('atlas', 'Atlas', 'made', ['content.add'], 2)],
      mayMake: false,
    };
    open();
    choose('atlas', EDIT);
    choose('rebase', EDIT);
    expect(screen.getByTestId('share-becomes')).toHaveTextContent('"team":"Atlas"');
  });

  it('says whose an owned project stays when another team is given it', () => {
    mockData.principals = [granted(PrincipalType.TEAM, 'quiet', 'Quiet')];
    mockData.projectTeam = {
      owning: { id: 'quiet', name: 'Quiet', returnsTo: 'Noa' },
      detaches: false,
    };
    open();
    choose('rebase', EDIT);
    expect(screen.getByTestId('share-owned')).toHaveTextContent('"team":"Quiet"');
    expect(screen.queryByTestId('share-becomes')).toBeNull();
  });

  it('says who still sees it through a team once taken off by name', () => {
    mockData.principals = [
      granted(PrincipalType.USER, 'sara', 'Sara'),
      granted(PrincipalType.TEAM, 'rebase', 'Rebase'),
    ];
    open();
    const row = screen.getByTestId('share-level-user-sara');
    fireEvent.change(row, { target: { value: 'remove' } });
    expect(screen.getByTestId('share-still')).toHaveTextContent('com_audience_still_through');
    expect(screen.getByTestId('share-still')).toHaveTextContent('Rebase');
  });

  it('asks before a team loses it, says who keeps it by name, and saves on the yes alone', async () => {
    mockData.principals = [
      granted(PrincipalType.USER, 'elio', 'Elio'),
      granted(PrincipalType.TEAM, 'rebase', 'Rebase'),
    ];
    open();
    choose('rebase', 'remove');
    expect(screen.getByTestId('share-still')).toHaveTextContent('com_audience_still_without');

    save();
    expect(screen.getByTestId('share-take')).toHaveTextContent('com_audience_team_take_title');
    expect(mockSend).not.toHaveBeenCalled();
    fireEvent.click(screen.getByText('com_ui_cancel'));
    expect(screen.queryByTestId('share-take')).toBeNull();

    save();
    fireEvent.click(screen.getByTestId('share-take-confirm'));
    await waitFor(() => expect(mockSend).toHaveBeenCalledTimes(1));
    expect(mockSend.mock.calls[0][0].data).toEqual({
      updated: [],
      removed: [expect.objectContaining({ type: 'team', id: 'rebase' })],
    });
  });

  it('saves what is on screen at the yes, and drops the question on any edit after Save', async () => {
    mockData.principals = [
      granted(PrincipalType.TEAM, 'home', 'Acme'),
      granted(PrincipalType.TEAM, 'rebase', 'Rebase'),
    ];
    open();
    choose('home', 'remove');
    save();
    expect(screen.getByTestId('share-take')).toHaveAccessibleName(/com_audience_team_take_title/);
    expect(screen.getByText('com_ui_cancel')).toHaveFocus();

    /* One team restored and another taken: the question asked about the first is gone. */
    choose('home', VIEW);
    choose('rebase', 'remove');
    expect(screen.queryByTestId('share-take')).toBeNull();

    /* And back to what was asked about: it comes back with a new Save only. */
    choose('rebase', VIEW);
    choose('home', 'remove');
    expect(screen.queryByTestId('share-take')).toBeNull();

    save();
    fireEvent.click(screen.getByText('com_ui_cancel'));
    expect(screen.getByTestId('share-save')).toHaveFocus();
    expect(mockSend).not.toHaveBeenCalled();

    save();
    fireEvent.click(screen.getByTestId('share-take-confirm'));
    await waitFor(() => expect(mockSend).toHaveBeenCalledTimes(1));
    expect(mockSend.mock.calls[0][0].data.removed).toEqual([
      expect.objectContaining({ type: 'team', id: 'home' }),
    ]);
  });

  it('keeps “No access” reversible for a team the person may no longer put things in', () => {
    mockData.principals = [granted(PrincipalType.TEAM, 'quiet', 'Quiet')];
    open();
    choose('quiet', 'remove');
    choose('quiet', VIEW);
    expect(level('quiet')).toHaveValue(VIEW);
  });

  it('lets a team that already has it lose it, though the person may no longer put things there', () => {
    mockData.principals = [granted(PrincipalType.TEAM, 'quiet', 'Quiet')];
    open();
    expect(level('quiet')).toHaveValue(VIEW);
    expect(level('quiet')!.querySelectorAll('option')).toHaveLength(2);
  });

  it('keeps a grant left from when teams were on, to be taken back', () => {
    mockTeams = undefined;
    mockData.principals = [granted(PrincipalType.TEAM, 'rebase', 'Rebase')];
    open();
    expect(level('rebase')).toHaveValue(VIEW);
  });
});
