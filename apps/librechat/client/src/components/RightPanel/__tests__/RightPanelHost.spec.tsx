/* eslint-disable i18next/no-literal-string */
import React from 'react';
import { MemoryRouter, useLocation, useNavigate } from 'react-router-dom';
import { RecoilRoot, useRecoilState, useRecoilValue } from 'recoil';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { BrowserLiveContext } from '~/components/Chat/BrowserPanel/BrowserLiveContext';
import type { BrowserLiveValue } from '~/components/Chat/BrowserPanel/BrowserLiveContext';
import GuideSources from '~/components/Guide/GuideSources';
import store from '~/store';
import { RightPanelProvider } from '../RightPanelContext';
import RightPanelHost from '../RightPanelHost';
import { openRightPanel } from '../rightPanelBus';
import { PANEL_DEFAULT_WIDTH, widthKey } from '../rightPanelModel';

jest.mock('~/hooks', () => {
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const en = require('~/locales/en/translation.json') as Record<string, string>;
  return { useLocalize: () => (key: string) => en[key] ?? key };
});

let mockPhone = false;
let mockReduced = true;
jest.mock('@librechat/client', () => ({
  useFocusTrap: jest.requireActual('@librechat/client').useFocusTrap,
  useMediaQuery: (query: string) => (query.includes('reduced-motion') ? mockReduced : mockPhone),
}));

const mockBrowserBody = jest.fn();
jest.mock('~/components/Chat/BrowserPanel/BrowserPanelBody', () => ({
  __esModule: true,
  default: (props: { intent?: unknown }) => {
    mockBrowserBody(props);
    return <div data-testid="browser-body">{JSON.stringify(props.intent ?? null)}</div>;
  },
}));

const mockAskFocus = jest.fn();
jest.mock('~/components/Chat/Asks/QuestionsPanel', () => ({
  __esModule: true,
  default: () => {
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const { useRecoilValue: read } = require('recoil');
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    mockAskFocus(read(require('~/store').default.askFocus));
    return <div data-testid="questions-body" />;
  },
}));

jest.mock('~/components/Guide/GuidePanel', () => ({
  __esModule: true,
  default: () => <div data-testid="guide-body" />,
}));
jest.mock('~/components/Guide/api', () => ({
  useGuide: () => ({
    data: {
      pages: [
        { id: 'use/memory', title: 'Memory' },
        { id: 'use/files', title: 'Files' },
      ],
    },
  }),
}));

const readOf = (page: string) =>
  [
    {
      type: 'tool_call',
      tool_call: {
        name: 'read_file',
        args: JSON.stringify({ path: `skills/how-vera-works/references/en-${page}.md` }),
        output: 'File: a.md\n\n1 | # Page',
      },
    },
  ] as never;

const live = { state: null } as unknown as BrowserLiveValue;

