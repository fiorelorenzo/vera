import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { ReactNode } from 'react';
import ProjectCreateDialog from '../ProjectCreateDialog';
import ProjectFirstQuestion from '../ProjectFirstQuestion';
import ProjectShareFailed from '../ProjectShareFailed';
import {
  asksFirstQuestion,
  keepShareFailed,
  readFirstBrief,
  readShareFailed,
  sendFirstBrief,
  takeFirstBrief,
} from '../firstSteps';

const PROJECT = 'a'.repeat(24);
const mockCreate = jest.fn(async () => ({ _id: PROJECT, name: 'March event' }));
const mockShare = jest.fn();
const mockAsk = jest.fn();
const mockArm = jest.fn();
let mockMayShare = true;
let mockPrincipals: object[] = [];
let mockJobs: { activeJobIds: string[]; waitingJobIds?: string[] } = { activeJobIds: [] };
let mockTeams: { teams: object[] } | undefined;

jest.mock('~/hooks', () => ({
  useLocalize: () => (key: string) => key,
  useHasAccess: () => mockMayShare,
  useAuthContext: () => ({ user: { id: 'me' } }),
  usePeoplePickerPermissions: () => ({ hasPeoplePickerAccess: true, peoplePickerTypeFilter: null }),
}));
jest.mock('~/data-provider/Teams', () => ({
  useTeams: () => mockTeams,
  useTeamPeople: () => new Map(),
  useTakeableTeams: () => [],
}));
jest.mock('~/hooks/useAskInProject', () => ({ __esModule: true, default: () => mockAsk }));
jest.mock('~/components/PageShell', () => ({ usePagePhone: () => false }));
jest.mock('~/components/Sharing/usePrincipalName', () => ({
  __esModule: true,
  default: () => (person: { name: string }) => person.name,
}));
jest.mock('~/components/Sharing/PeoplePicker/UnifiedPeopleSearch', () => ({
  __esModule: true,
  default: ({ onAddPeople }: { onAddPeople: (people: object[]) => void }) => (
    <button
      type="button"
      data-testid="pick"
      onClick={() => onAddPeople([{ type: 'user', id: 'u2', idOnTheSource: 'u2', name: 'Noa' }])}
    />
  ),
}));
jest.mock('~/components/Sharing/AudiencePeople', () => ({
  PersonRow: ({ name }: { name: string }) => <li>{name}</li>,
  /* A team's row alone: one press gives it the level. */
  LevelSelect: ({ testId, onChange }: { testId: string; onChange: (role: string) => void }) =>
    testId.startsWith('project-create-team') ? (
      <button type="button" data-testid={testId} onClick={() => onChange('project_editor')} />
    ) : null,
  levelsOf: () => [],
}));
jest.mock('librechat-data-provider/react-query', () => ({
  useUpdateResourcePermissionsMutation: () => ({
    mutateAsync: mockShare,
    mutate: mockShare,
    isLoading: false,
  }),
  useGetResourcePermissionsQuery: () => ({ data: { principals: mockPrincipals } }),
}));
jest.mock('~/data-provider', () => ({
  useCreateProjectMutation: () => ({ mutateAsync: mockCreate }),
  useGetStartupConfig: () => ({ data: { projectPagesEnabled: true } }),
  useVeraQuery: () => ({ data: undefined }),
  useProjectWorkQuery: () => ({ data: { links: [], connectors: [] } }),
  useProjectPagesQuery: () => ({ refetch: () => Promise.resolve() }),
  useActiveJobs: () => ({ data: mockJobs }),
  useArmFirstBrief: () => ({ mutateAsync: mockArm, isLoading: false }),
}));
jest.mock('~/components/MyAgents/useVeraFace', () => ({ __esModule: true, default: () => ({}) }));
jest.mock('~/components/Face', () => ({ Face: () => null }));
jest.mock('../Pages/LinkWorkDialog', () => ({ __esModule: true, default: () => null }));
jest.mock('../ProjectChatPicker', () => ({ __esModule: true, default: () => null }));
jest.mock('../ProjectResources', () => ({ __esModule: true, default: () => null }));
jest.mock('../ProjectParentField', () => ({
  __esModule: true,
  default: () => <div data-testid="parent" />,
}));
jest.mock('@librechat/client', () => ({
  ...jest.requireActual('@librechat/client'),
  useToastContext: () => ({ showToast: jest.fn() }),
}));

