import React from 'react';
import { RecoilRoot } from 'recoil';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import '@testing-library/jest-dom';
import { AccessRoleIds, PrincipalType, ResourceType, request } from 'librechat-data-provider';
import type { TPrincipal } from 'librechat-data-provider';
import { chatShareOpenState } from '../chatShareState';
import ChatShare from '../ChatShare';

type Share = {
  success: boolean;
  shareId: string | null;
  _id?: string;
  snapshotFiles?: boolean;
  expiredAt?: string;
};

let mockShare: Share | undefined;
let mockPrincipals: TPrincipal[];
let mockPublic = false;
const mockExpiry = jest.fn();
const mockExpiryAsync = jest.fn();
const mockRefetchLink = jest.fn();
const mockRefetchPermissions = jest.fn();
let mockFetching = false;
let mockPermissionsError: Error | null = null;
/** The grants were never read, as opposed to not read again. */
let mockUnread = false;
const mockPermissionOptions = jest.fn();
let mockPermissionsData: { principals: TPrincipal[]; public: boolean } | undefined;
let mockMessages: unknown[];
let mockStartup: Record<string, unknown>;
const mockCreate = jest.fn();
const mockUpdate = jest.fn();
const mockDelete = jest.fn();
const mockPermissions = jest.fn();
const mockToast = jest.fn();

jest.mock('~/data-provider/Teams', () => ({
  useTeams: () => undefined,
  useTeamPeople: () => new Map(),
  useTakeableTeams: () => [],
}));
/** A team's level as the DOM has a select, so that it is chosen as a person chooses it. */
jest.mock('../AudiencePeople', () => ({
  ...jest.requireActual('../AudiencePeople'),
  LevelSelect: ({ testId, onRemove }: { testId: string; onRemove: () => void }) => (
    <button type="button" data-testid={testId} onClick={onRemove} />
  ),
}));
jest.mock('librechat-data-provider/react-query', () => ({
  useGetSharedLinkQuery: (_id: string, options: Record<string, unknown>) => {
    mockPermissionOptions('link', options);
    return {
      data: mockShare,
      isLoading: false,
      isError: false,
      isFetching: mockFetching,
      refetch: mockRefetchLink,
    };
  },
}));

jest.mock('~/data-provider', () => ({
  useGetStartupConfig: () => ({ data: mockStartup }),
  fetchConversationMessages: () => Promise.resolve(mockMessages),
  useCreateSharedLinkMutation: () => ({ mutateAsync: mockCreate }),
  useUpdateSharedLinkMutation: () => ({ mutateAsync: mockUpdate }),
  useDeleteSharedLinkMutation: () => ({ mutateAsync: mockDelete }),
  useSharedLinkExpiryMutation: () => ({
    mutate: mockExpiry,
    mutateAsync: mockExpiryAsync,
    isLoading: false,
  }),
}));

jest.mock('~/hooks/Messages/useLatestMessage', () => ({
  useLatestMessageId: () => 'message-2',
  useGetLatestMessage: () => () => ({ messageId: 'message-2' }),
}));

jest.mock('~/hooks', () => ({
  useLocalize: () => (key: string, options?: Record<string, unknown>) =>
    options == null ? key : `${key} ${JSON.stringify(options)}`,
  useAuthContext: () => ({ user: { id: 'owner-id' } }),
  useResourcePermissionState: (_type: string, _id: string, options: Record<string, unknown>) => {
    mockPermissionOptions('permissions', options);
    /* The same object until what the server holds changes, as the query keeps it. */
    if (
      mockPermissionsData?.principals !== mockPrincipals ||
      mockPermissionsData?.public !== mockPublic
    ) {
      mockPermissionsData = { principals: mockPrincipals, public: mockPublic };
    }
    return {
      permissionsData: mockUnread ? undefined : mockPermissionsData,
      updatePermissionsMutation: { mutateAsync: mockPermissions },
      isLoadingPermissions: false,
      isFetchingPermissions: mockFetching,
      permissionsError: mockPermissionsError,
      refetchPermissions: mockRefetchPermissions,
    };
  },
}));