function Where() {
  const location = useLocation();
  return <output data-testid="where">{`${location.pathname}${location.search}`}</output>;
}
function Panel() {
  const [panel, setPanel] = useRecoilState(store.rightPanel);
  const intent = useRecoilValue(store.rightPanelIntent);
  const listOpen = useRecoilValue(store.sidebarShown);
  return (
    <>
      <output data-testid="list">{listOpen ? 'open' : 'folded'}</output>
      <output data-testid="panel">{panel ?? 'none'}</output>
      <output data-testid="intent">{intent == null ? 'none' : 'set'}</output>
      <button onClick={() => setPanel('browser')}>open browser</button>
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
  {
    browser = true,
    extra = null,
    subagent,
    onCloseSubagent,
    newChat = false,
  }: {
    newChat?: boolean;
    browser?: boolean;
    extra?: React.ReactNode;
    subagent?: React.ReactNode;
    onCloseSubagent?: () => void;
  } = {},
) {
  return render(
    <RecoilRoot>
      <MemoryRouter initialEntries={[entry]}>
        <RightPanelProvider>
          <BrowserLiveContext.Provider value={browser ? live : null}>
            <Panel />
            <Where />
            {extra}
            <RightPanelHost
              newChat={newChat}
              subagent={subagent}
              onCloseSubagent={onCloseSubagent}
            />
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
  mockBrowserBody.mockClear();
  mockAskFocus.mockClear();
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

  it('closes with its button, and with Escape from inside it', async () => {
    mount();
    fireEvent.click(screen.getByText('open browser'));
    await screen.findByTestId('browser-body');
    fireEvent.click(screen.getByRole('button', { name: 'Close the browser panel' }));
    await waitFor(() => expect(slot()).toBeNull());
    expect(screen.getByTestId('panel').textContent).toBe('none');

    fireEvent.click(screen.getByText('open browser'));
    const body = await screen.findByTestId('browser-body');
    fireEvent.keyDown(body, { key: 'Escape' });
    await waitFor(() => expect(slot()).toBeNull());
  });

  it('gives the focus back to the row of the guide pressed last', async () => {
    mount('/c/new', {
      extra: (
        <>
          <GuideSources content={readOf('memory')} writing={false} />
          <GuideSources content={readOf('files')} writing={false} />
        </>
      ),
    });
    const [first, second] = screen.getAllByTestId('guide-source');
    for (const row of [first, second]) {
      row.focus();
      fireEvent.click(row);
      await screen.findByTestId('guide-body');
    }
    second.blur();
    fireEvent.keyDown(screen.getByTestId('guide-body'), { key: 'Escape' });
    await waitFor(() => expect(slot()).toBeNull());
    expect(document.activeElement).toBe(second);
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
    mount('/c/new', { browser: false });
    fireEvent.click(screen.getByText('open browser'));
    expect(slot()).toBeNull();
  });
});

describe('the resize handle and the width kept', () => {
  async function openWith(panel: 'open browser') {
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

  it('keeps the width in storage, and reads it back on the next visit', async () => {
    const handle = await openWith('open browser');
    fireEvent.keyDown(handle, { key: 'ArrowLeft' });
    fireEvent.keyDown(handle, { key: 'ArrowLeft' });
    const kept = PANEL_DEFAULT_WIDTH.browser + 40;
    expect(localStorage.getItem(widthKey('browser'))).toBe(String(kept));
    expect(screen.getByTestId('right-panel-column').style.width).toBe(`${kept}px`);

    // A fresh mount (a reload) starts from what was kept.
    cleanup();
    mount();
    fireEvent.click(screen.getByText('open browser'));
    const again = await screen.findByTestId('right-panel-handle');
    expect(again.getAttribute('aria-valuenow')).toBe(String(kept));
  });

  it('resets to the default on a double click', async () => {
    const handle = await openWith('open browser');
    fireEvent.keyDown(handle, { key: 'ArrowLeft', shiftKey: true });
    expect(handle.getAttribute('aria-valuenow')).toBe(String(PANEL_DEFAULT_WIDTH.browser + 80));
    fireEvent.doubleClick(handle);
    expect(handle.getAttribute('aria-valuenow')).toBe(String(PANEL_DEFAULT_WIDTH.browser));
  });

  it('never grows past what leaves the chat its share beside a column', async () => {
    Object.defineProperty(window, 'innerWidth', { configurable: true, value: 1100 });
    localStorage.setItem(widthKey('browser'), '700');
    const handle = await openWith('open browser');
    // 1100 - 360 = 740, past the panel's own 720: the stored 700 is held to what fits, and arrows cannot go past it.
    expect(screen.getByTestId('right-panel-column')).toBeTruthy();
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

  it('stays a column on a narrow desktop, folding the open conversation list to make room', async () => {
    Object.defineProperty(window, 'innerWidth', { configurable: true, value: 600 });
    mount();
    fireEvent.click(screen.getByText('open browser'));
    await screen.findByTestId('browser-body');
    expect(slot()).not.toBeNull();
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(screen.getByTestId('list').textContent).toBe('folded');
    fireEvent.click(screen.getByRole('button', { name: 'Close the browser panel' }));
    await waitFor(() => expect(screen.getByTestId('list').textContent).toBe('open'));
  });

  it('never writes the folded list to the saved preference, and opens it again when the page is left', async () => {
    Object.defineProperty(window, 'innerWidth', { configurable: true, value: 600 });
    localStorage.setItem('unifiedSidebarExpanded', 'true');
    const view = mount();
    fireEvent.click(screen.getByText('open browser'));
    await screen.findByTestId('browser-body');
    expect(screen.getByTestId('list').textContent).toBe('folded');
    expect(localStorage.getItem('unifiedSidebarExpanded')).toBe('true');
    view.unmount();
    expect(localStorage.getItem('unifiedSidebarExpanded')).toBe('true');
  });

  it('shows the list as the person left it after a reload with no panel open', () => {
    Object.defineProperty(window, 'innerWidth', { configurable: true, value: 600 });
    localStorage.setItem('unifiedSidebarExpanded', 'true');
    mount();
    expect(screen.getByTestId('list').textContent).toBe('open');
  });

  it('holds a subagent thread in the same slot, and opening the browser closes it', async () => {
    const onCloseSubagent = jest.fn();
    mount('/c/new', { subagent: <div data-testid="thread" />, onCloseSubagent });
    expect(await screen.findByTestId('thread')).toBeTruthy();
    expect(slot()?.getAttribute('data-panel')).toBe('subagent');
    fireEvent.click(screen.getByText('open browser'));
    expect(onCloseSubagent).toHaveBeenCalled();
  });

  const openSheet = async () => {
    mockPhone = true;
    Object.defineProperty(window, 'innerHeight', { configurable: true, value: 800 });
    mount();
    fireEvent.click(screen.getByText('open browser'));
    const sheet = await screen.findByTestId('right-panel-sheet');
    const grab = screen.getByTestId('right-panel-grab');
    grab.setPointerCapture = jest.fn();
    /* A pointer event whose clock is ours (never 0: React reads that as "now"): a flick is told from its speed. */
    const drag = (from: number, to: number, ms: number) => {
      for (const [type, clientY, at] of [
        ['pointerdown', from, 1000],
        ['pointermove', to, 1000 + ms],
        ['pointerup', to, 1000 + ms],
      ] as const) {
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
      }
    };
    return { sheet, grab, drag };
  };

  it('is a sheet on a phone that moves between three heights, live over the chat at half', async () => {
    const { sheet, grab, drag } = await openSheet();
    expect(screen.queryByRole('separator')).toBeNull();
    expect(sheet.getAttribute('data-height')).toBe('tall');
    expect(sheet.getAttribute('aria-modal')).toBe('true');

    drag(200, 440, 3000);
    expect(sheet.getAttribute('data-height')).toBe('half');
    expect(sheet.getAttribute('aria-modal')).toBeNull();
    expect(screen.queryByTestId('right-panel-overlay')).toBeNull();
    expect(document.documentElement.style.getPropertyValue('--panel-sheet-inset')).toBe('50dvh');

    grab.focus();
    fireEvent.keyDown(grab, { key: 'ArrowUp' });
    expect(document.activeElement).toBe(grab);
    fireEvent.keyDown(grab, { key: 'ArrowUp' });
    expect(sheet.getAttribute('data-height')).toBe('full');
    expect(grab.getAttribute('aria-valuetext')).toBe('Full height');
    expect(document.documentElement.style.getPropertyValue('--panel-sheet-inset')).toBe('');
  });

  it('holds the focus from the first render with reduced motion', async () => {
    mockReduced = true;
    const { sheet } = await openSheet();
    const outside = document.body.appendChild(document.createElement('button'));
    const focusable = sheet.querySelectorAll<HTMLElement>('button, [tabindex="0"]');
    focusable[focusable.length - 1].focus();
    fireEvent.keyDown(focusable[focusable.length - 1], { key: 'Tab' });
    expect(document.activeElement).toBe(focusable[0]);
    outside.remove();
  });

  it('stays aside while the composer is in use and comes back when the keyboard goes', async () => {
    const keyboard = Object.assign(new EventTarget(), { height: 800 });
    Object.defineProperty(window, 'visualViewport', { configurable: true, value: keyboard });
    const matchMedia = window.matchMedia;
    window.matchMedia = () => ({ matches: true }) as MediaQueryList;
    const resize = (height: number) =>
      act(() => {
        keyboard.height = height;
        keyboard.dispatchEvent(new Event('resize'));
      });
    const form = document.body.appendChild(document.createElement('form'));
    const field = form.appendChild(document.createElement('textarea'));
    const send = form.appendChild(document.createElement('button'));
    const { sheet, grab } = await openSheet();
    fireEvent.keyDown(grab, { key: 'Home' });
    const aside = () => sheet.style.visibility === 'hidden';

    act(() => field.focus());
    resize(450);
    expect(aside()).toBe(true);
    act(() => send.focus());
    expect(aside()).toBe(true);
    act(() => field.focus());
    /* The back gesture: the keyboard goes, the field keeps the focus. */
    resize(800);
    expect(document.activeElement).toBe(field);
    expect(aside()).toBe(false);
    resize(450);
    expect(aside()).toBe(true);

    form.remove();
    window.matchMedia = matchMedia;
  });

  it('is modal at half while a browser is under the person’s control', async () => {
    const { sheet, grab } = await openSheet();
    fireEvent.keyDown(grab, { key: 'Home' });
    expect(sheet.getAttribute('aria-modal')).toBeNull();
    const screenView = document.createElement('div');
    screenView.setAttribute('data-screen-view', '');
    act(() => {
      sheet.appendChild(screenView);
    });
    await waitFor(() => expect(sheet.getAttribute('aria-modal')).toBe('true'));
    screenView.remove();
  });

  it('closes on a drag below half, and a flick moves one step', async () => {
    const { sheet, drag } = await openSheet();
    drag(200, 260, 40);
    expect(sheet.getAttribute('data-height')).toBe('half');
    drag(400, 560, 4000);
    await waitFor(() => expect(screen.getByTestId('panel').textContent).toBe('none'));
  });

  it('does not raise a remembered browser column as a sheet on a phone', async () => {
    mockPhone = true;
    localStorage.setItem('browserPanelExpanded', 'true');
    mount();
    await waitFor(() => expect(screen.getByTestId('panel').textContent).toBe('none'));
    expect(screen.queryByTestId('right-panel-sheet')).toBeNull();
  });

  it('remembers a browser column open where a column fits, and closed otherwise', async () => {
    localStorage.setItem('browserPanelExpanded', 'true');
    mount();
    expect(screen.getByTestId('panel').textContent).toBe('browser');
    expect(await screen.findByTestId('browser-body')).toBeTruthy();
    fireEvent.click(screen.getByText('close'));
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

  it('?ask=<gate> in a chat that has begun opens the questions on that one, with no browser needed, and cleans the address', async () => {
    mount('/c/abc?ask=gate-7&keep=1', { browser: false });
    await screen.findByTestId('questions-body');
    expect(mockAskFocus).toHaveBeenLastCalledWith('gate-7');
    expect(screen.getByTestId('where').textContent).toBe('/c/abc?keep=1');
  });

  it('opens the questions of a chat started at /c/new, where the router still says new', async () => {
    mount('/c/new?ask=gate-7', { newChat: false });
    await screen.findByTestId('questions-body');
    expect(mockAskFocus).toHaveBeenLastCalledWith('gate-7');
    expect(screen.getByTestId('panel').textContent).toBe('questions');
  });

  it('?ask=<gate> on the new chat screen opens no panel: the screen itself shows the question', async () => {
    mount('/c/new?ask=gate-7', { newChat: true });
    await waitFor(() => expect(screen.getByTestId('where').textContent).toBe('/c/new'));
    expect(slot()).toBeNull();
    expect(screen.getByTestId('panel').textContent).toBe('none');
  });

  it('a link with a malformed value opens nothing, and its parameters are still dropped', async () => {
    mount('/c/new?browser=../x&keep=1');
    await waitFor(() => expect(screen.getByTestId('where').textContent).toBe('/c/new?keep=1'));
    expect(slot()).toBeNull();
  });

  it('a link for a browser this deployment has not got opens nothing', async () => {
    mount('/c/new?browser=personal', { browser: false });
    await waitFor(() => expect(screen.getByTestId('where').textContent).toBe('/c/new'));
    expect(slot()).toBeNull();
  });
});

/**
 * A tap on a screen handoff's push while the app is open on the conversation. The query then arrives on a route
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
  it('openRightPanel opens the browser panel on the profile the intent names', async () => {
    mount();
    act(() => openRightPanel({ browser: { profile: 'work', control: false, ask: null } }));
    const body = await screen.findByTestId('browser-body');
    expect(JSON.parse(body.textContent ?? '')).toMatchObject({ profile: 'work' });
  });
});
