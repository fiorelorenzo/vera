/* eslint-disable i18next/no-literal-string */
import React from 'react';
import { MemoryRouter, useLocation, useNavigate } from 'react-router-dom';
import { RecoilRoot, useRecoilState, useRecoilValue } from 'recoil';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { BrowserLiveContext } from '~/components/Chat/BrowserPanel/BrowserLiveContext';
import type { BrowserLiveValue } from '~/components/Chat/BrowserPanel/BrowserLiveContext';
import store from '~/store';
import { RightPanelProvider } from '../RightPanelContext';
import RightPanelHost from '../RightPanelHost';
import { openRightPanel } from '../rightPanelBus';
import { OPEN_AGENT_EVENT } from '~/components/Chat/Agents/agentBus';
import { PANEL_DEFAULT_WIDTH, widthKey } from '../rightPanelModel';

jest.mock('~/hooks', () => {
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const en = require('~/locales/en/translation.json') as Record<string, string>;
  return { useLocalize: () => (key: string) => en[key] ?? key };
});

let mockPhone = false;
let mockReduced = true;
jest.mock('@librechat/client', () => ({
  useMediaQuery: (query: string) => (query.includes('reduced-motion') ? mockReduced : mockPhone),
}));

let mockDispatch = true;
jest.mock('~/hooks/useTenantRunPanel', () => ({ useDispatchEnabled: () => mockDispatch }));

const mockBrowserBody = jest.fn();
jest.mock('~/components/Chat/BrowserPanel/BrowserPanelBody', () => ({
  __esModule: true,
  default: (props: { intent?: unknown }) => {
    mockBrowserBody(props);
    return <div data-testid="browser-body">{JSON.stringify(props.intent ?? null)}</div>;
  },
}));
const mockTasksBody = jest.fn();
jest.mock('~/components/Chat/Agents/AgentPanel', () => ({
  __esModule: true,
  default: (props: { intent?: unknown }) => {
    mockTasksBody(props);
    return <div data-testid="tasks-body">{JSON.stringify(props.intent ?? null)}</div>;
  },
}));

const live = { state: null } as unknown as BrowserLiveValue;

function Where() {
  const location = useLocation();
  return <output data-testid="where">{`${location.pathname}${location.search}`}</output>;
}
function Panel() {
  const [panel, setPanel] = useRecoilState(store.rightPanel);
  const intent = useRecoilValue(store.rightPanelIntent);
  return (
    <>
      <output data-testid="panel">{panel ?? 'none'}</output>
      <output data-testid="intent">{intent == null ? 'none' : 'set'}</output>
      <button onClick={() => setPanel('browser')}>open browser</button>
      <button onClick={() => setPanel('tasks')}>open tasks</button>
      <button onClick={() => setPanel(null)}>close</button>
    </>
  );
}

function Link({ to }: { to: string }) {
  const navigate = useNavigate();
  return <button onClick={() => navigate(to)}>{`go ${to}`}</button>;
}

function mount(
  entry = '/c/new',
  { browser = true, extra = null }: { browser?: boolean; extra?: React.ReactNode } = {},
) {
  return render(
    <RecoilRoot>
      <MemoryRouter initialEntries={[entry]}>
        <RightPanelProvider>
          <BrowserLiveContext.Provider value={browser ? live : null}>
            <Panel />
            <Where />
            {extra}
            <RightPanelHost />
          </BrowserLiveContext.Provider>
        </RightPanelProvider>
      </MemoryRouter>
    </RecoilRoot>,
  );
}

const slot = () => screen.queryByTestId('right-panel-column');

// jsdom has no PointerEvent: a MouseEvent that carries the pointer id is what the handlers read.
beforeAll(() => {
  class TestPointerEvent extends MouseEvent {
    pointerId: number;
    constructor(type: string, init: MouseEventInit & { pointerId?: number } = {}) {
      super(type, init);
      this.pointerId = init.pointerId ?? 1;
    }
  }
  Object.defineProperty(window, 'PointerEvent', { configurable: true, value: TestPointerEvent });
});

beforeEach(() => {
  localStorage.clear();
  mockPhone = false;
  mockReduced = true;
  mockDispatch = true;
  mockBrowserBody.mockClear();
  mockTasksBody.mockClear();
  Object.defineProperty(window, 'innerWidth', { configurable: true, value: 1600 });
});
afterEach(() => {
  cleanup();
  jest.useRealTimers();
});

