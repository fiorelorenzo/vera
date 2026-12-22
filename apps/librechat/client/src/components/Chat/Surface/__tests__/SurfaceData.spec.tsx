import React from 'react';
import { cleanup, render, screen, waitFor } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { dataService } from 'librechat-data-provider';
import { ChatContext } from '~/Providers/ChatContext';
import SurfaceView from '../SurfaceView';

jest.mock('react-router-dom', () => ({
  ...jest.requireActual('react-router-dom'),
  useNavigate: () => jest.fn(),
}));
jest.mock('~/hooks', () => ({ useLocalize: () => (key: string) => key }));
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

const inConversation = () => {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    <QueryClientProvider client={client}>
      <ChatContext.Provider value={{ conversation: { conversationId: 'convo-1' } } as never}>
        <SurfaceView document={DOCUMENT} />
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
  jest.restoreAllMocks();
});

it('shows the values the head resolved, with the picture fetched through it', async () => {
  const resolve = jest.spyOn(dataService, 'resolveSurfaceRefs').mockResolvedValue({
    values: { '/listing': { name: 'Terrace flat', photo: 'https://example.com/a.png' } },
  });
  const image = jest.spyOn(dataService, 'getSurfaceImage').mockResolvedValue(new Blob(['x']));
  inConversation();
  expect(await screen.findByText('Terrace flat')).toBeInTheDocument();
  await waitFor(() =>
    expect(screen.getByRole('img', { name: 'The front' })).toHaveAttribute('src', 'blob:picture'),
  );
  expect(resolve).toHaveBeenCalledWith({
    conversationId: 'convo-1',
    refs: [{ target: '/listing', kind: 'call', id: 'toolu_1' }],
  });
  expect(image).toHaveBeenCalledWith('convo-1', 'https://example.com/a.png');
});

it('draws nothing where the head gives no value or no picture', async () => {
  jest.spyOn(dataService, 'resolveSurfaceRefs').mockResolvedValue({
    values: { '/listing': { photo: 'https://example.com/page.html' } },
  });
  const image = jest.spyOn(dataService, 'getSurfaceImage').mockRejectedValue(new Error('404'));
  const { container } = inConversation();
  await waitFor(() => expect(image).toHaveBeenCalled());
  await waitFor(() => expect(container.querySelector('img, [role="img"], [aria-busy]')).toBeNull());
  expect(screen.queryByText('Terrace flat')).not.toBeInTheDocument();
});
