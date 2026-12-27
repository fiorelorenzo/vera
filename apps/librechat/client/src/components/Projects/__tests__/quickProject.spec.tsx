import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { ReactNode } from 'react';
import ProjectCreateDialog from '../ProjectCreateDialog';
import ProjectFirstQuestion from '../ProjectFirstQuestion';
import ProjectShareFailed from '../ProjectShareFailed';
import { readFirstBrief, sendFirstBrief, takeFirstBrief } from '../firstSteps';

const PROJECT = 'a'.repeat(24);
const mockCreate = jest.fn(async () => ({ _id: PROJECT, name: 'March event' }));
const mockShare = jest.fn();
const mockAsk = jest.fn();
let mockMayShare = true;
let mockJobs: { activeJobIds: string[]; waitingJobIds?: string[] } = { activeJobIds: [] };

jest.mock('~/hooks', () => ({
  useLocalize: () => (key: string) => key,
  useHasAccess: () => mockMayShare,
  usePeoplePickerPermissions: () => ({ hasPeoplePickerAccess: true, peoplePickerTypeFilter: null }),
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
  LevelSelect: () => null,
  levelsOf: () => [],
}));
jest.mock('librechat-data-provider/react-query', () => ({
  useUpdateResourcePermissionsMutation: () => ({
    mutateAsync: mockShare,
    mutate: mockShare,
    isLoading: false,
  }),
  useGetResourcePermissionsQuery: () => ({ data: { principals: [] } }),
}));
jest.mock('~/data-provider', () => ({
  useCreateProjectMutation: () => ({ mutateAsync: mockCreate }),
  useGetStartupConfig: () => ({ data: { projectPagesEnabled: true } }),
  useVeraQuery: () => ({ data: undefined }),
  useProjectWorkQuery: () => ({ data: { links: [], connectors: [] } }),
  useProjectPagesQuery: () => ({ refetch: () => Promise.resolve() }),
  useActiveJobs: () => ({ data: mockJobs }),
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
  sessionStorage.clear();
  mockCreate.mockClear();
  mockShare.mockReset();
  mockAsk.mockClear();
  mockMayShare = true;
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
  wrap(<ProjectFirstQuestion project={{ _id: PROJECT }} onAside={jest.fn()} />);
const composer = () => screen.getByRole('textbox', { name: 'com_ui_project_first_title' });

describe('the first question', () => {
  it('sends the words to a chat of the project', () => {
    question();
    fireEvent.change(composer(), { target: { value: ' A dinner in March ' } });
    fireEvent.click(screen.getByRole('button', { name: 'com_nav_send_message' }));
    expect(mockAsk).toHaveBeenCalledWith(PROJECT, 'A dinner in March');
    expect(readFirstBrief(PROJECT)?.text).toBe('A dinner in March');
  });

  it('says the brief is being written while the turn runs', () => {
    sendFirstBrief(PROJECT, 'A dinner', false);
    takeFirstBrief(PROJECT, 'chat-1');
    mockJobs = { activeJobIds: ['chat-1'] };
    question();
    expect(screen.getByRole('status')).toHaveTextContent('com_ui_project_first_writing');
    expect(screen.queryByRole('textbox')).toBeNull();
  });

  it('comes back with the words when the turn wrote nothing', async () => {
    sendFirstBrief(PROJECT, 'A dinner', false);
    takeFirstBrief(PROJECT, 'chat-1');
    question();
    await waitFor(() => expect(composer()).toHaveValue('A dinner'));
    expect(screen.getByRole('alert')).toHaveTextContent('com_ui_project_first_failed');
  });
});