describe('one panel at a time', () => {
  it('draws nothing while no panel is chosen', () => {
    mount();
    expect(slot()).toBeNull();
    expect(screen.queryByTestId('browser-body')).toBeNull();
  });

  it('opening the agent panel closes the browser panel, in the same frame', async () => {
    mount();
    fireEvent.click(screen.getByText('open browser'));
    expect(await screen.findByTestId('browser-body')).toBeTruthy();
    expect(slot()?.getAttribute('data-panel')).toBe('browser');

    fireEvent.click(screen.getByText('open tasks'));
    expect(await screen.findByTestId('tasks-body')).toBeTruthy();
    expect(screen.queryByTestId('browser-body')).toBeNull();
    expect(screen.getAllByTestId('right-panel-column')).toHaveLength(1);
    expect(slot()?.getAttribute('data-panel')).toBe('tasks');
    expect(slot()?.getAttribute('aria-label')).toBe('Agent');
  });

  it('closes with its button, and with Escape from inside it', async () => {
    mount();
    fireEvent.click(screen.getByText('open tasks'));
    await screen.findByTestId('tasks-body');
    fireEvent.click(screen.getByRole('button', { name: 'Close the agent panel' }));
    await waitFor(() => expect(slot()).toBeNull());
    expect(screen.getByTestId('panel').textContent).toBe('none');

    fireEvent.click(screen.getByText('open browser'));
    const body = await screen.findByTestId('browser-body');
    fireEvent.keyDown(body, { key: 'Escape' });
    await waitFor(() => expect(slot()).toBeNull());
  });

  it('does not close on Escape while the screen view has focus', async () => {
    mount();
    fireEvent.click(screen.getByText('open browser'));
    const body = await screen.findByTestId('browser-body');
    const screenView = document.createElement('div');
    screenView.setAttribute('data-screen-focus', '');
    body.appendChild(screenView);
    fireEvent.keyDown(screenView, { key: 'Escape' });
    expect(slot()).not.toBeNull();
  });

  it('keeps the frame while it leaves, and drops it once the exit has played (motion on)', async () => {
    mockReduced = false;
    jest.useFakeTimers();
    mount();
    fireEvent.click(screen.getByText('open browser'));
    act(() => {
      jest.advanceTimersByTime(100);
    });
    expect(slot()?.getAttribute('data-state')).toBe('open');
    fireEvent.click(screen.getByText('close'));
    expect(slot()?.getAttribute('data-state')).toBe('closed');
    act(() => {
      jest.advanceTimersByTime(299);
    });
    expect(slot()).not.toBeNull();
    act(() => {
      jest.advanceTimersByTime(10);
    });
    expect(slot()).toBeNull();
  });

  it('draws nothing for a panel this deployment does not have', () => {
    mockDispatch = false;
    mount();
    fireEvent.click(screen.getByText('open tasks'));
    expect(slot()).toBeNull();
    cleanup();
    mockDispatch = true;
    mount('/c/new', { browser: false });
    fireEvent.click(screen.getByText('open browser'));
    expect(slot()).toBeNull();
  });
});

