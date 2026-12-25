import React from 'react';
import { RecoilRoot } from 'recoil';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import '@testing-library/jest-dom';
import { AccessRoleIds, PrincipalType, ResourceType, request } from 'librechat-data-provider';
import type { TPrincipal } from 'librechat-data-provider';
import ChatShare from '../ChatShare';

type Share = {
  success: boolean;
  shareId: string | null;
  _id?: string;
  snapshotFiles?: boolean;
  expiredAt?: string;
};

let mockShare: Share;
let mockPrincipals: TPrincipal[];
let mockPublic = false;
const mockExpiry = jest.fn();
let mockMessages: unknown[];
let mockStartup: Record<string, unknown>;
const mockCreate = jest.fn();
const mockUpdate = jest.fn();
const mockDelete = jest.fn();
const mockPermissions = jest.fn();
const mockToast = jest.fn();

jest.mock('librechat-data-provider/react-query', () => ({
  useGetSharedLinkQuery: () => ({ data: mockShare, isLoading: false }),
}));

jest.mock('~/data-provider', () => ({
  useGetStartupConfig: () => ({ data: mockStartup }),
  fetchConversationMessages: () => Promise.resolve(mockMessages),
  useCreateSharedLinkMutation: () => ({ mutateAsync: mockCreate }),
  useUpdateSharedLinkMutation: () => ({ mutateAsync: mockUpdate }),
  useDeleteSharedLinkMutation: () => ({ mutateAsync: mockDelete }),
  useSharedLinkExpiryMutation: () => ({ mutate: mockExpiry, isLoading: false }),
}));

jest.mock('~/hooks/Messages/useLatestMessage', () => ({
  useLatestMessageId: () => 'message-2',
  useGetLatestMessage: () => () => ({ messageId: 'message-2' }),
}));

jest.mock('~/hooks', () => ({
  useLocalize: () => (key: string, options?: Record<string, unknown>) =>
    options == null ? key : `${key} ${JSON.stringify(options)}`,
  useAuthContext: () => ({ user: { id: 'owner-id' } }),
  useResourcePermissionState: () => ({
    permissionsData: { principals: mockPrincipals, public: mockPublic },
    updatePermissionsMutation: { mutateAsync: mockPermissions },
    isLoadingPermissions: false,
  }),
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

const renderDialog = () => {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    <QueryClientProvider client={client}>
      <RecoilRoot>
        <ChatShare conversationId="convo-1" title="Q3 plan" open onOpenChange={jest.fn()} />
      </RecoilRoot>
    </QueryClientProvider>,
  );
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
    expect(screen.getByTestId('chat-share-summary')).toHaveTextContent(
      'com_chat_share_state_other',
    );
    expect(screen.getByTestId('chat-share-save')).toBeDisabled();

    fireEvent.click(screen.getByLabelText(/com_chat_share_remove .*Bob/));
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

  it('says what the people it is shared with will see, and that the files stay out unless ticked', async () => {
    renderDialog();
    const preview = screen.getByTestId('chat-share-preview');

    await waitFor(() =>
      expect(within(preview).getByText(/com_chat_share_preview_messages/)).toBeInTheDocument(),
    );
    expect(preview).toHaveTextContent('"count":2');
    expect(preview).toHaveTextContent('read_sheet');
    expect(screen.getByTestId('chat-share-preview-files')).toHaveTextContent(
      'com_chat_share_preview_files_out',
    );
    expect(screen.getByTestId('chat-share-preview-lines')).toHaveTextContent('What changed in Q3?');

    fireEvent.click(screen.getByTestId('chat-share-files'));
    expect(screen.getByTestId('chat-share-preview-files')).toHaveTextContent(
      'com_chat_share_preview_files_in',
    );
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
    expect(screen.getByTestId('chat-share-access-help')).toHaveTextContent(
      'com_chat_share_access_people_help',
    );
    expect(screen.queryByRole('combobox')).not.toBeInTheDocument();
  });
});