jest.mock('~/components/Conversations/ConvoOptions/SharedLinkButton', () => ({
  getSharePublicationErrorCode: () => undefined,
  publishWithTailRetry: (_resolve: unknown, publish: (target?: string) => Promise<unknown>) =>
    publish('message-2'),
}));

jest.mock('@librechat/client', () => ({
  ...jest.requireActual('@librechat/client'),
  useToastContext: () => ({ showToast: mockToast }),
}));

const mockBob: TPrincipal = {
  type: PrincipalType.USER,
  id: 'bob-id',
  idOnTheSource: 'bob-id',
  name: 'Bob',
  email: 'bob@example.com',
};
const mockSupport: TPrincipal = {
  type: PrincipalType.ROLE,
  id: 'support',
  idOnTheSource: 'support',
  name: 'support',
};
const OWNER: TPrincipal = {
  type: PrincipalType.USER,
  id: 'owner-id',
  name: 'Owner',
  accessRoleId: AccessRoleIds.SHARED_LINK_OWNER,
};

jest.mock('../PeoplePicker', () => ({
  UnifiedPeopleSearch: ({ onAddPeople }: { onAddPeople: (picked: TPrincipal[]) => void }) => (
    <div>
      <button type="button" aria-label="pick-bob" onClick={() => onAddPeople([mockBob])} />
      <button type="button" aria-label="pick-support" onClick={() => onAddPeople([mockSupport])} />
    </div>
  ),
}));

const renderDialog = (open = true) => {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const tree = () => (
    <QueryClientProvider client={client}>
      <RecoilRoot initializeState={({ set }) => set(chatShareOpenState, open ? 'convo-1' : null)}>
        <ChatShare conversationId="convo-1" title="Q3 plan" />
      </RecoilRoot>
    </QueryClientProvider>
  );
  const view = render(tree());
  /** The link and its grants were read again: the same panel, drawn over the new answer. */
  return () => view.rerender(tree());
};

/** The header's button, which the open panel hides from the accessibility tree. */
const button = () => screen.getByTestId('audience-button');
const shareWithBob = () => {
  mockShare = { success: true, shareId: 'share-1', _id: 'link-1', snapshotFiles: false };
  mockPrincipals = [OWNER, { ...mockBob, accessRoleId: AccessRoleIds.SHARED_LINK_VIEWER }];
};

const MESSAGES = [
  { messageId: 'm1', isCreatedByUser: true, text: 'What changed in Q3?', files: [{}] },
  {
    messageId: 'm2',
    isCreatedByUser: false,
    text: 'Revenue grew.',
    content: [
      { type: 'text', text: 'Revenue grew.' },
      { type: 'tool_call', tool_call: { name: 'read_sheet', output: 'rows' } },
    ],
  },
];

beforeEach(() => {
  jest.clearAllMocks();
  /* The read of the grants after a save. */
  jest.spyOn(request, 'get').mockResolvedValue({});
  mockFetching = false;
  mockPermissionsError = null;
  mockUnread = false;
  mockExpiryAsync.mockResolvedValue({});
  mockShare = { success: false, shareId: null };
  mockPrincipals = [];
  mockPublic = false;
  mockMessages = MESSAGES;
  mockStartup = { sharedLinksSnapshotFilesEnabled: true, sharedLinksExpiryDays: 30 };
  mockCreate.mockResolvedValue({ _id: 'link-1', shareId: 'share-1' });
  mockUpdate.mockResolvedValue({ _id: 'link-1', shareId: 'share-1' });
  mockDelete.mockResolvedValue({});
  mockPermissions.mockResolvedValue({});
});

