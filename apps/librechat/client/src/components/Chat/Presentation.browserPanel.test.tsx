/* eslint-disable i18next/no-literal-string */
import React from 'react';
import { MemoryRouter } from 'react-router-dom';
import { RecoilRoot } from 'recoil';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { QueryKeys } from 'librechat-data-provider';
import { ChatSurfaceHarness } from 'test/harness';
import { useBrowserLive } from '~/components/Chat/BrowserPanel/BrowserLiveContext';
import { SubagentIndexHostProvider } from 'test/streamHost';
import Presentation from './Presentation';

jest.mock('~/components/Chat/Input/Files/DragDropWrapper', () => ({
  __esModule: true,
  default: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
}));
jest.mock('~/components/SidePanel', () => ({
  SidePanelGroup: ({ panel, children }: { panel: React.ReactNode; children: React.ReactNode }) => (
    <div data-testid="side-panel-group">
      {children}
      {panel}
    </div>
  ),
}));
jest.mock('~/Providers', () => ({
  ArtifactsProvider: ({ children }: { children: React.ReactNode }) => <>{children}</>,
  EditorProvider: ({ children }: { children: React.ReactNode }) => <>{children}</>,
}));
jest.mock('~/data-provider', () => ({
  useGetStartupConfig: () => ({ data: undefined, isSuccess: false }),
  useDeleteFilesMutation: () => ({ mutateAsync: jest.fn() }),
  useParentSubagentsQuery: () => ({ data: undefined, refetch: jest.fn() }),
}));
jest.mock('~/hooks', () => {
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const en = require('~/locales/en/translation.json') as Record<string, string>;
  return {
    useSetFilesToDelete: () => jest.fn(),
    useLocalize: () => (key: string) => en[key] ?? key,
  };
});
jest.mock('~/hooks/MCP', () => ({ useMCPServerTitles: () => new Map<string, string>() }));
jest.mock('react-i18next', () => ({ useTranslation: () => ({ i18n: { language: 'en' } }) }));

const mockStream = jest.fn();
jest.mock('~/hooks/useBrowserLive', () => ({
  ...jest.requireActual('~/hooks/useBrowserLive'),
  useBrowserLiveStream: (...args: unknown[]) => mockStream(...args),
  useBrowserPictures: () => new Map<string, string>(),
}));

const Toggle = () => {
  const live = useBrowserLive();
  return live == null ? (
    <span>no live browser</span>
  ) : (
    <button type="button" onClick={live.toggle}>
      toggle browser
    </button>
  );
};

function renderPresentation(enabled: boolean) {
  const queryClient = new QueryClient();
  queryClient.setQueryData([QueryKeys.startupConfig, true, 'default'], {
    browserPanelEnabled: enabled,
  });
  return render(
    <QueryClientProvider client={queryClient}>
      <ChatSurfaceHarness>
        <RecoilRoot>
          <MemoryRouter>
            <SubagentIndexHostProvider>
              <Presentation>
                <Toggle />
              </Presentation>
            </SubagentIndexHostProvider>
          </MemoryRouter>
        </RecoilRoot>
      </ChatSurfaceHarness>
    </QueryClientProvider>,
  );
}

beforeEach(() => {
  localStorage.clear();
  mockStream.mockReset();
  mockStream.mockReturnValue({ state: null, receivedAt: 0, status: 'connecting' });
});

describe('Presentation: the live browser panel', () => {
  it('leaves the chat as it is, and opens no stream, with the flag off', () => {
    renderPresentation(false);
    expect(screen.getByText('no live browser')).toBeInTheDocument();
    expect(mockStream).not.toHaveBeenCalled();
    expect(screen.queryByTestId('right-panel-column')).not.toBeInTheDocument();
  });

  it('holds the browser column beside the artifacts slot, not inside it, once opened', async () => {
    renderPresentation(true);
    expect(screen.queryByTestId('right-panel-column')).not.toBeInTheDocument();
    expect(mockStream).toHaveBeenLastCalledWith(false, true, false);

    fireEvent.click(screen.getByRole('button', { name: 'toggle browser' }));
    // The panel is a lazy chunk; on a loaded CI runner its import takes longer than findBy's 1 s default.
    const column = await screen.findByTestId('right-panel-column', {}, { timeout: 15000 });
    expect(screen.getByTestId('side-panel-group').contains(column)).toBe(false);
    expect(mockStream).toHaveBeenLastCalledWith(true, true, false);

    fireEvent.click(screen.getByRole('button', { name: 'Close the browser panel' }));
    // The frame stays while it plays its exit, then goes.
    await waitFor(() => expect(screen.queryByTestId('right-panel-column')).not.toBeInTheDocument());
  }, 30000);
});
