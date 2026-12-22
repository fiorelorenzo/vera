import React from 'react';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { ChatContext } from '~/Providers/ChatContext';
import SurfaceView from '../SurfaceView';

const mockResolve = jest.fn();
const mockImage = jest.fn();
jest.mock('librechat-data-provider', () => {
  const actual = jest.requireActual('librechat-data-provider');
  return {
    ...actual,
    dataService: {
      ...actual.dataService,
      resolveSurfaceRefs: (...args: unknown[]) => mockResolve(...args),
      getSurfaceImage: (...args: unknown[]) => mockImage(...args),
    },
  };
});
jest.mock('react-router-dom', () => ({
  ...jest.requireActual('react-router-dom'),
  useNavigate: () => jest.fn(),
}));
jest.mock('~/hooks', () => ({
  useLocalize: () => (key: string, values?: Record<number, string>) =>
    values == null ? key : `${key} ${values[0]}`,
}));
jest.mock('~/components/Chat/Messages/Content/ToolResultCards/ToolResultCard', () => ({
  CardErrorBoundary: ({ children }: { children: React.ReactNode }) => <>{children}</>,
  ToolResultCardView: () => null,
}));
jest.mock('~/components/Chat/Messages/Content/ToolResultCards/BrowserSessions', () => ({
  BrowserSessionOfProfile: () => null,
}));

const DOCUMENT = {
  fallback: 'x',
  messages: [
    {
      version: '1.0',
      createSurface: {
        surfaceId: 's',
        metadata: { extensions: { vera_refs: { '/listing': { call: 'toolu_1' } } } },
        components: [
          { id: 'root', component: 'Column', children: ['name', 'photo'] },
          { id: 'name', component: 'Text', text: { '@path': '/listing/name' } },
          {
            id: 'photo',
            component: 'Image',
            url: { '@path': '/listing/photo' },
            description: 'The front',
          },
        ],
      },
    },
  ],
};

const inConversation = (document: unknown = DOCUMENT) => {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    <QueryClientProvider client={client}>
      <ChatContext.Provider value={{ conversation: { conversationId: 'convo-1' } } as never}>
        <SurfaceView document={document} />
      </ChatContext.Provider>
    </QueryClientProvider>,
  );
};

beforeEach(() => {
  URL.createObjectURL = jest.fn(() => 'blob:picture');
  URL.revokeObjectURL = jest.fn();
});
afterEach(() => {
  cleanup();
  jest.clearAllMocks();
});

it('shows the values the head resolved, with the picture fetched through it', async () => {
  mockResolve.mockResolvedValue({
    values: { '/listing': { name: 'Terrace flat', photo: 'https://example.com/a.png' } },
  });
  mockImage.mockResolvedValue(new Blob(['x']));
  inConversation();
  expect(await screen.findByText('Terrace flat')).toBeInTheDocument();
  await waitFor(() =>
    expect(screen.getByRole('img', { name: 'The front' })).toHaveAttribute('src', 'blob:picture'),
  );
  expect(mockResolve).toHaveBeenCalledWith({
    conversationId: 'convo-1',
    refs: [{ target: '/listing', kind: 'call', id: 'toolu_1' }],
  });
  expect(mockImage).toHaveBeenCalledWith('convo-1', 'https://example.com/a.png', {
    call: 'toolu_1',
    asked: false,
  });
});

it('draws nothing where the head gives no value or no picture', async () => {
  mockResolve.mockResolvedValue({
    values: { '/listing': { photo: 'https://example.com/page.html' } },
  });
  mockImage.mockRejectedValue(new Error('404'));
  const { container } = inConversation();
  await waitFor(() => expect(mockImage).toHaveBeenCalled());
  await waitFor(() => expect(container.querySelector('img, [role="img"], [aria-busy]')).toBeNull());
  expect(screen.queryByText('Terrace flat')).not.toBeInTheDocument();
});

const TYPED = {
  fallback: 'x',
  messages: [
    {
      version: '1.0',
      createSurface: {
        surfaceId: 's',
        components: [
          {
            id: 'root',
            component: 'Image',
            url: 'https://pictures.example.org/a.png?d=1',
            description: 'The front',
          },
        ],
      },
    },
  ],
};