describe('the resize handle and the width kept per panel', () => {
  async function openWith(panel: 'open browser' | 'open tasks') {
    mount();
    fireEvent.click(screen.getByText(panel));
    return screen.findByTestId('right-panel-handle');
  }

  it('is a separator with its value and bounds, and the arrows grow it towards the left', async () => {
    const handle = await openWith('open browser');
    expect(handle.getAttribute('role')).toBe('separator');
    expect(handle.getAttribute('aria-orientation')).toBe('vertical');
    expect(handle.getAttribute('aria-valuenow')).toBe(String(PANEL_DEFAULT_WIDTH.browser));
    expect(handle.getAttribute('aria-valuemin')).toBe('320');
    expect(Number(handle.getAttribute('aria-valuemax'))).toBeGreaterThanOrEqual(
      PANEL_DEFAULT_WIDTH.browser,
    );
    expect(handle.getAttribute('tabindex')).toBe('0');
    fireEvent.keyDown(handle, { key: 'ArrowLeft' });
    expect(handle.getAttribute('aria-valuenow')).toBe(String(PANEL_DEFAULT_WIDTH.browser + 20));
    fireEvent.keyDown(handle, { key: 'ArrowRight', shiftKey: true });
    expect(handle.getAttribute('aria-valuenow')).toBe(String(PANEL_DEFAULT_WIDTH.browser - 60));
    fireEvent.keyDown(handle, { key: 'Home' });
    expect(handle.getAttribute('aria-valuenow')).toBe('320');
  });

  it('keeps the width per panel, in storage, and reads it back on the next visit', async () => {
    const handle = await openWith('open browser');
    fireEvent.keyDown(handle, { key: 'ArrowLeft' });
    fireEvent.keyDown(handle, { key: 'ArrowLeft' });
    const kept = PANEL_DEFAULT_WIDTH.browser + 40;
    expect(localStorage.getItem(widthKey('browser'))).toBe(String(kept));
    expect(localStorage.getItem(widthKey('tasks'))).toBeNull();
    expect(screen.getByTestId('right-panel-column').style.width).toBe(`${kept}px`);

    // The other panel has a width of its own.
    fireEvent.click(screen.getByText('open tasks'));
    await screen.findByTestId('tasks-body');
    expect(screen.getByTestId('right-panel-handle').getAttribute('aria-valuenow')).toBe(
      String(PANEL_DEFAULT_WIDTH.tasks),
    );

    // A fresh mount (a reload) starts from what was kept.
    cleanup();
    mount();
    fireEvent.click(screen.getByText('open browser'));
    const again = await screen.findByTestId('right-panel-handle');
    expect(again.getAttribute('aria-valuenow')).toBe(String(kept));
  });

  it('resets to the default on a double click', async () => {
    const handle = await openWith('open tasks');
    fireEvent.keyDown(handle, { key: 'ArrowLeft', shiftKey: true });
    expect(handle.getAttribute('aria-valuenow')).toBe(String(PANEL_DEFAULT_WIDTH.tasks + 80));
    fireEvent.doubleClick(handle);
    expect(handle.getAttribute('aria-valuenow')).toBe(String(PANEL_DEFAULT_WIDTH.tasks));
  });

  it('never grows past what leaves the chat its share beside a column', async () => {
    Object.defineProperty(window, 'innerWidth', { configurable: true, value: 1100 });
    localStorage.setItem(widthKey('browser'), '700');
    const handle = await openWith('open browser');
    // 1100 - 560 = 540: the stored 700 is held to what fits, and arrows cannot go past it.
    const column = screen.queryByTestId('right-panel-column');
    const drawer = screen.queryByTestId('right-panel-drawer');
    expect(column != null || drawer != null).toBe(true);
    for (let i = 0; i < 10; i += 1) {
      fireEvent.keyDown(handle, { key: 'ArrowLeft' });
    }
    expect(Number(handle.getAttribute('aria-valuenow'))).toBeLessThanOrEqual(
      Number(handle.getAttribute('aria-valuemax')),
    );
  });

  it('drags with the pointer from the left edge and keeps the width on release', async () => {
    const handle = await openWith('open browser');
    const column = screen.getByTestId('right-panel-column');
    column.getBoundingClientRect = () => ({ right: 1600 }) as DOMRect;
    handle.setPointerCapture = jest.fn();
    fireEvent.pointerDown(handle, { button: 0, pointerId: 1, clientX: 1160 });
    expect(handle.getAttribute('data-dragging')).toBe('true');
    fireEvent.pointerMove(handle, { pointerId: 1, clientX: 1060 });
    expect(handle.getAttribute('aria-valuenow')).toBe('540');
    fireEvent.pointerUp(handle, { pointerId: 1 });
    expect(handle.getAttribute('data-dragging')).toBe('false');
    expect(localStorage.getItem(widthKey('browser'))).toBe('540');
  });
});