const wrap = (node: ReactNode) =>
  render(
    <QueryClientProvider client={new QueryClient()}>
      <MemoryRouter>{node}</MemoryRouter>
    </QueryClientProvider>,
  );

beforeEach(() => {
  mockTeams = undefined;
  sessionStorage.clear();
  mockCreate.mockClear();
  mockShare.mockReset();
  mockAsk.mockClear();
  mockArm.mockReset().mockResolvedValue({});
  mockMayShare = true;
  mockPrincipals = [];
  mockJobs = { activeJobIds: [] };
});

const fillName = () =>
  fireEvent.change(screen.getByRole('textbox', { name: 'com_ui_project_name' }), {
    target: { value: 'March event' },
  });
const create = () => fireEvent.click(screen.getByRole('button', { name: 'com_ui_create_project' }));

describe('a new project', () => {
  it('asks its name and who sees it, and nothing else', async () => {
    wrap(<ProjectCreateDialog open onOpenChange={jest.fn()} />);
    expect(screen.getAllByRole('textbox')).toHaveLength(1);
    expect(screen.getAllByRole('radio')).toHaveLength(2);
    expect(screen.queryByTestId('parent')).toBeNull();
    fillName();
    create();
    await waitFor(() => expect(mockCreate).toHaveBeenCalledWith({ name: 'March event' }));
    expect(mockShare).not.toHaveBeenCalled();
  });

  it('does not offer to share to who may not', () => {
    mockMayShare = false;
    wrap(<ProjectCreateDialog open onOpenChange={jest.fn()} />);
    expect(screen.queryByRole('radio')).toBeNull();
  });

  it('keeps the project private when sharing fails, says so and retries', async () => {
    mockShare.mockRejectedValueOnce(new Error('refused'));
    jest.spyOn(console, 'error').mockImplementationOnce(() => undefined);
    const onCreated = jest.fn();
    const { unmount } = wrap(
      <ProjectCreateDialog open onOpenChange={jest.fn()} onCreated={onCreated} />,
    );
    fillName();
    fireEvent.click(screen.getByRole('radio', { name: 'com_ui_project_some_people' }));
    expect(screen.getByRole('button', { name: 'com_ui_create_project' })).toBeDisabled();
    fireEvent.click(screen.getByTestId('pick'));
    create();
    await waitFor(() => expect(onCreated).toHaveBeenCalled());
    unmount();

    wrap(<ProjectShareFailed projectId={PROJECT} />);
    expect(screen.getByRole('alert')).toHaveTextContent('com_ui_project_share_failed');
    fireEvent.click(screen.getByRole('button', { name: 'com_ui_retry' }));
    const [sent] = mockShare.mock.calls[1];
    expect(sent.data.updated).toEqual([expect.objectContaining({ id: 'u2' })]);
  });
});

const question = () =>
  wrap(
    <ProjectFirstQuestion
      project={{ _id: PROJECT }}
      onAside={jest.fn()}
      onInstructions={jest.fn()}
    />,
  );
const composer = () => screen.getByRole('textbox', { name: 'com_ui_project_first_title' });