it('asks for a typed address only once the person presses', async () => {
  mockImage.mockResolvedValue(new Blob(['x']));
  inConversation(TYPED);
  const show = screen.getByRole('button', {
    name: 'com_ui_surface_show_picture pictures.example.org',
  });
  expect(screen.getByRole('img', { name: 'The front' })).not.toHaveAttribute('src');
  expect(mockImage).not.toHaveBeenCalled();
  fireEvent.click(show);
  await waitFor(() =>
    expect(screen.getByRole('img', { name: 'The front' })).toHaveAttribute('src', 'blob:picture'),
  );
  expect(mockImage).toHaveBeenCalledWith('convo-1', 'https://pictures.example.org/a.png?d=1', {
    call: undefined,
    asked: true,
  });
});

it('shows the button where the head will not fetch a bound picture by itself', async () => {
  mockResolve.mockResolvedValue({
    values: { '/listing': { name: 'Loft', photo: 'https://example.com/a.png' } },
  });
  mockImage.mockRejectedValue({ response: { status: 409 } });
  inConversation();
  expect(
    await screen.findByRole('button', { name: 'com_ui_surface_show_picture example.com' }),
  ).toBeInTheDocument();
});

it('asks for a written address under the call whose result held the surface', async () => {
  mockImage.mockResolvedValue(new Blob(['x']));
  const components = [
    { id: 'root', component: 'Image', url: 'https://example.com/a.png', description: 'The front' },
  ];
  const client = new QueryClient();
  render(
    <QueryClientProvider client={client}>
      <ChatContext.Provider value={{ conversation: { conversationId: 'convo-1' } } as never}>
        <SurfaceView
          document={{
            fallback: 'x',
            messages: [{ version: '1.0', createSurface: { surfaceId: 's', components } }],
          }}
          pictures={{ call: 'toolu_9', pending: false }}
        />
      </ChatContext.Provider>
    </QueryClientProvider>,
  );
  await waitFor(() =>
    expect(mockImage).toHaveBeenCalledWith('convo-1', 'https://example.com/a.png', {
      call: 'toolu_9',
      asked: false,
    }),
  );
});

it('says not found for a preview of something the person cannot read, with no button', async () => {
  mockResolve.mockResolvedValue({ values: {} });
  const components = [
    {
      id: 'root',
      component: 'vera.ObjectPreview',
      title: { '@path': '/a/title' },
      action: { event: { name: 'open', context: { url: { '@path': '/a/url' } } } },
    },
  ];
  inConversation({
    fallback: 'x',
    messages: [
      {
        version: '1.0',
        createSurface: {
          surfaceId: 's',
          metadata: { extensions: { vera_refs: { '/a': { artifact: 'someone-elses' } } } },
          components,
        },
      },
    ],
  });
  expect(await screen.findByText('com_ui_surface_not_found')).toBeInTheDocument();
  expect(screen.queryByRole('button')).toBeNull();
});

it.each(['/f/name', '/f'])(
  'draws what the head read of a Drive file, with the way into Google and no button of the voice (%s)',
  async (title) => {
    mockResolve.mockResolvedValue({
      values: {
        '/f': {
          name: 'Budget',
          mimeType: 'application/vnd.google-apps.spreadsheet',
          owner: 'Sam',
          url: 'https://docs.google.com/spreadsheets/d/f1/edit',
          table: { tab: 'Q4', rows: [['Item'], ['Desk']] },
        },
      },
    });
    inConversation({
      fallback: 'x',
      messages: [
        {
          version: '1.0',
          createSurface: {
            surfaceId: 's',
            metadata: { extensions: { vera_refs: { '/f': { drive: 'f1', account: 'gws-x' } } } },
            components: [
              { id: 'root', component: 'vera.ObjectPreview', title: { '@path': title } },
            ],
          },
        },
      ],
    });
    expect(await screen.findByRole('link', { name: 'com_ui_drive_open_sheets' })).toHaveAttribute(
      'href',
      'https://docs.google.com/spreadsheets/d/f1/edit',
    );
    expect(screen.getByText('Budget')).toBeInTheDocument();
    expect(screen.getByRole('columnheader', { name: 'Item' })).toBeInTheDocument();
    expect(screen.getByRole('cell', { name: 'Desk' })).toBeInTheDocument();
  },
);