describe('ChatShare', () => {
  it('offers no public link where the installation or the role does not allow one', () => {
    renderDialog();
    expect(screen.queryByRole('radiogroup')).toBeNull();
  });

  it('opens a link to anyone with nobody picked, and says when outsiders cannot reach the address', async () => {
    mockStartup = { ...mockStartup, sharedLinksPublic: true, sharedLinksInternalAddress: true };
    renderDialog();
    expect(screen.queryByTestId('chat-share-internal')).toBeNull();
    fireEvent.click(screen.getByLabelText('com_chat_share_access_public'));
    expect(screen.getByTestId('chat-share-internal')).toBeInTheDocument();
    fireEvent.click(screen.getByTestId('chat-share-save'));
    await waitFor(() => expect(mockPermissions).toHaveBeenCalled());
    expect(mockPermissions.mock.calls[0][0].data).toEqual({
      updated: [],
      removed: [],
      public: true,
      publicAccessRoleId: AccessRoleIds.SHARED_LINK_VIEWER,
    });
  });

  it('makes the link and shares it read only with the person picked, files left out and nothing public', async () => {
    renderDialog();
    const share = screen.getByTestId('chat-share-save');
    expect(share).toBeDisabled();

    fireEvent.click(screen.getByLabelText('pick-bob'));
    expect(within(screen.getByTestId('chat-share-people')).getByText('Bob')).toBeInTheDocument();
    fireEvent.click(share);

    await waitFor(() => expect(mockPermissions).toHaveBeenCalledTimes(1));
    expect(mockCreate).toHaveBeenCalledWith({
      conversationId: 'convo-1',
      targetMessageId: 'message-2',
      snapshotFiles: false,
    });
    const [{ resourceType, resourceId, data }] = mockPermissions.mock.calls[0];
    expect([resourceType, resourceId]).toEqual([ResourceType.SHARED_LINK, 'link-1']);
    expect(data.public).toBe(false);
    expect(data.removed).toEqual([]);
    expect(data.updated).toEqual([
      expect.objectContaining({
        type: PrincipalType.USER,
        id: 'bob-id',
        accessRoleId: AccessRoleIds.SHARED_LINK_VIEWER,
      }),
    ]);
  });

  it('shares with a role the same way, and files travel only when ticked', async () => {
    renderDialog();
    fireEvent.click(screen.getByLabelText('pick-support'));
    fireEvent.click(screen.getByTestId('chat-share-files'));
    fireEvent.click(screen.getByTestId('chat-share-save'));

    await waitFor(() => expect(mockPermissions).toHaveBeenCalledTimes(1));
    expect(mockCreate.mock.calls[0][0].snapshotFiles).toBe(true);
    expect(mockPermissions.mock.calls[0][0].data.updated[0]).toEqual(
      expect.objectContaining({ type: PrincipalType.ROLE, id: 'support' }),
    );
  });

  it('shows who a chat is shared with, takes one back with one save, and stops sharing on request', async () => {
    mockShare = { success: true, shareId: 'share-1', _id: 'link-1', snapshotFiles: false };
    mockPrincipals = [
      { ...OWNER },
      { ...mockBob, accessRoleId: AccessRoleIds.SHARED_LINK_VIEWER },
      { ...mockSupport, accessRoleId: AccessRoleIds.SHARED_LINK_VIEWER },
    ];
    renderDialog();

    const people = screen.getByTestId('chat-share-people');
    expect(within(people).getByText('Bob')).toBeInTheDocument();
    expect(within(people).getByText('support')).toBeInTheDocument();
    expect(within(people).queryByText('Owner')).not.toBeInTheDocument();
    expect(screen.getByTestId('chat-share-save')).toBeDisabled();

    expect(screen.getByTestId('chat-share-sees')).toBeInTheDocument();
    fireEvent.click(screen.getByLabelText(/com_audience_remove .*Bob/));
    fireEvent.click(screen.getByTestId('chat-share-save'));
    await waitFor(() => expect(mockPermissions).toHaveBeenCalledTimes(1));
    expect(mockCreate).not.toHaveBeenCalled();
    expect(mockPermissions.mock.calls[0][0].data.removed).toEqual([
      expect.objectContaining({ id: 'bob-id' }),
    ]);
    expect(mockPermissions.mock.calls[0][0].data.updated).toEqual([]);

    await waitFor(() => expect(screen.getByTestId('chat-share-stop')).toBeEnabled());
    fireEvent.click(screen.getByTestId('chat-share-stop'));
    await waitFor(() => expect(mockDelete).toHaveBeenCalledWith({ shareId: 'share-1' }));
  });

  it('says nothing of what they will see while the last of them is being taken away', () => {
    mockShare = { success: true, shareId: 'share-1', _id: 'link-1', snapshotFiles: false };
    mockPrincipals = [{ ...OWNER }, { ...mockBob, accessRoleId: AccessRoleIds.SHARED_LINK_VIEWER }];
    renderDialog();
    expect(screen.getByTestId('chat-share-sees')).toBeInTheDocument();
    fireEvent.click(screen.getByLabelText(/com_audience_remove .*Bob/));
    expect(screen.queryByTestId('chat-share-sees')).toBeNull();
  });

  it('says what the people it is shared with will see, and that the files stay out unless ticked', async () => {
    renderDialog();
    /* Said before anybody is chosen: it is what the person decides on. */
    const sees = screen.getByTestId('chat-share-sees');

    await waitFor(() => expect(sees).toHaveTextContent('com_chat_share_preview_messages'));
    expect(sees).toHaveTextContent('com_chat_share_preview_messages {\\"count\\":2}');
    expect(sees).toHaveTextContent('read_sheet');
    expect(sees).toHaveTextContent('com_chat_share_preview_files_out');
    expect(screen.getByTestId('chat-share-preview-lines')).toHaveTextContent('What changed in Q3?');

    fireEvent.click(screen.getByTestId('chat-share-files'));
    expect(sees).toHaveTextContent('com_chat_share_preview_files_in');
  });

  it('drops the question about a team once who else sees the chat is edited under it', () => {
    mockStartup = { ...mockStartup, sharedLinksPublic: true };
    mockShare = { success: true, shareId: 'share-1', _id: 'link-1', snapshotFiles: false };
    mockPrincipals = [
      OWNER,
      {
        type: PrincipalType.TEAM,
        id: 'rebase',
        name: 'Rebase',
        accessRoleId: AccessRoleIds.SHARED_LINK_VIEWER,
      },
    ];
    renderDialog();
    fireEvent.click(screen.getByLabelText('com_chat_share_access_public'));
    fireEvent.click(screen.getByTestId('chat-share-team-level-rebase'));
    fireEvent.click(screen.getByTestId('chat-share-save'));
    expect(screen.getByTestId('chat-share-take')).toBeInTheDocument();

    fireEvent.click(screen.getByLabelText('com_chat_share_access_people'));
    expect(screen.queryByTestId('chat-share-take')).toBeNull();
    expect(mockPermissions).not.toHaveBeenCalled();
  });

  it('writes nothing before Share is pressed, and drops the choices when closed', () => {
    mockStartup = { ...mockStartup, sharedLinksPublic: true };
    renderDialog();
    fireEvent.click(screen.getByLabelText('pick-bob'));
    fireEvent.click(screen.getByTestId('chat-share-files'));
    fireEvent.click(screen.getByLabelText('com_chat_share_access_public'));
    for (const write of [mockCreate, mockUpdate, mockPermissions, mockExpiry, mockDelete]) {
      expect(write).not.toHaveBeenCalled();
    }

    fireEvent.click(screen.getByLabelText('com_ui_close'));
    fireEvent.click(button());
    expect(within(screen.getByTestId('chat-share-people')).queryByText('Bob')).toBeNull();
    expect(screen.getByLabelText('com_chat_share_access_public')).not.toBeChecked();
    expect(screen.getByTestId('chat-share-save')).toBeDisabled();
  });

  it('keeps the choices and says so when the save fails', async () => {
    jest.spyOn(console, 'error').mockImplementation(() => undefined);
    mockPermissions.mockRejectedValueOnce(new Error('nope'));
    renderDialog();
    fireEvent.click(screen.getByLabelText('pick-bob'));
    fireEvent.click(screen.getByTestId('chat-share-save'));

    expect(await screen.findByTestId('chat-share-error')).toHaveTextContent('com_chat_share_error');
    expect(within(screen.getByTestId('chat-share-people')).getByText('Bob')).toBeInTheDocument();
    expect(screen.getByTestId('chat-share-save')).toBeEnabled();
  });

  it('closes a public link before it puts the files into the copy', async () => {
    shareWithBob();
    mockPublic = true;
    mockStartup = { ...mockStartup, sharedLinksPublic: true };
    renderDialog();
    fireEvent.click(screen.getByLabelText('com_chat_share_access_people'));
    fireEvent.click(screen.getByTestId('chat-share-files'));
    fireEvent.click(screen.getByTestId('chat-share-save'));

    await waitFor(() => expect(mockUpdate).toHaveBeenCalled());
    expect(mockPermissions).toHaveBeenCalledTimes(1);
    expect(mockPermissions.mock.calls[0][0].data.public).toBe(false);
    expect(mockPermissions.mock.invocationCallOrder[0]).toBeLessThan(
      mockUpdate.mock.invocationCallOrder[0],
    );
  });

  it('leaves the files out of the copy when the link could not be closed first', async () => {
    jest.spyOn(console, 'error').mockImplementation(() => undefined);
    shareWithBob();
    mockPublic = true;
    mockStartup = { ...mockStartup, sharedLinksPublic: true };
    mockPermissions.mockRejectedValueOnce(new Error('nope'));
    renderDialog();
    fireEvent.click(screen.getByLabelText('com_chat_share_access_people'));
    fireEvent.click(screen.getByTestId('chat-share-files'));
    fireEvent.click(screen.getByTestId('chat-share-save'));

    await screen.findByTestId('chat-share-error');
    expect(mockUpdate).not.toHaveBeenCalled();
  });

  it('takes the last person off a private link as a change to save, keeping the link', async () => {
    shareWithBob();
    renderDialog();
    fireEvent.click(screen.getByLabelText(/com_audience_remove .*Bob/));
    expect(screen.getByTestId('chat-share-save')).toBeEnabled();
    fireEvent.click(screen.getByTestId('chat-share-save'));

    await waitFor(() => expect(mockPermissions).toHaveBeenCalledTimes(1));
    expect(mockPermissions.mock.calls[0][0].data).toEqual({
      updated: [],
      removed: [expect.objectContaining({ id: 'bob-id' })],
    });
    expect(mockDelete).not.toHaveBeenCalled();
  });

  it('keeps an edit over grants read again, and neither gives back nor takes away what changed elsewhere', async () => {
    const viewer = (id: string, name: string): TPrincipal => ({
      type: PrincipalType.USER,
      id,
      idOnTheSource: id,
      name,
      accessRoleId: AccessRoleIds.SHARED_LINK_VIEWER,
    });
    shareWithBob();
    mockPrincipals = [...mockPrincipals, viewer('zed-id', 'Zed')];
    const readAgain = renderDialog();
    fireEvent.click(screen.getByLabelText('pick-support'));

    mockPrincipals = [...mockPrincipals.slice(0, 2), viewer('dan-id', 'Dan')];
    readAgain();
    const people = screen.getByTestId('chat-share-people');
    expect(people).toHaveTextContent('support');
    expect(people).toHaveTextContent('Dan');
    expect(people).not.toHaveTextContent('Zed');

    fireEvent.click(screen.getByTestId('chat-share-save'));
    await waitFor(() => expect(mockPermissions).toHaveBeenCalledTimes(1));
    expect(mockPermissions.mock.calls[0][0].data).toEqual({
      updated: [expect.objectContaining({ id: 'support' })],
      removed: [],
    });
  });

  it('keeps the panel and the choices when the grants cannot be read again, and waits to save', () => {
    shareWithBob();
    const readAgain = renderDialog();
    fireEvent.click(screen.getByLabelText('pick-support'));

    mockPermissionsError = new Error('down');
    readAgain();
    expect(screen.getByTestId('chat-share-load-error')).toBeInTheDocument();
    expect(screen.getByTestId('chat-share-people')).toHaveTextContent('support');
    expect(screen.getByTestId('chat-share-save')).toBeDisabled();
  });

  it('reads the link and who has it again when opened, and saves nothing until they answer', () => {
    shareWithBob();
    mockFetching = true;
    renderDialog();
    expect(mockRefetchLink).toHaveBeenCalled();
    expect(mockRefetchPermissions).toHaveBeenCalled();
    fireEvent.click(screen.getByLabelText('pick-support'));
    expect(screen.getByTestId('chat-share-save')).toBeDisabled();
    for (const query of ['link', 'permissions']) {
      expect(mockPermissionOptions).toHaveBeenCalledWith(
        query,
        expect.objectContaining({ refetchOnWindowFocus: 'always' }),
      );
    }
  });

  it('keeps the choices of a save that fails after one that wrote no grant', async () => {
    jest.spyOn(console, 'error').mockImplementation(() => undefined);
    shareWithBob();
    renderDialog();
    fireEvent.click(screen.getByTestId('chat-share-files'));
    fireEvent.click(screen.getByTestId('chat-share-save'));
    await waitFor(() => expect(mockUpdate).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(screen.getByTestId('chat-share-files')).not.toBeChecked());

    mockPermissions.mockRejectedValueOnce(new Error('nope'));
    fireEvent.click(screen.getByLabelText('pick-support'));
    fireEvent.click(screen.getByTestId('chat-share-save'));
    await screen.findByTestId('chat-share-error');
    expect(
      within(screen.getByTestId('chat-share-people')).getByText('support'),
    ).toBeInTheDocument();
    expect(mockToast).toHaveBeenCalledWith(
      expect.objectContaining({ message: 'com_chat_share_error' }),
    );
  });

  it('opens to somebody new only after the files are out of the copy', async () => {
    shareWithBob();
    mockShare = { ...mockShare!, snapshotFiles: true };
    renderDialog();
    fireEvent.click(screen.getByTestId('chat-share-files'));
    fireEvent.click(screen.getByLabelText('pick-support'));
    fireEvent.click(screen.getByTestId('chat-share-save'));

    await waitFor(() => expect(mockPermissions).toHaveBeenCalledTimes(1));
    expect(mockUpdate.mock.invocationCallOrder[0]).toBeLessThan(
      mockPermissions.mock.invocationCallOrder[0],
    );
  });

  it('gives a link with no end one before it opens it to anyone', async () => {
    shareWithBob();
    mockStartup = { ...mockStartup, sharedLinksPublic: true };
    renderDialog();
    fireEvent.click(screen.getByLabelText('com_chat_share_access_public'));
    fireEvent.click(screen.getByTestId('chat-share-save'));

    await waitFor(() => expect(mockPermissions).toHaveBeenCalledTimes(1));
    expect(mockExpiryAsync).toHaveBeenCalledWith({ shareId: 'share-1', expires: true });
    expect(mockExpiryAsync.mock.invocationCallOrder[0]).toBeLessThan(
      mockPermissions.mock.invocationCallOrder[0],
    );
  });

  it('updates the copy with the files choice the server holds, not the one not saved yet', async () => {
    shareWithBob();
    renderDialog();
    fireEvent.click(screen.getByTestId('chat-share-files'));
    fireEvent.click(screen.getByTestId('chat-share-refresh'));
    await waitFor(() => expect(mockUpdate).toHaveBeenCalled());
    expect(mockUpdate.mock.calls[0][0].snapshotFiles).toBe(false);
  });

  it('keeps copying and stopping within reach when who has the link cannot be read', async () => {
    shareWithBob();
    mockPermissionsError = new Error('down');
    mockUnread = true;
    renderDialog();
    expect(screen.getByTestId('chat-share-load-error')).toHaveTextContent('Q3 plan');
    expect(screen.getByTestId('chat-share-copy')).toBeEnabled();
    expect(screen.getByTestId('chat-share-save')).toBeDisabled();
    fireEvent.click(screen.getByTestId('chat-share-stop'));
    await waitFor(() => expect(mockDelete).toHaveBeenCalledWith({ shareId: 'share-1' }));
  });

  it.each([
    ['private, with no link', () => undefined, 'com_audience_private'],
    ['one person', shareWithBob, 'Bob'],
    [
      'an expired link, which opens for nobody',
      () => {
        shareWithBob();
        mockShare = { ...mockShare!, expiredAt: '2020-01-15T12:00:00.000Z' };
      },
      'com_audience_private',
    ],
    [
      'anyone with the link',
      () => {
        shareWithBob();
        mockPublic = true;
      },
      'com_audience_link',
    ],
  ])('reads %s on the button', (_case, arrange, state) => {
    arrange();
    renderDialog(false);
    expect(button()).toHaveTextContent(state);
  });

  it('keeps its place without saying a state while the link is not read yet', () => {
    mockShare = undefined;
    renderDialog(false);
    expect(button()).toHaveAttribute('aria-busy', 'true');
    expect(button()).toHaveTextContent('');
  });

  describe('guests from outside', () => {
    const LIMITS = { days: 30, maxDays: 90, perPerson: 10 };
    const GUEST = {
      id: 'guest-id',
      email: 'gwen@outside.test',
      name: 'gwen',
      scope: ['chats'],
      expiresAt: '2027-01-15T00:00:00.000Z',
    };

    afterEach(() => jest.restoreAllMocks());

    it('offers the invitation only where the head says the person may invite', () => {
      renderDialog();
      expect(screen.queryByTestId('guest-invite')).toBeNull();
    });

    it('names a guest invited from the dialog and shares with it like anyone else, read only, when Share is pressed', async () => {
      mockStartup = { ...mockStartup, guestInvites: LIMITS };
      jest.spyOn(request, 'get').mockResolvedValue({ guests: [], limits: LIMITS });
      const post = jest.spyOn(request, 'post').mockResolvedValue({
        guest: GUEST,
        link: 'https://vera.example.test/invite#t',
        existing: false,
      });
      renderDialog();

      fireEvent.change(screen.getByTestId('guest-invite-email'), {
        target: { value: 'gwen@outside.test' },
      });
      fireEvent.change(screen.getByTestId('guest-invite-days'), { target: { value: '1' } });
      fireEvent.click(screen.getByTestId('guest-invite-submit'));

      const people = screen.getByTestId('chat-share-people');
      await waitFor(() => expect(within(people).getByText('gwen')).toBeInTheDocument());
      expect(post).toHaveBeenCalledWith(expect.stringContaining('/api/tenant/guests'), {
        email: 'gwen@outside.test',
        days: 1,
        scope: ['chats'],
      });
      // nothing is granted by inviting: the grant is the dialog's Share
      expect(mockPermissions).not.toHaveBeenCalled();

      fireEvent.click(screen.getByTestId('chat-share-save'));
      await waitFor(() => expect(mockPermissions).toHaveBeenCalledTimes(1));
      expect(mockPermissions.mock.calls[0][0].data.public).toBe(false);
      expect(mockPermissions.mock.calls[0][0].data.updated).toEqual([
        expect.objectContaining({
          type: PrincipalType.USER,
          id: 'guest-id',
          accessRoleId: AccessRoleIds.SHARED_LINK_VIEWER,
        }),
      ]);
    });

    it('marks a guest in the list with the day it ends', async () => {
      mockStartup = { ...mockStartup, guestInvites: LIMITS };
      jest.spyOn(request, 'get').mockResolvedValue({ guests: [GUEST], limits: LIMITS });
      mockShare = { success: true, shareId: 'share-1', _id: 'link-1', snapshotFiles: false };
      mockPrincipals = [
        { ...OWNER },
        {
          type: PrincipalType.USER,
          id: 'guest-id',
          idOnTheSource: 'guest-id',
          name: 'gwen',
          email: 'gwen@outside.test',
          accessRoleId: AccessRoleIds.SHARED_LINK_VIEWER,
        },
      ];
      renderDialog();
      const row = screen.getByTestId('chat-share-person-user-guest-id');
      await waitFor(() => expect(row).toHaveTextContent('com_guest_invite_badge'));
      expect(row).toHaveTextContent('gwen@outside.test');
    });
  });

  it('says the installation’s days for the copy before there is a link', () => {
    renderDialog();
    expect(screen.getByTestId('chat-share-expiry')).toHaveTextContent(
      'com_chat_share_expires_in {"days":30}',
    );
  });

  it('shows the date the copy works until once the link exists', () => {
    mockShare = {
      success: true,
      shareId: 'share-1',
      _id: 'link-1',
      expiredAt: '2031-01-15T12:00:00.000Z',
    };
    mockPrincipals = [OWNER, { ...mockBob, accessRoleId: AccessRoleIds.SHARED_LINK_VIEWER }];
    renderDialog();
    expect(screen.getByTestId('chat-share-expiry')).toHaveTextContent('com_link_expiry_on');
  });

  it('says an expired link is one, and renews it or removes its end', () => {
    mockShare = {
      success: true,
      shareId: 'share-1',
      _id: 'link-1',
      expiredAt: '2020-01-15T12:00:00.000Z',
    };
    renderDialog();
    expect(screen.getByTestId('chat-share-expiry')).toHaveTextContent('com_link_expiry_past');

    fireEvent.click(screen.getByRole('button', { name: 'com_link_expiry_renew {"days":30}' }));
    fireEvent.click(screen.getByRole('button', { name: 'com_link_expiry_remove' }));

    expect(mockExpiry.mock.calls.map(([body]) => body)).toEqual([
      { shareId: 'share-1', expires: true },
      { shareId: 'share-1', expires: false },
    ]);
  });

  it('offers no removing of the end of a link anyone can open', () => {
    mockShare = {
      success: true,
      shareId: 'share-1',
      _id: 'link-1',
      expiredAt: '2031-01-15T12:00:00.000Z',
    };
    mockPublic = true;
    mockStartup = { ...mockStartup, sharedLinksPublic: true };
    renderDialog();
    expect(
      screen.queryByRole('button', { name: 'com_link_expiry_remove' }),
    ).not.toBeInTheDocument();
    expect(
      screen.getByRole('button', { name: 'com_link_expiry_renew {"days":30}' }),
    ).toBeInTheDocument();
  });

  it('says a link with no end has none, and offers to give it one', () => {
    mockShare = { success: true, shareId: 'share-1', _id: 'link-1' };
    renderDialog();
    expect(screen.getByTestId('chat-share-expiry')).toHaveTextContent('com_link_expiry_none');
    expect(
      screen.queryByRole('button', { name: 'com_link_expiry_remove' }),
    ).not.toBeInTheDocument();
    expect(
      screen.getByRole('button', { name: 'com_link_expiry_set {"days":30}' }),
    ).toBeInTheDocument();
  });

  it('has no public choice: general access is people and roles added only', () => {
    renderDialog();
    expect(screen.queryByRole('radiogroup')).toBeNull();
    expect(screen.queryByTestId('chat-share-access-help')).toBeNull();
  });
});
