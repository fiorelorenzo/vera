/** TENANT-ONLY: the teams of an artifact as rows of the panel that says who sees it: listed, and taken away. */
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { AccessRoleIds } from 'librechat-data-provider';
import type { PublishedArtifactTicket } from '../types';
import ArtifactShare from '../ArtifactShare';
import '@testing-library/jest-dom';

const mockShare = jest.fn();
const mockPublish = jest.fn();
let mockState: Record<string, unknown>;
let mockTeams: { teams: object[] } | undefined;

jest.mock('~/hooks', () => ({
  useLocalize: () => (key: string) => key,
  useAuthContext: () => ({ user: { id: 'me' } }),
}));
jest.mock('~/data-provider/Teams', () => ({
  useTeams: () => mockTeams,
  useTeamPeople: () => new Map(),
}));
jest.mock('../usePublishedArtifacts', () => ({
  useArtifactShare: () => ({
    data: mockState,
    isError: false,
    isFetching: false,
    refetch: async () => ({ data: mockState }),
  }),
  useShareArtifact: () => ({ mutateAsync: mockShare }),
  usePublicLink: () => ({ mutateAsync: mockPublish }),
  useArtifactPeople: () => ({ data: [], isLoading: false }),
}));
jest.mock('~/components/Sharing/AudiencePeople', () => ({
  OwnerRow: () => null,
  PersonRow: () => null,
  RemoveButton: () => null,
  /* A team's row alone: one press takes the page from it, or gives it back. */
  LevelSelect: ({
    value,
    onChange,
    onRemove,
    testId,
  }: {
    value?: string;
    onChange: (role: string) => void;
    onRemove: () => void;
    testId: string;
  }) => (
    <button
      type="button"
      data-testid={testId}
      data-value={value ?? 'none'}
      onClick={() => (value == null ? onChange('viewer') : onRemove())}
    />
  ),
}));
jest.mock('~/components/Sharing/usePrincipalName', () => ({
  __esModule: true,
  default: () => (principal: { name: string }) => principal.name,
}));
jest.mock('~/components/Sharing/PeoplePicker/SearchPicker', () => ({ SearchPicker: () => null }));
jest.mock('~/components/Sharing/GuestInvite', () => ({ __esModule: true, default: () => null }));
jest.mock('@librechat/client', () => ({
  ...jest.requireActual('@librechat/client'),
  useToastContext: () => ({ showToast: jest.fn() }),
}));

const artifact = { slug: 'sketch', title: 'Sketch' } as PublishedArtifactTicket;
const open = () => {
  render(<ArtifactShare artifact={artifact} />);
  fireEvent.click(screen.getByTestId('audience-button'));
};
const row = (id: string) => screen.queryByTestId(`artifact-share-team-level-${id}`);
const save = () => fireEvent.click(screen.getByTestId('artifact-share-save'));

beforeEach(() => {
  mockShare.mockReset().mockResolvedValue({});
  mockPublish.mockReset().mockResolvedValue({});
  mockState = {
    everyone: false,
    people: [],
    teams: [{ id: 'rebase', name: 'Rebase' }],
    publicPath: null,
  };
  mockTeams = {
    teams: [
      { id: 'home', name: 'Acme', kind: 'home', can: [], people: 3 },
      { id: 'other', name: 'Other', kind: 'made', can: ['content.add'], people: 2 },
    ],
  };
});

describe('the teams of an artifact', () => {
  it('lists the teams it has and the installation’s own, and offers no other made team', () => {
    open();
    expect(row('rebase')).toHaveAttribute('data-value', AccessRoleIds.SHARED_LINK_VIEWER);
    expect(row('home')).toHaveAttribute('data-value', 'none');
    expect(row('other')).toBeNull();
    /* "Everyone" is the installation's row, not a choice beside it. */
    expect(screen.queryByText('com_artifacts_share_access_everyone')).toBeNull();
  });

  it('takes a team away after a yes, sending the teams that keep it', async () => {
    open();
    fireEvent.click(row('rebase')!);
    save();
    expect(mockShare).not.toHaveBeenCalled();
    fireEvent.click(screen.getByTestId('artifact-share-take-confirm'));
    await waitFor(() =>
      expect(mockShare).toHaveBeenCalledWith({ everyone: false, users: [], teams: [] }),
    );
  });

  it('gives it to everyone by the installation’s row, leaving the teams unsaid', async () => {
    open();
    fireEvent.click(row('home')!);
    save();
    await waitFor(() => expect(mockShare).toHaveBeenCalledWith({ everyone: true, users: [] }));
  });

  it('keeps “everyone” as a choice, and a team left from before removable, without teams', () => {
    mockTeams = undefined;
    open();
    expect(screen.getByText('com_artifacts_share_access_everyone')).toBeInTheDocument();
    expect(row('rebase')).not.toBeNull();
  });

  it('choosing the link says nothing about everyone inside, whoever changed it meanwhile', async () => {
    open();
    fireEvent.click(screen.getByText('com_artifacts_share_access_link'));
    /* Given to everyone from another tab after this panel was opened. */
    mockState = { ...mockState, everyone: true };
    expect(screen.getByText('com_artifacts_share_access_no_link')).toBeInTheDocument();
    save();
    await waitFor(() => expect(mockPublish).toHaveBeenCalledWith({ enabled: true }));
    expect(mockShare).not.toHaveBeenCalled();
  });
});
