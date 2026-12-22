import React from 'react';
import { RecoilRoot } from 'recoil';
import { act, render, screen, waitFor } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import '@testing-library/jest-dom';
import type { TFaceConfig } from 'librechat-data-provider';
import { URLIcon } from '~/components/Endpoints/URLIcon';
import { ElapsedTimer, EmptyText, MessageRow } from '@librechat/chat/components';
import { AgentsMapContext } from '~/Providers/AgentsMapContext';
import { RootAvatar } from '../RootAvatar';
import store from '~/store';

let mockFace: TFaceConfig | undefined;
let mockSpecIcon: string | undefined;

const ROOT_ICON = '/images/u/agents/agent_root/avatar-1.png';
const CLIENT_ICON = '/images/u/agents/agent_client/avatar-2.png';

jest.mock('~/data-provider', () => ({
  useGetStartupConfig: () => ({
    data: {
      face: mockFace,
      modelSpecs: {
        list: [
          {
            name: 'chat',
            softDefault: true,
            iconURL: mockSpecIcon,
            preset: { agent_id: 'agent_root' },
          },
          { name: 'acme', iconURL: CLIENT_ICON, preset: { agent_id: 'agent_client' } },
        ],
      },
    },
  }),
}));

const STREAMED = 'streamed text';

const FACE: TFaceConfig = {
  default: 'it',
  palette: {
    fg: '#1f2328',
    bg: '#eaeef2',
    ring: '#1f2328',
    dark: { fg: '#e6edf3', bg: '#2d333b', ring: '#e6edf3' },
  },
};

function renderIn(
  ui: React.ReactElement,
  init?: (set: (atom: never, value: unknown) => void) => void,
) {
  return render(
    <RecoilRoot
      initializeState={({ set }) => init?.(set as unknown as (atom: never, value: unknown) => void)}
    >
      {ui}
    </RecoilRoot>,
  );
}

beforeEach(() => {
  localStorage.clear();
  mockFace = FACE;
  mockSpecIcon = ROOT_ICON;
});

describe('a voice avatar drawn from an image address', () => {
  it('is the face for the root voice, painted from the tenant palette, and resting', () => {
    renderIn(<URLIcon iconURL={ROOT_ICON} altName="Vera" />);
    const face = screen.getByTestId('face');
    expect(face).toHaveAttribute('data-expression', 'idle');
    expect(face).toHaveAttribute('data-shape', 'disc');
    expect(face.style.getPropertyValue('--face-fg')).toBe('#1f2328');
    expect(screen.queryByRole('img')).toBeNull();
  });

  it('keeps a client voice its own mark', () => {
    renderIn(<URLIcon iconURL={CLIENT_ICON} altName="Acme" />);
    expect(screen.queryByTestId('face')).toBeNull();
    expect(screen.getByRole('img')).toHaveAttribute('src', CLIENT_ICON);
  });

  it("replaces a running row's own mark with the loader in the same box, never over it", () => {
    const idle = renderIn(<URLIcon iconURL={CLIENT_ICON} altName="Acme" liveFace />);
    expect(screen.getByRole('img')).toHaveAttribute('src', CLIENT_ICON);
    expect(screen.queryByTestId('running-loader')).toBeNull();
    const box = idle.container.firstElementChild?.className;
    idle.unmount();

    const running = renderIn(<URLIcon iconURL={CLIENT_ICON} altName="Acme" liveFace faceWorking />);
    expect(screen.getByTestId('running-loader')).toBeInTheDocument();
    expect(screen.queryByRole('img')).toBeNull();
    expect(screen.queryByTestId('face')).toBeNull();
    expect(running.container.firstElementChild?.className).toBe(box);
  });

  it('keeps the face alone, with no loader, when the running row is the root voice', async () => {
    renderIn(<URLIcon iconURL={ROOT_ICON} altName="Vera" liveFace faceWorking />);
    /** The face is loaded lazily: on a busy machine that takes longer than waitFor's one second. */
    await screen.findByTestId('face', {}, { timeout: 30_000 });
    await waitFor(() =>
      expect(screen.getByTestId('face')).toHaveAttribute('data-expression', 'thinking'),
    );
    expect(screen.queryByTestId('running-loader')).toBeNull();
  }, 60_000);

  it('gives the mark back when the tenant has the face off', () => {
    mockFace = undefined;
    renderIn(<URLIcon iconURL={ROOT_ICON} altName="Vera" />);
    expect(screen.queryByTestId('face')).toBeNull();
    expect(screen.getByRole('img')).toHaveAttribute('src', ROOT_ICON);
  });

  it('gives the mark back when this person turned it off', () => {
    localStorage.setItem('showFace', 'false');
    renderIn(<URLIcon iconURL={ROOT_ICON} altName="Vera" />);
    expect(screen.queryByTestId('face')).toBeNull();
    expect(screen.getByRole('img')).toHaveAttribute('src', ROOT_ICON);
  });

  it('a live face listens while a draft is being written in the open chat', async () => {
    renderIn(<URLIcon iconURL={ROOT_ICON} altName="Vera" liveFace />, (set) =>
      set(store.composerHasDraftByIndex(0) as never, true),
    );
    await waitFor(() =>
      expect(screen.getByTestId('face')).toHaveAttribute('data-expression', 'listening'),
    );
  });
});