describe('the first question', () => {
  it('arms with the words, then sends them to a chat of the project', async () => {
    question();
    fireEvent.change(composer(), { target: { value: ' A dinner in March ' } });
    fireEvent.click(screen.getByRole('button', { name: 'com_nav_send_message' }));
    await waitFor(() => expect(mockAsk).toHaveBeenCalledWith(PROJECT, 'A dinner in March'));
    expect(mockArm).toHaveBeenCalledWith('A dinner in March');
    expect(mockArm.mock.invocationCallOrder[0]).toBeLessThan(mockAsk.mock.invocationCallOrder[0]);
    expect(readFirstBrief(PROJECT)?.text).toBe('A dinner in March');
  });

  it('sends nothing when the person left before it was armed', async () => {
    let armed: (answer: object) => void = () => undefined;
    mockArm.mockReturnValue(new Promise((done) => (armed = done)));
    const { unmount } = question();
    fireEvent.change(composer(), { target: { value: 'A dinner' } });
    fireEvent.click(screen.getByRole('button', { name: 'com_nav_send_message' }));
    unmount();
    await act(async () => armed({}));
    expect(mockAsk).not.toHaveBeenCalled();
    expect(readFirstBrief(PROJECT)).toBeNull();
  });

  it('says the brief is being written while the turn runs', () => {
    sendFirstBrief(PROJECT, 'A dinner', false);
    takeFirstBrief(PROJECT, 'chat-1', 'A dinner');
    mockJobs = { activeJobIds: ['chat-1'] };
    question();
    expect(screen.getByRole('status')).toHaveTextContent('com_ui_project_first_writing');
    expect(screen.queryByRole('textbox')).toBeNull();
  });

  it('comes back with the words when the turn wrote nothing', async () => {
    sendFirstBrief(PROJECT, 'A dinner', false);
    takeFirstBrief(PROJECT, 'chat-1', 'A dinner');
    question();
    await waitFor(() => expect(composer()).toHaveValue('A dinner'));
    expect(screen.getByRole('alert')).toHaveTextContent('com_ui_project_first_failed');
  });
});

describe('what the project page remembers', () => {
  it('drops a failed sharing once the project was shared from its panel', () => {
    keepShareFailed(PROJECT, [{ type: 'user', id: 'u2' } as never]);
    mockPrincipals = [{ id: 'u3' }];
    wrap(<ProjectShareFailed projectId={PROJECT} />);
    expect(screen.queryByRole('alert')).toBeNull();
    expect(readShareFailed(PROJECT)).toBeNull();
  });

  it('takes only the chat that opens with the words, and not after two minutes', () => {
    sendFirstBrief(PROJECT, 'A dinner', false);
    expect(takeFirstBrief(PROJECT, 'other', 'Something else')).toBeNull();
    expect(takeFirstBrief(PROJECT, 'chat-1', 'A dinner')?.conversationId).toBe('chat-1');
    sendFirstBrief(PROJECT, 'A dinner', false);
    const later = jest.spyOn(Date, 'now').mockReturnValue(Date.now() + 121_000);
    expect(takeFirstBrief(PROJECT, 'chat-2', 'A dinner')).toBeNull();
    later.mockRestore();
  });

  it('asks only the owner, while offered, until something else is written or sent words wait', () => {
    const untouched = [{ op: 'frame' }];
    const written = [{ op: 'frame' }, { op: 'write' }];
    const base = { shared: false, offered: true, pending: false, pages: untouched };
    expect(asksFirstQuestion(base)).toBe(true);
    expect(asksFirstQuestion({ ...base, shared: true })).toBe(false);
    expect(asksFirstQuestion({ ...base, offered: false, pending: true })).toBe(false);
    expect(asksFirstQuestion({ ...base, pages: written })).toBe(false);
    expect(asksFirstQuestion({ ...base, pages: written, pending: true })).toBe(true);
  });
});

describe('a new project given to a team', () => {
  it('offers the person’s teams and gives the project to the one chosen', async () => {
    mockTeams = {
      teams: [{ id: 'rebase', name: 'Rebase', kind: 'made', can: ['content.add'], people: 3 }],
    };
    wrap(<ProjectCreateDialog open onOpenChange={jest.fn()} />);
    fireEvent.change(screen.getByPlaceholderText('com_ui_project_name_placeholder'), {
      target: { value: 'March event' },
    });
    fireEvent.click(screen.getByLabelText('com_ui_project_some_people_teams'));
    fireEvent.click(screen.getByTestId('project-create-team-level-rebase'));
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'com_ui_create_project' }));
    });

    expect(mockShare).toHaveBeenCalledWith(
      expect.objectContaining({
        data: {
          updated: [{ type: 'team', id: 'rebase', name: 'Rebase', accessRoleId: 'project_editor' }],
          removed: [],
        },
      }),
    );
  });
});
