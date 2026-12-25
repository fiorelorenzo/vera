import React from 'react';
import { RecoilRoot } from 'recoil';
import { act, render, screen, waitFor } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { QueryKeys } from 'librechat-data-provider';
import '@testing-library/jest-dom';
import type { TFaceConfig } from 'librechat-data-provider';
import { URLIcon } from '~/components/Endpoints/URLIcon';
import { ElapsedTimer, EmptyText, MessageRow } from '@librechat/chat/components';
import { AgentsMapContext } from '~/Providers/AgentsMapContext';
import { VoiceAvatar } from '../VoiceAvatar';
import { HELLO_MS, restingAt } from '../LiveFace';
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
            label: 'Vera',
            softDefault: true,
            iconURL: mockSpecIcon,
            preset: { agent_id: 'agent_root' },
          },
          {
            name: 'acme',
            label: 'Acme',
            iconURL: CLIENT_ICON,
            preset: { agent_id: 'agent_client' },
          },
        ],
      },
    },
  }),
}));

const STREAMED = 'streamed text';

const shade = { fg: '#1f2328', bg: '#eaeef2', ring: '#1f2328' };
const FACE: TFaceConfig = { default: 'it', palette: { ...shade, dark: shade } };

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

const face = () => screen.getByTestId('face');

beforeEach(() => {
  localStorage.clear();
  mockFace = FACE;
  mockSpecIcon = ROOT_ICON;
});

describe('a voice avatar drawn from an image address', () => {
  it('is the default face for the root voice, still and hidden from assistive technology', () => {
    renderIn(<URLIcon iconURL={ROOT_ICON} altName="Vera" />);
    expect(face()).toHaveAttribute('data-character', 'bob');
    expect(face()).toHaveAttribute('data-still', 'true');
    expect(face()).toHaveAttribute('aria-hidden', 'true');
    expect(screen.queryByRole('img')).toBeNull();
  });

  it('keeps a voice without a look its own picture', () => {
    renderIn(<URLIcon iconURL={CLIENT_ICON} altName="Acme" />);
    expect(screen.queryByTestId('face')).toBeNull();
    expect(screen.getByRole('img')).toHaveAttribute('src', CLIENT_ICON);
  });

  it("wears the voice's own look, by its picker name", () => {
    mockFace = {
      ...FACE,
      looks: { chat: { character: 'rossella' }, acme: { character: 'fox', color: 'plum' } },
    };
    renderIn(<URLIcon iconURL={ROOT_ICON} altName="Vera" />);
    expect(face()).toHaveAttribute('data-character', 'rossella');
    renderIn(<URLIcon iconURL={CLIENT_ICON} altName="Acme" />);
    expect(screen.getAllByTestId('face')[1]).toHaveAttribute('data-character', 'fox');
  });

  it('falls back to the picture for a character it does not draw, and to the bob for the root voice', () => {
    mockFace = {
      ...FACE,
      looks: { chat: { character: 'unicorn' }, acme: { character: 'unicorn' } },
    };
    renderIn(<URLIcon iconURL={CLIENT_ICON} altName="Acme" />);
    expect(screen.getByRole('img')).toHaveAttribute('src', CLIENT_ICON);
    renderIn(<URLIcon iconURL={ROOT_ICON} altName="Vera" />);
    expect(face()).toHaveAttribute('data-character', 'bob');
  });

  it('gives the root voice only a woman', () => {
    mockFace = { ...FACE, looks: { chat: { character: 'teo' } } };
    renderIn(<URLIcon iconURL={ROOT_ICON} altName="Vera" />);
    expect(face()).toHaveAttribute('data-character', 'bob');
  });

  it("replaces a running row's own picture with the loader in the same box, never over it", () => {
    const idle = renderIn(<URLIcon iconURL={CLIENT_ICON} altName="Acme" />);
    expect(screen.getByRole('img')).toHaveAttribute('src', CLIENT_ICON);
    expect(screen.queryByTestId('running-loader')).toBeNull();
    const box = idle.container.firstElementChild?.className;
    idle.unmount();

    const running = renderIn(<URLIcon iconURL={CLIENT_ICON} altName="Acme" faceWorking />);
    expect(screen.getByTestId('running-loader')).toBeInTheDocument();
    expect(screen.queryByRole('img')).toBeNull();
    expect(screen.queryByTestId('face')).toBeNull();
    expect(running.container.firstElementChild?.className).toBe(box);
  });

  it('gives the picture back when the tenant has faces off', () => {
    mockFace = undefined;
    renderIn(<URLIcon iconURL={ROOT_ICON} altName="Vera" />);
    expect(screen.queryByTestId('face')).toBeNull();
    expect(screen.getByRole('img')).toHaveAttribute('src', ROOT_ICON);
  });

  it('gives the picture back when this person turned faces off', () => {
    localStorage.setItem('showFace', 'false');
    renderIn(<URLIcon iconURL={ROOT_ICON} altName="Vera" />);
    expect(screen.queryByTestId('face')).toBeNull();
    expect(screen.getByRole('img')).toHaveAttribute('src', ROOT_ICON);
  });
});