describe('the face arriving after the first render', () => {
  it('takes over from the mark without breaking the surface when the config loads late', () => {
    mockFace = undefined;
    const ui = () => (
      <RecoilRoot>
        <RootAvatar iconURL={ROOT_ICON} agentId="agent_root" fallback={<i data-testid="mark" />} />
      </RecoilRoot>
    );
    const { rerender } = render(ui());
    expect(screen.getByTestId('mark')).toBeInTheDocument();
    mockFace = FACE;
    rerender(ui());
    expect(screen.getByTestId('face')).toBeInTheDocument();
    expect(screen.queryByTestId('mark')).toBeNull();
  });
});

describe('a tenant whose picker spec carries no avatar of its own', () => {
  const agentsMap = {
    agent_root: { id: 'agent_root', avatar: { filepath: `${ROOT_ICON}?manual=false` } },
    agent_client: { id: 'agent_client', avatar: { filepath: CLIENT_ICON } },
  } as never;
  const withAgents = (ui: React.ReactElement) => (
    <AgentsMapContext.Provider value={agentsMap}>{ui}</AgentsMapContext.Provider>
  );

  beforeEach(() => {
    mockSpecIcon = undefined;
  });

  it('knows the root voice by its agent avatar, whatever query the address carries', () => {
    renderIn(withAgents(<URLIcon iconURL={`${ROOT_ICON}?manual=true`} altName="Vera" />));
    expect(screen.getByTestId('face')).toBeInTheDocument();
  });

  it('keeps a client voice its avatar', () => {
    renderIn(withAgents(<URLIcon iconURL={CLIENT_ICON} altName="Acme" />));
    expect(screen.queryByTestId('face')).toBeNull();
    expect(screen.getByRole('img')).toHaveAttribute('src', CLIENT_ICON);
  });

  it('knows the root voice by its agent where a surface has no address', () => {
    renderIn(<RootAvatar agentId="agent_root" fallback={<i data-testid="mark" />} />);
    expect(screen.getByTestId('face')).toBeInTheDocument();
    renderIn(<RootAvatar agentId="agent_client" fallback={<i data-testid="client-mark" />} />);
    expect(screen.getByTestId('client-mark')).toBeInTheDocument();
  });
});