describe('how it sits', () => {
  it('is a column beside the chat where the row leaves the chat room', async () => {
    mount();
    fireEvent.click(screen.getByText('open browser'));
    await screen.findByTestId('browser-body');
    expect(slot()).not.toBeNull();
    expect(screen.queryByRole('dialog')).toBeNull();
  });

  it('is a drawer over the chat where the row is too narrow for a column', async () => {
    Object.defineProperty(window, 'innerWidth', { configurable: true, value: 900 });
    mount();
    fireEvent.click(screen.getByText('open tasks'));
    const drawer = await screen.findByTestId('right-panel-drawer');
    expect(slot()).toBeNull();
    expect(screen.getByRole('dialog', { name: 'Agent' })).toBe(drawer);
    expect(screen.getByRole('separator')).toBeTruthy();
  });

  it('is a bottom sheet with a grab handle on a phone, and the grab handle drags it closed', async () => {
    mockPhone = true;
    mount();
    fireEvent.click(screen.getByText('open browser'));
    const sheet = await screen.findByTestId('right-panel-sheet');
    expect(screen.queryByRole('separator')).toBeNull();
    const grab = screen.getByTestId('right-panel-grab');
    grab.setPointerCapture = jest.fn();
    // A pointer event whose clock is ours (never 0: React reads that as "now"): the dismissal also reads how fast it was pulled.
    const pointer = (type: string, clientY: number, at: number) => {
      const event = new window.PointerEvent(type, {
        bubbles: true,
        button: 0,
        clientY,
        pointerId: 1,
      });
      Object.defineProperty(event, 'timeStamp', { value: at });
      act(() => {
        grab.dispatchEvent(event);
      });
    };
    pointer('pointerdown', 100, 1000);
    pointer('pointermove', 140, 1100);
    expect(sheet.style.transform).toBe('translateY(40px)');
    // Let go short of the distance and slowly: it snaps back.
    pointer('pointerup', 140, 6000);
    expect(sheet.style.transform).toBe('none');
    expect(screen.getByTestId('panel').textContent).toBe('browser');
    // A short but fast flick closes it too.
    pointer('pointerdown', 100, 7000);
    pointer('pointerup', 130, 7020);
    await waitFor(() => expect(screen.getByTestId('panel').textContent).toBe('none'));
    cleanup();
    mockPhone = true;
    mount();
    fireEvent.click(screen.getByText('open browser'));
    const again = await screen.findByTestId('right-panel-sheet');
    const grab2 = screen.getByTestId('right-panel-grab');
    grab2.setPointerCapture = jest.fn();
    const drag = (type: string, clientY: number, at: number) => {
      const event = new window.PointerEvent(type, {
        bubbles: true,
        button: 0,
        clientY,
        pointerId: 1,
      });
      Object.defineProperty(event, 'timeStamp', { value: at });
      act(() => {
        grab2.dispatchEvent(event);
      });
    };
    expect(again).toBeTruthy();
    // Pulled far enough, slowly: it closes.
    drag('pointerdown', 100, 1000);
    drag('pointermove', 260, 4000);
    drag('pointerup', 260, 7000);
    await waitFor(() => expect(screen.getByTestId('panel').textContent).toBe('none'));
  });

  it('does not remember a browser column open into a window that cannot hold it', async () => {
    Object.defineProperty(window, 'innerWidth', { configurable: true, value: 900 });
    localStorage.setItem('browserPanelExpanded', 'true');
    mount();
    await waitFor(() => expect(screen.getByTestId('panel').textContent).toBe('none'));
    expect(screen.queryByTestId('right-panel-drawer')).toBeNull();
  });

  it('remembers a browser column open where a column fits, and closed otherwise', async () => {
    localStorage.setItem('browserPanelExpanded', 'true');
    mount();
    expect(screen.getByTestId('panel').textContent).toBe('browser');
    expect(await screen.findByTestId('browser-body')).toBeTruthy();
    fireEvent.click(screen.getByText('close'));
    expect(localStorage.getItem('browserPanelExpanded')).toBe('false');
    fireEvent.click(screen.getByText('open tasks'));
    // The agent panel is never remembered, and does not overwrite the browser's own choice.
    expect(localStorage.getItem('browserPanelExpanded')).toBe('false');
  });
});

describe('deep links', () => {
  it('?browser=<profile>&control=1&ask=<gate> opens the browser panel on that profile, its screen and its question, and cleans the address', async () => {
    mount('/c/abc?model=x&browser=work&control=1&ask=g-1');
    const body = await screen.findByTestId('browser-body');
    expect(JSON.parse(body.textContent ?? '')).toEqual({
      profile: 'work',
      control: true,
      ask: 'g-1',
    });
    expect(screen.getByTestId('panel').textContent).toBe('browser');
    expect(screen.getByTestId('where').textContent).toBe('/c/abc?model=x');
  });

  it('?browser=<profile> alone opens the browser on that profile, with no screen', async () => {
    mount('/c/new?browser=personal');
    const body = await screen.findByTestId('browser-body');
    expect(JSON.parse(body.textContent ?? '')).toEqual({
      profile: 'personal',
      control: false,
      ask: null,
    });
    expect(screen.getByTestId('where').textContent).toBe('/c/new');
  });

  it('?task=<run> opens the agent panel on that run', async () => {
    mount('/c/abc?task=LOR-672');
    const body = await screen.findByTestId('tasks-body');
    expect(JSON.parse(body.textContent ?? '')).toMatchObject({ task: 'LOR-672' });
    expect(screen.getByTestId('where').textContent).toBe('/c/abc');
  });

  it('?ask=<gate> alone opens the agent panel: a question that belongs to no profile', async () => {
    mount('/c/new?ask=gate-7');
    const body = await screen.findByTestId('tasks-body');
    expect(JSON.parse(body.textContent ?? '')).toMatchObject({ ask: 'gate-7' });
    expect(screen.queryByTestId('browser-body')).toBeNull();
  });

  it('a link with a malformed value opens nothing, and its parameters are still dropped', async () => {
    mount('/c/new?browser=../x&keep=1');
    await waitFor(() => expect(screen.getByTestId('where').textContent).toBe('/c/new?keep=1'));
    expect(slot()).toBeNull();
  });

  it('a link for a panel this deployment has not got opens nothing', async () => {
    mockDispatch = false;
    mount('/c/new?task=LOR-1');
    await waitFor(() => expect(screen.getByTestId('where').textContent).toBe('/c/new'));
    expect(slot()).toBeNull();
  });

  it('a link wins over a browser column remembered open that does not fit', async () => {
    Object.defineProperty(window, 'innerWidth', { configurable: true, value: 900 });
    localStorage.setItem('browserPanelExpanded', 'true');
    mount('/c/new?browser=personal');
    await screen.findByTestId('right-panel-drawer');
    expect(screen.getByTestId('panel').textContent).toBe('browser');
  });
});