describe('a running chat row', () => {
  const row = (conversationId: string) => {
    const client = new QueryClient();
    client.setQueryData([QueryKeys.activeJobs], {
      activeJobIds: ['paused', 'busy'],
      waitingJobIds: ['paused'],
    });
    return renderIn(
      <QueryClientProvider client={client}>
        <URLIcon
          iconURL={ROOT_ICON}
          altName="Vera"
          faceWorking
          faceConversationId={conversationId}
        />
      </QueryClientProvider>,
    );
  };

  it('is still, waiting on a chat paused for the person and working on the others', async () => {
    const paused = row('paused');
    await waitFor(() => expect(face()).toHaveAttribute('data-expression', 'waiting'));
    expect(face()).toHaveAttribute('data-still', 'true');
    expect(screen.queryByTestId('running-loader')).toBeNull();
    paused.unmount();
    row('busy');
    await waitFor(() => expect(face()).toHaveAttribute('data-expression', 'working'));
  }, 60_000);
});

describe('the face of the newest answer', () => {
  const answerFace = <VoiceAvatar agentId="agent_root" motion="answer" fallback={<i />} />;

  it('rests still in a chat just opened, and wakes when the person writes', async () => {
    const view = renderIn(answerFace);
    await waitFor(() => expect(face()).toHaveAttribute('data-expression', 'idle'));
    expect(face()).toHaveAttribute('data-still', 'true');
    view.unmount();
    renderIn(answerFace, (set) => set(store.composerHasDraftByIndex(0) as never, true));
    await waitFor(() => expect(face()).toHaveAttribute('data-expression', 'listening'));
    expect(face()).toHaveAttribute('data-still', 'false');
  }, 60_000);
});

describe('the face of the empty page', () => {
  beforeEach(() => {
    jest.useFakeTimers();
    jest.setSystemTime(new Date(2026, 0, 5, 8, 0));
  });
  afterEach(() => jest.useRealTimers());

  const home = <VoiceAvatar voiceId="chat" motion="home" fallback={<i />} />;

  it('greets once, then keeps the hours of the device', async () => {
    renderIn(home);
    const button = await screen.findByRole('button', { name: 'Vera, tap for a reaction' });
    expect(button).toContainElement(face());
    expect(face()).toHaveAttribute('data-expression', 'hello');
    act(() => {
      jest.advanceTimersByTime(HELLO_MS);
    });
    expect(face()).toHaveAttribute('data-expression', 'morning');
    expect([restingAt(4), restingAt(5), restingAt(11), restingAt(22), restingAt(23)]).toEqual([
      'night',
      'morning',
      'idle',
      'idle',
      'night',
    ]);
  }, 60_000);

  it('reads while the person writes', async () => {
    renderIn(home, (set) => set(store.composerHasDraftByIndex(0) as never, true));
    await screen.findByTestId('home-face');
    expect(face()).toHaveAttribute('data-expression', 'listening');
  }, 60_000);

  it('names a creature by what it is', async () => {
    mockFace = { ...FACE, looks: { acme: { character: 'fox' } } };
    renderIn(<VoiceAvatar voiceId="acme" motion="home" fallback={<i />} />);
    expect(
      await screen.findByRole('button', { name: 'Fox, tap for a reaction' }),
    ).toBeInTheDocument();
  }, 60_000);
});

describe('the face arriving after the first render', () => {
  it('takes over from the picture without breaking the surface when the config loads late', () => {
    mockFace = undefined;
    const ui = () => (
      <RecoilRoot>
        <VoiceAvatar agentId="agent_root" fallback={<i data-testid="mark" />} />
      </RecoilRoot>
    );
    const { rerender } = render(ui());
    expect(screen.getByTestId('mark')).toBeInTheDocument();
    mockFace = FACE;
    rerender(ui());
    expect(face()).toBeInTheDocument();
    expect(screen.queryByTestId('mark')).toBeNull();
  });
});

describe('a tenant whose picker spec carries no avatar of its own', () => {
  const agentsMap = {
    agent_root: { id: 'agent_root', avatar: { filepath: `${ROOT_ICON}?manual=false` } },
    agent_client: { id: 'agent_client', avatar: { filepath: CLIENT_ICON } },
  } as never;

  beforeEach(() => {
    mockSpecIcon = undefined;
  });

  it('knows a voice by its agent avatar, whatever query the address carries', () => {
    renderIn(
      <AgentsMapContext.Provider value={agentsMap}>
        <URLIcon iconURL={`${ROOT_ICON}?manual=true`} altName="Vera" />
      </AgentsMapContext.Provider>,
    );
    expect(face()).toBeInTheDocument();
  });

  it('knows a voice by its agent where a surface has no address', () => {
    renderIn(<VoiceAvatar agentId="agent_root" fallback={<i data-testid="mark" />} />);
    expect(face()).toBeInTheDocument();
    renderIn(<VoiceAvatar agentId="agent_client" fallback={<i data-testid="client-mark" />} />);
    expect(screen.getByTestId('client-mark')).toBeInTheDocument();
  });
});

describe('a working answer with nothing to show yet', () => {
  beforeEach(() => jest.useFakeTimers());
  afterEach(() => jest.useRealTimers());

  const inConversation = (agentId: string) => (set: (atom: never, value: unknown) => void) => {
    set(store.conversationByIndex(0) as never, { conversationId: 'c1', agent_id: agentId });
  };

  /** The answer's row as the chat draws it: its face, the body, and the footer timer. */
  const answer = (agentId: string, body: React.ReactNode) => (
    <MessageRow
      label="Vera"
      icon={<VoiceAvatar agentId={agentId} motion="answer" fallback={<i data-testid="mark" />} />}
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

  it("keeps one face, the answer's, and puts the words and the time on one line after a second", async () => {
    renderIn(answer('agent_root', <EmptyText underHeaderIcon />), inConversation('agent_root'));
    const row = await screen.findByTestId('working-row');
    expect(screen.getAllByTestId('face')).toHaveLength(1);
    /** The answer's face says what the row says: at work, not the idle a late-written store may still hold. */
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