describe('a working answer with nothing to show yet', () => {
  beforeEach(() => jest.useFakeTimers());
  afterEach(() => jest.useRealTimers());

  const inConversation = (agentId: string) => (set: (atom: never, value: unknown) => void) => {
    set(store.conversationByIndex(0) as never, { conversationId: 'c1', agent_id: agentId });
  };

  /** The answer's row as the chat draws it: the header's face, the body, and the footer timer. */
  const answer = (agentId: string, body: React.ReactNode) => (
    <MessageRow
      label="Vera"
      icon={<RootAvatar agentId={agentId} live fallback={<i data-testid="mark" />} />}
      isCreatedByUser={false}
      footer={
        <div data-testid="footer">
          <ElapsedTimer start={Date.now()} />
        </div>
      }
    >
      {body}
    </MessageRow>
  );

  it('keeps one face, the header, and puts the words and the time on one line after a second', async () => {
    renderIn(answer('agent_root', <EmptyText underHeaderIcon />), inConversation('agent_root'));
    const row = await screen.findByTestId('working-row');
    expect(screen.getAllByTestId('face')).toHaveLength(1);
    /** The header says what the row says: at work, not the idle a late-written store may still hold. */
    expect(screen.getByTestId('face')).toHaveAttribute('data-expression', 'thinking');
    expect(row.querySelector('[data-testid="face"]')).toBeNull();
    expect(document.querySelector('.result-thinking')).toBeNull();
    expect(row).toHaveAttribute('data-late', 'false');
    act(() => {
      jest.advanceTimersByTime(1100);
    });
    expect(row).toHaveAttribute('data-late', 'true');
    expect(screen.getByTestId('working-row-line')).toHaveTextContent('Thinking');
    /** The words stay the only live region: the time beside them never announces its tick. */
    expect(screen.getByTestId('working-row-line')).not.toContainElement(
      screen.getByTestId('stream-elapsed'),
    );
    expect(screen.getAllByTestId('stream-elapsed')).toHaveLength(1);
    expect(screen.getByTestId('working-row-time')).toContainElement(
      screen.getByTestId('stream-elapsed'),
    );
    expect(screen.getByTestId('footer')).not.toContainElement(screen.getByTestId('stream-elapsed'));
  }, 60_000);

  it("leaves a live face outside a working answer on the conversation's own expression", async () => {
    renderIn(
      <RootAvatar agentId="agent_root" live fallback={<i data-testid="mark" />} />,
      inConversation('agent_root'),
    );
    expect(await screen.findByTestId('face')).toHaveAttribute('data-expression', 'idle');
  }, 60_000);

  const runningRow = (
    <QueryClientProvider client={new QueryClient()}>
      <URLIcon iconURL={ROOT_ICON} altName="Vera" liveFace faceWorking faceConversationId="c1" />
    </QueryClientProvider>
  );

  it("wears the working expression on a running row's face even before the activity store says so", async () => {
    renderIn(runningRow);
    expect(await screen.findByTestId('face')).toHaveAttribute('data-expression', 'working');
    expect(screen.queryByTestId('mark')).not.toBeInTheDocument();
  }, 60_000);

  it('keeps the activity expression on the running row of the open chat', async () => {
    renderIn(runningRow, inConversation('agent_root'));
    expect(await screen.findByTestId('face')).toHaveAttribute('data-expression', 'thinking');
  }, 60_000);

  it('leaves an idle row on the resting face', async () => {
    renderIn(<URLIcon iconURL={ROOT_ICON} altName="Vera" liveFace faceConversationId="c1" />);
    expect(await screen.findByTestId('face')).toHaveAttribute('data-expression', 'idle');
  }, 60_000);

  it('hands the time back to the footer once text streams', async () => {
    const view = renderIn(
      answer('agent_root', <EmptyText underHeaderIcon />),
      inConversation('agent_root'),
    );
    await screen.findByTestId('working-row');
    view.rerender(
      <RecoilRoot>{answer('agent_root', <p data-testid="streamed">{STREAMED}</p>)}</RecoilRoot>,
    );
    expect(screen.queryByTestId('working-row')).toBeNull();
    expect(screen.getAllByTestId('stream-elapsed')).toHaveLength(1);
    expect(screen.getByTestId('footer')).toContainElement(screen.getByTestId('stream-elapsed'));
  });

  it('keeps the dot and the footer timer for a client voice, and for a placeholder that is not the leading one', () => {
    const { unmount } = renderIn(
      answer('agent_client', <EmptyText underHeaderIcon />),
      inConversation('agent_client'),
    );
    expect(screen.queryByTestId('working-row')).toBeNull();
    expect(screen.queryByTestId('face')).toBeNull();
    expect(document.querySelector('.result-thinking')).not.toBeNull();
    expect(screen.getByTestId('footer')).toContainElement(screen.getByTestId('stream-elapsed'));
    unmount();
    renderIn(answer('agent_root', <EmptyText />), inConversation('agent_root'));
    expect(screen.queryByTestId('working-row')).toBeNull();
    expect(document.querySelector('.result-thinking')).not.toBeNull();
    expect(screen.getByTestId('footer')).toContainElement(screen.getByTestId('stream-elapsed'));
  });

  it('keeps the dot when the person has turned the face off', () => {
    localStorage.setItem('showFace', 'false');
    renderIn(answer('agent_root', <EmptyText underHeaderIcon />), inConversation('agent_root'));
    expect(screen.queryByTestId('working-row')).toBeNull();
    expect(document.querySelector('.result-thinking')).not.toBeNull();
    expect(screen.getByTestId('footer')).toContainElement(screen.getByTestId('stream-elapsed'));
  });
});