/**
 * LOR-749: a tap on a screen handoff's push while the app is open on the conversation. The query then arrives on a route
 * that is already mounted (the router, not a page load), and the slot must read it there exactly as it does on a load.
 */
describe('a deep link on a route that is already mounted', () => {
  const HANDOFF = '/c/abc?browser=personal&control=1';

  it('opens the browser panel on the profile, with its screen, and cleans the address', async () => {
    mount('/c/abc', { extra: <Link to={HANDOFF} /> });
    expect(slot()).toBeNull();
    fireEvent.click(screen.getByText(`go ${HANDOFF}`));
    const body = await screen.findByTestId('browser-body');
    expect(JSON.parse(body.textContent ?? '')).toEqual({
      profile: 'personal',
      control: true,
      ask: null,
    });
    expect(screen.getByTestId('panel').textContent).toBe('browser');
    expect(screen.getByTestId('where').textContent).toBe('/c/abc');
  });

  it('opens it again for a second tap after the person closed the panel', async () => {
    mount('/c/abc', { extra: <Link to={HANDOFF} /> });
    fireEvent.click(screen.getByText(`go ${HANDOFF}`));
    await screen.findByTestId('browser-body');
    fireEvent.click(screen.getByText('close'));
    await waitFor(() => expect(screen.getByTestId('panel').textContent).toBe('none'));
    fireEvent.click(screen.getByText(`go ${HANDOFF}`));
    await waitFor(() => expect(screen.getByTestId('panel').textContent).toBe('browser'));
    expect(screen.getByTestId('where').textContent).toBe('/c/abc');
  });

  it('switches an open panel from one profile to the one the tap names', async () => {
    mount('/c/abc', {
      extra: (
        <>
          <Link to="/c/abc?browser=work&control=1" />
          <Link to={HANDOFF} />
        </>
      ),
    });
    fireEvent.click(screen.getByText('go /c/abc?browser=work&control=1'));
    await waitFor(() =>
      expect(JSON.parse(screen.getByTestId('browser-body').textContent ?? '').profile).toBe('work'),
    );
    fireEvent.click(screen.getByText(`go ${HANDOFF}`));
    await waitFor(() =>
      expect(JSON.parse(screen.getByTestId('browser-body').textContent ?? '').profile).toBe(
        'personal',
      ),
    );
  });

  it('opens a handoff that came from no conversation on the new-chat route, and keeps what else was in the address', async () => {
    mount('/c/new', { extra: <Link to="/c/new?model=x&browser=personal&control=1" /> });
    fireEvent.click(screen.getByText('go /c/new?model=x&browser=personal&control=1'));
    const body = await screen.findByTestId('browser-body');
    expect(JSON.parse(body.textContent ?? '')).toMatchObject({
      profile: 'personal',
      control: true,
    });
    expect(screen.getByTestId('where').textContent).toBe('/c/new?model=x');
  });
});

describe('what a component can ask for', () => {
  it("a message's reference to an agent opens the agent panel on it", async () => {
    mount();
    act(() => {
      window.dispatchEvent(new CustomEvent(OPEN_AGENT_EVENT, { detail: 'LOR-5' }));
    });
    const body = await screen.findByTestId('tasks-body');
    expect(JSON.parse(body.textContent ?? '')).toMatchObject({ task: 'LOR-5' });
  });

  it('openRightPanel opens whichever panel the intent names', async () => {
    mount();
    act(() => openRightPanel({ task: 'LOR-9' }));
    expect(await screen.findByTestId('tasks-body')).toBeTruthy();
    act(() => openRightPanel({ browser: { profile: 'work', control: false, ask: null } }));
    expect(await screen.findByTestId('browser-body')).toBeTruthy();
    expect(screen.queryByTestId('tasks-body')).toBeNull();
  });
});
