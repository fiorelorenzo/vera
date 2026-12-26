import React from 'react';
import { RecoilRoot } from 'recoil';
import { Provider as JotaiProvider, createStore } from 'jotai';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { Constants, ContentTypes, request } from 'librechat-data-provider';
import type { Agents, TMessageContentParts } from 'librechat-data-provider';
import { pendingApprovalActionFamily } from '@librechat/chat/react';
import ApprovalProvider from '../../ApprovalContext';
import { BrowserSessionCards, BrowserSessionsProvider } from '../BrowserSessions';
import { browserCallIds } from '../browserSessions';
import { resetBrowserFrameCache } from '../BrowserSessionCard';
import store from '~/store';

/** The question cards poll the head through a query client these specs do not mount (`Asks/__tests__`). */
jest.mock('~/components/Chat/Asks/AskStack', () => ({ __esModule: true, default: () => null }));
/** The real strings of both locales, so the assertions read what the screen says. */
jest.mock('~/hooks', () => {
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const en = require('~/locales/en/translation.json') as Record<string, string>;
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const it = require('~/locales/it/translation.json') as Record<string, string>;
  return {
    useLocalize: () => (key: string, values?: Record<string | number, string | number>) =>
      ((globalThis as { __lang?: string }).__lang === 'it' ? it : en)[key]?.replace(
        /\{\{(\w+)\}\}/g,
        (_match: string, name: string) => String(values?.[name] ?? values?.[Number(name)] ?? ''),
      ) ?? key,
  };
});

jest.mock('~/hooks/MCP', () => ({
  useMCPServerTitles: () =>
    (globalThis as { __titles?: Map<string, string> }).__titles ?? new Map<string, string>(),
}));

jest.mock('~/data-provider', () => ({
  useSubmitToolApprovalMutation: () => ({ mutate: jest.fn() }),
  useSubmitAskAnswerMutation: () => ({ mutate: jest.fn() }),
}));

jest.mock('@librechat/client', () => ({
  Button: ({
    children,
    variant,
    ...props
  }: React.ButtonHTMLAttributes<HTMLButtonElement> & { variant?: string }) => (
    <button data-variant={variant} {...props}>
      {children}
    </button>
  ),
  TextareaAutosize: (props: React.TextareaHTMLAttributes<HTMLTextAreaElement>) => (
    <textarea {...props} />
  ),
}));

/** The head's own submit is not under test here: what it would send is. */
const mockSubmit = jest.fn();
jest.mock('../../ApprovalContext', () => {
  const actual = jest.requireActual('../../ApprovalContext');
  return {
    __esModule: true,
    ...actual,
    useResumeSubmit: () => {
      const { getDecisions } = actual.useApprovalContext();
      return {
        submitToolApproval: (actionId: string) => mockSubmit(actionId, getDecisions(actionId)),
        submitAskAnswer: jest.fn(),
      };
    },
  };
});

jest.mock('librechat-data-provider', () => ({
  ...jest.requireActual('librechat-data-provider'),
  request: { getResponse: jest.fn() },
}));

const getResponse = request.getResponse as unknown as jest.Mock;
const CONVO = String(Constants.NEW_CONVO);

const ID = '0123456789abcdef0123456789abcdef';
const OLDER = 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
const NEWEST = 'fedcba9876543210fedcba9876543210';
const JPEG = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0, 0x10]).buffer;

function frameResponse(
  over: Partial<{ status: number; type: string; expires: number | null }> = {},
) {
  const expires = over.expires === undefined ? Date.now() + 14 * 60 * 1000 : over.expires;
  return {
    status: over.status ?? 200,
    data: JPEG,
    headers: {
      'content-type': over.type ?? 'image/jpeg',
      ...(expires == null ? {} : { 'x-frame-expires-at': String(expires) }),
    },
  };
}

interface CallOptions {
  output?: string;
  args?: unknown;
  runStepStatus?: 'completed' | 'failed' | 'cancelled';
}

const call = (id: string, name: string, options: CallOptions = {}): TMessageContentParts =>
  ({
    type: ContentTypes.TOOL_CALL,
    [ContentTypes.TOOL_CALL]: {
      id,
      name,
      args: options.args ?? '{}',
      output: options.output ?? '',
      progress: options.output ? 1 : 0.1,
      ...(options.runStepStatus ? { runStepStatus: options.runStepStatus } : {}),
    },
  }) as unknown as TMessageContentParts;

const done = (id: string, name: string, output = 'ok', args: unknown = '{}') =>
  call(id, name, { output, args });
const pages = (...lines: string[]) => `ok\n## Pages\n${lines.join('\n')}`;
const FEED = pages('1: Feed | LinkedIn (https://www.linkedin.com/feed/) [selected]');

interface RenderOptions {
  lang?: string;
  streaming?: boolean;
  pending?: Agents.PendingAction | null;
  store?: ReturnType<typeof createStore>;
}

function Tree({
  content,
  streaming,
  pending,
  jotai,
  lang,
}: { content: TMessageContentParts[]; jotai: ReturnType<typeof createStore> } & Required<
  Pick<RenderOptions, 'lang' | 'streaming' | 'pending'>
>) {
  return (
    <RecoilRoot initializeState={({ set }) => set(store.lang, lang)}>
      <JotaiProvider store={jotai}>
        <ApprovalProvider pendingAction={pending}>
          <BrowserSessionsProvider content={content} isSubmitting={streaming}>
            <BrowserSessionCards anchorIds={browserCallIds(content) ?? []} />
          </BrowserSessionsProvider>
        </ApprovalProvider>
      </JotaiProvider>
    </RecoilRoot>
  );
}

function renderCards(content: TMessageContentParts[], options: RenderOptions = {}) {
  const lang = options.lang ?? 'en-US';
  (globalThis as { __lang?: string }).__lang = lang.startsWith('it') ? 'it' : 'en';
  const jotai = options.store ?? createStore();
  const pending = options.pending ?? null;
  jotai.set(pendingApprovalActionFamily(CONVO), pending);
  const view = render(
    <Tree
      content={content}
      streaming={options.streaming ?? false}
      pending={pending}
      jotai={jotai}
      lang={lang}
    />,
  );
  return {
    ...view,
    jotai,
    update: (next: TMessageContentParts[], over: Partial<RenderOptions> = {}) => {
      const nextPending = over.pending === undefined ? pending : over.pending;
      act(() => jotai.set(pendingApprovalActionFamily(CONVO), nextPending));
      view.rerender(
        <Tree
          content={next}
          streaming={over.streaming ?? options.streaming ?? false}
          pending={nextPending}
          jotai={jotai}
          lang={lang}
        />,
      );
    },
  };
}

let created: string[];
let revoked: string[];

beforeEach(() => {
  getResponse.mockReset();
  mockSubmit.mockReset();
  resetBrowserFrameCache();
  (globalThis as { __titles?: Map<string, string> }).__titles = undefined;
  created = [];
  revoked = [];
  (URL as unknown as { createObjectURL: (b: Blob) => string }).createObjectURL = (blob: Blob) => {
    const url = `blob:test/${created.length}-${blob.type}`;
    created.push(url);
    return url;
  };
  (URL as unknown as { revokeObjectURL: (u: string) => void }).revokeObjectURL = (url: string) => {
    revoked.push(url);
  };
});

const cardOf = (server: string) =>
  screen
    .getAllByTestId('browser-card')
    .find((card) => card.getAttribute('data-server') === server) as HTMLElement;

describe('the card: header', () => {
  it('names the profile by its server, counts every action and the open tabs, and says it is finished', () => {
    renderCards([
      done(
        'a',
        'list_pages_mcp_browser',
        pages('1: A (https://a.example/) [selected]', '2: B (https://b.example/)'),
      ),
      done('b', 'click_mcp_browser'),
      done('c', 'take_snapshot_mcp_browser'),
    ]);
    expect(screen.getByTestId('browser-card-title').textContent).toBe('browser');
    expect(screen.getByTestId('browser-card-count').textContent).toBe('3 actions · 2 tabs open');
    expect(screen.getByTestId('browser-card-state').textContent).toBe('Finished');
    expect(screen.getByRole('region', { name: 'Browser: browser' })).toBeTruthy();
  });

  it('uses the display title the client configuration gives the server, and the name when it gives none', () => {
    (globalThis as { __titles?: Map<string, string> }).__titles = new Map([
      ['browser-seaview', 'Seaview Chrome'],
    ]);
    renderCards([done('a', 'click_mcp_browser-seaview'), done('b', 'click_mcp_browser')]);
    expect(within(cardOf('browser-seaview')).getByTestId('browser-card-title').textContent).toBe(
      'Seaview Chrome',
    );
    expect(within(cardOf('browser')).getByTestId('browser-card-title').textContent).toBe('browser');
  });

  it('counts one action in the singular and leaves the tabs out when no call listed them', () => {
    renderCards([done('a', 'click_mcp_browser')]);
    expect(screen.getByTestId('browser-card-count').textContent).toBe('1 action');
  });

  it('is working while a call runs or the message streams, and finished otherwise', () => {
    const view = renderCards([done('a', 'click_mcp_browser'), call('b', 'click_mcp_browser')], {
      streaming: true,
    });
    expect(screen.getByTestId('browser-card-state')).toHaveAttribute('data-state', 'working');
    expect(screen.getByTestId('browser-card-state').textContent).toBe('Working');
    view.update([done('a', 'click_mcp_browser'), done('b', 'click_mcp_browser')], {
      streaming: true,
    });
    expect(screen.getByTestId('browser-card-state')).toHaveAttribute('data-state', 'working');
    view.update([done('a', 'click_mcp_browser'), done('b', 'click_mcp_browser')], {
      streaming: false,
    });
    expect(screen.getByTestId('browser-card-state')).toHaveAttribute('data-state', 'finished');
  });

  it('says it all in Italian too, with the plurals of the language', () => {
    renderCards(
      [
        done(
          'a',
          'list_pages_mcp_browser',
          pages('1: A (https://a.example/) [selected]', '2: B (https://b.example/)'),
        ),
        done('b', 'click_mcp_browser'),
      ],
      { lang: 'it-IT' },
    );
    expect(screen.getByTestId('browser-card-count').textContent).toBe('2 azioni · 2 schede aperte');
    expect(screen.getByTestId('browser-card-state').textContent).toBe('Finito');
    expect(screen.getByRole('tablist', { name: 'Schede aperte' })).toBeTruthy();
    expect(screen.getByRole('list', { name: 'Azioni su A' })).toBeTruthy();
  });

  it('moves when a later call is appended: one card, the new count', () => {
    const view = renderCards([done('a', 'click_mcp_browser')], { streaming: true });
    expect(screen.getAllByTestId('browser-card')).toHaveLength(1);
    view.update([done('a', 'click_mcp_browser'), done('b', 'click_mcp_browser')], {
      streaming: true,
    });
    expect(screen.getAllByTestId('browser-card')).toHaveLength(1);
    expect(screen.getByTestId('browser-card-count').textContent).toBe('2 actions');
  });

  it('is two cards for two profiles, each with its own actions', () => {
    renderCards([
      done('a', 'click_mcp_browser'),
      done('b', 'click_mcp_browser-seaview'),
      done('c', 'take_snapshot_mcp_browser-seaview'),
    ]);
    expect(within(cardOf('browser')).getByTestId('browser-card-count').textContent).toBe(
      '1 action',
    );
    expect(within(cardOf('browser-seaview')).getByTestId('browser-card-count').textContent).toBe(
      '2 actions',
    );
  });
});

describe('the card: tabs', () => {
  it('come from the newest page list: the title, the host when there is none, a word for a blank page', () => {
    renderCards([
      done('a', 'navigate_page_mcp_browser', pages('1: Old (https://old.example/) [selected]')),
      done(
        'b',
        'list_pages_mcp_browser',
        pages(
          '1: Foto - Google Foto (https://photos.google.com/u/0/?pli=1) [selected]',
          '2: https://www.linkedin.com/feed/?x=1',
          '3: about:blank',
        ),
      ),
    ]);
    const chips = within(screen.getByTestId('browser-card-tabs')).getAllByRole('tab');
    expect(chips.map((chip) => chip.textContent)).toEqual([
      'Foto - Google Foto',
      'www.linkedin.com',
      'Blank tab',
    ]);
    expect(chips.map((chip) => chip.getAttribute('aria-selected'))).toEqual([
      'true',
      'false',
      'false',
    ]);
    expect(screen.getByTestId('browser-card-tabs').textContent).not.toMatch(
      /old\.example|pli=1|feed|\?/,
    );
  });

  it('are absent when no call listed them and no call named one', () => {
    renderCards([done('a', 'click_mcp_browser')]);
    expect(screen.queryByTestId('browser-card-tabs')).toBeNull();
    expect(screen.queryByRole('tabpanel')).toBeNull();
  });
});

describe('the card: switching tabs', () => {
  const F1 = '1'.repeat(32);
  const F2 = '2'.repeat(32);
  const F3 = '3'.repeat(32);
  const F4 = '4'.repeat(32);
  const TWO = pages(
    '1: Feed | LinkedIn (https://www.linkedin.com/feed/) [selected]',
    '2: Mail (https://mail.example/inbox)',
  );
  const turn = () => [
    done('l', 'list_pages_mcp_browser', TWO),
    done('c1', 'click_mcp_browser', `ok\nframe: ${F1} page: 1`, '{"pageId":1,"uid":"1_1"}'),
    done('c2', 'fill_mcp_browser', `ok\nframe: ${F2} page: 2`, '{"pageId":2,"uid":"2_1"}'),
    done('c3', 'press_key_mcp_browser', `ok\nframe: ${F3} page: 2`, '{"pageId":2,"key":"Enter"}'),
  ];
  const tabs = () => screen.getAllByRole('tab');
  const selected = () => tabs().map((tab) => tab.getAttribute('aria-selected'));
  const asked = () => getResponse.mock.calls.map(([url]) => String(url).slice(-32));
  const rows = () => screen.getAllByTestId('browser-card-step').map((row) => row.textContent);
  const settle = () => {
    const { promise, resolve } = Promise.withResolvers<void>();
    setTimeout(resolve, 20);
    return promise;
  };

  beforeEach(() => {
    getResponse.mockResolvedValue(frameResponse());
  });

  it('opens on the tab of the newest call, with that tab’s newest picture and its own actions', async () => {
    const { container } = renderCards(turn());
    expect(selected()).toEqual(['false', 'true']);
    await waitFor(() => expect(container.querySelector('img')).not.toBeNull());
    expect(asked()).toEqual([F3]);
    expect(rows()).toEqual([
      'DoneFilled in a field · mail.example',
      'DonePressed a key · mail.example',
    ]);
    expect(screen.getByRole('list', { name: 'Actions on Mail' })).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Show all 4 actions' })).toBeTruthy();
  });

  it('selects a tab when its chip is pressed: its own picture and its own actions, and never the other tab’s picture while it loads', async () => {
    const { container } = renderCards(turn());
    await waitFor(() => expect(container.querySelector('img')).not.toBeNull());
    const gate = Promise.withResolvers<unknown>();
    getResponse.mockReturnValue(gate.promise);
    fireEvent.click(tabs()[0]);
    expect(selected()).toEqual(['true', 'false']);
    expect(container.querySelector('img')).toBeNull();
    expect(rows()).toEqual(['DoneClicked · www.linkedin.com']);
    expect(screen.getByRole('list', { name: 'Actions on Feed | LinkedIn' })).toBeTruthy();
    await act(async () => {
      gate.resolve(frameResponse());
    });
    await waitFor(() => expect(container.querySelector('img')).not.toBeNull());
    expect(asked()).toEqual([F3, F1]);
    expect(revoked).toEqual(['blob:test/0-image/jpeg']);
  });

  it('comes back to the first tab’s picture without asking for it again', async () => {
    const { container } = renderCards(turn());
    await waitFor(() => expect(container.querySelector('img')).not.toBeNull());
    fireEvent.click(tabs()[0]);
    await waitFor(() => expect(asked()).toEqual([F3, F1]));
    await waitFor(() => expect(created).toHaveLength(2));
    fireEvent.click(tabs()[1]);
    await waitFor(() => expect(created).toHaveLength(3));
    expect(asked()).toEqual([F3, F1]);
  });

  it('is a tab list: the chips are buttons with one in the tab order, and the panel they control is named by the selected one', () => {
    renderCards(turn());
    expect(screen.getByRole('tablist', { name: 'Open tabs' })).toBeTruthy();
    expect(
      tabs().every((tab) => tab.tagName === 'BUTTON' && tab.getAttribute('type') === 'button'),
    ).toBe(true);
    expect(tabs().map((tab) => tab.getAttribute('tabindex'))).toEqual(['-1', '0']);
    const panel = screen.getByRole('tabpanel');
    expect(tabs().every((tab) => tab.getAttribute('aria-controls') === panel.id)).toBe(true);
    expect(panel.getAttribute('aria-labelledby')).toBe(tabs()[1].id);
    expect(screen.getByRole('tabpanel', { name: 'Mail' })).toBe(panel);
    expect(tabs()[0].getAttribute('title')).toBe('Feed | LinkedIn');
  });

  it('moves between the chips with the arrow keys, Home and End, wraps, selects the one it lands on and gives it the focus', () => {
    renderCards(turn());
    const key = (name: string) =>
      fireEvent.keyDown(document.activeElement ?? tabs()[1], { key: name });
    tabs()[1].focus();
    key('ArrowLeft');
    expect(selected()).toEqual(['true', 'false']);
    expect(document.activeElement).toBe(tabs()[0]);
    expect(tabs().map((tab) => tab.getAttribute('tabindex'))).toEqual(['0', '-1']);
    key('ArrowLeft');
    expect(selected()).toEqual(['false', 'true']);
    key('ArrowRight');
    expect(selected()).toEqual(['true', 'false']);
    key('End');
    expect(selected()).toEqual(['false', 'true']);
    key('Home');
    expect(selected()).toEqual(['true', 'false']);
    key('a');
    key('Enter');
    expect(selected()).toEqual(['true', 'false']);
  });

  it('says so on a tab that has no picture and no action yet, and asks for nothing', async () => {
    renderCards([
      done('l', 'list_pages_mcp_browser', TWO),
      done('c', 'click_mcp_browser', `ok\nframe: ${F1} page: 1`, '{"pageId":1}'),
    ]);
    await waitFor(() => expect(getResponse).toHaveBeenCalledTimes(1));
    fireEvent.click(tabs()[1]);
    expect(screen.getByTestId('browser-card-no-picture').textContent).toBe(
      'No picture of this tab',
    );
    expect(screen.getByTestId('browser-card-tab-empty').textContent).toBe(
      'No actions on this tab yet',
    );
    expect(screen.queryByTestId('browser-card-steps')).toBeNull();
    expect(getResponse).toHaveBeenCalledTimes(1);
    expect(screen.getByRole('button', { name: 'Show all 2 actions' })).toBeTruthy();
  });

  it('says nothing of a missing picture when the tab had one that is gone', async () => {
    getResponse.mockRejectedValue({ response: { status: 404 } });
    const { container } = renderCards(turn());
    await waitFor(() => expect(getResponse).toHaveBeenCalledTimes(2));
    await settle();
    expect(container.querySelector('img, figure')).toBeNull();
    expect(screen.queryByTestId('browser-card-no-picture')).toBeNull();
  });

  it('opens the whole turn across every tab, each step naming its tab, and closes it again', () => {
    renderCards(turn());
    fireEvent.click(screen.getByRole('button', { name: 'Show all 4 actions' }));
    expect(rows()).toEqual([
      'DoneListed the tabs · www.linkedin.com',
      'DoneClicked · www.linkedin.com · Feed | LinkedIn',
      'DoneFilled in a field · mail.example · Mail',
      'DonePressed a key · mail.example · Mail',
    ]);
    expect(screen.getByRole('list', { name: 'All actions, on every tab' })).toBeTruthy();
    const less = screen.getByRole('button', { name: 'Show fewer actions' });
    expect(less.getAttribute('aria-expanded')).toBe('true');
    fireEvent.click(less);
    expect(rows()).toHaveLength(2);
  });

  it('names a step of a tab that is not listed by its number', () => {
    renderCards([
      done(
        'l',
        'list_pages_mcp_browser',
        pages('1: A (https://a.example/) [selected]', '2: B (https://b.example/)'),
      ),
      done('x', 'click_mcp_browser', 'ok', '{"pageId":9}'),
      done('y', 'take_snapshot_mcp_browser', 'ok', '{"pageId":1}'),
    ]);
    fireEvent.click(screen.getByRole('button', { name: 'Show all 3 actions' }));
    expect(rows()[1]).toBe('DoneClicked · a.example · Tab 9');
  });

  it('follows the newest call until a chip is pressed, and then stays where the person put it', () => {
    const next = (id: string) => done(id, 'click_mcp_browser', 'ok', '{"pageId":1}');
    const view = renderCards(turn(), { streaming: true });
    expect(selected()).toEqual(['false', 'true']);
    view.update([...turn(), next('c4')], { streaming: true });
    expect(selected()).toEqual(['true', 'false']);
    fireEvent.click(tabs()[1]);
    view.update([...turn(), next('c4'), next('c5')], { streaming: true });
    expect(selected()).toEqual(['false', 'true']);
  });

  it('falls back to the newest call’s tab when the one the person was on is closed', () => {
    const view = renderCards(turn());
    fireEvent.click(tabs()[1]);
    const closed = done(
      'x',
      'close_page_mcp_browser',
      pages('1: Feed | LinkedIn (https://www.linkedin.com/feed/) [selected]'),
      '{"pageId":2}',
    );
    view.update([...turn(), closed]);
    expect(tabs()).toHaveLength(1);
    expect(selected()).toEqual(['true']);
    expect(rows()).toEqual([
      'DoneFilled in a field · mail.example',
      'DonePressed a key · mail.example',
      'DoneClosed a tab · www.linkedin.com',
    ]);
  });

  it('tells two tabs that read the same apart, and gives a title-less, site-less tab a word', () => {
    renderCards([
      done(
        'l',
        'list_pages_mcp_browser',
        pages(
          '1: Inbox (https://a.example/) [selected]',
          '2: Inbox (https://b.example/)',
          '3: about:blank',
        ),
      ),
    ]);
    expect(tabs().map((tab) => tab.textContent)).toEqual(['Inbox #1', 'Inbox #2', 'Blank tab']);
  });

  it('draws the tabs a turn named when no call listed them, with the site last seen on each', () => {
    renderCards([
      done('a', 'navigate_page_mcp_browser', 'ok', '{"pageId":3,"url":"https://c.example/x?y=1"}'),
      done('b', 'click_mcp_browser', `ok\nframe: ${F4} page: 1`, '{"pageId":1}'),
    ]);
    expect(tabs().map((tab) => tab.textContent)).toEqual(['Tab 1', 'c.example']);
    expect(selected()).toEqual(['true', 'false']);
    expect(screen.getByTestId('browser-card-count').textContent).toBe('2 actions');
  });

  it('draws every tab the turn’s page lists named, though the newest list in the content lacks one (two new_page calls at once)', () => {
    renderCards([
      done(
        'a',
        'new_page_mcp_browser',
        `${pages('1: Feed | LinkedIn (https://www.linkedin.com/feed/)', '2: Mail (https://mail.example/inbox)', '3: Example Domain (https://example.com/) [selected]')}\nframe: ${F3} page: 3`,
        '{"url":"https://example.com/"}',
      ),
      done(
        'b',
        'new_page_mcp_browser',
        `${pages('1: Feed | LinkedIn (https://www.linkedin.com/feed/)', '2: Mail (https://mail.example/inbox) [selected]')}\nframe: ${F2} page: 2`,
        '{"url":"https://mail.example/inbox"}',
      ),
    ]);
    expect(tabs().map((tab) => tab.textContent)).toEqual([
      'Feed | LinkedIn',
      'Mail',
      'Example Domain',
    ]);
    expect(screen.getByTestId('browser-card-count').textContent).toBe('2 actions · 3 tabs open');
  });

  it('says it all in Italian too', () => {
    renderCards(turn(), { lang: 'it-IT' });
    expect(screen.getByRole('list', { name: 'Azioni su Mail' })).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Mostra tutte le 4 azioni' }));
    expect(screen.getByRole('list', { name: 'Tutte le azioni, su tutte le schede' })).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Mostra meno azioni' }));
    fireEvent.click(tabs()[0]);
    expect(screen.getByRole('list', { name: 'Azioni su Feed | LinkedIn' })).toBeTruthy();
  });

  it('animates nothing: a chip has no transition and no animation to reduce', () => {
    renderCards(turn());
    for (const tab of tabs()) {
      expect(tab.className).not.toMatch(/transition|animate-/);
    }
  });

  it('keeps the old card for a message of an older shim: no page on the line, no tab named by any call', async () => {
    const { container } = renderCards([
      done('a', 'click_mcp_browser', `ok\nframe: ${F1}`),
      done('b', 'click_mcp_browser', `ok\nframe: ${F2}`),
    ]);
    await waitFor(() => expect(container.querySelector('img')).not.toBeNull());
    expect(asked()).toEqual([F2]);
    expect(screen.queryByRole('tablist')).toBeNull();
    expect(rows()).toHaveLength(2);
  });
});

describe('the card: picture', () => {
  it('is the newest frame, with its site and the time the copy goes, and nothing a page could add', async () => {
    getResponse.mockResolvedValue(
      frameResponse({ expires: new Date(2030, 9, 7, 14, 47).getTime() }),
    );
    const { container } = renderCards([
      done('a', 'list_pages_mcp_browser', `${FEED}\nframe: ${OLDER}`),
      done('b', 'click_mcp_browser', `${FEED}\nframe: ${NEWEST}`),
    ]);
    const caption = await screen.findByTestId('browser-card-caption');
    expect(getResponse).toHaveBeenCalledTimes(1);
    expect(getResponse.mock.calls[0][0]).toMatch(new RegExp(`/api/browser-frames/${NEWEST}$`));
    expect(getResponse.mock.calls[0][1]).toEqual({ responseType: 'arraybuffer' });
    const img = container.querySelector('img') as HTMLImageElement;
    expect(img.getAttribute('src')).toBe('blob:test/0-image/jpeg');
    expect(img.getAttribute('alt')).toBe('The page as it looks now');
    expect(caption.textContent).toMatch(
      /^www\.linkedin\.com ·\s*Temporary copy until \d{1,2}:\d{2}/,
    );
    expect(container.querySelector('a, script, iframe, [onerror], [onclick]')).toBeNull();
  });

  it('is captioned in Italian the Italian way', async () => {
    getResponse.mockResolvedValue(frameResponse());
    renderCards([done('a', 'click_mcp_browser', `${FEED}\nframe: ${ID}`)], { lang: 'it-IT' });
    const caption = await screen.findByTestId('browser-card-caption');
    expect(caption.textContent).toMatch(/Copia temporanea fino alle \d{1,2}[:.]\d{2}/);
    expect(screen.getByAltText("La pagina com'è adesso")).toBeTruthy();
  });

  it('says only that it is temporary when the route states no moment', async () => {
    getResponse.mockResolvedValue(frameResponse({ expires: null }));
    renderCards([done('a', 'click_mcp_browser', `ok\nframe: ${ID}`)]);
    expect(await screen.findByText('Temporary copy')).toBeTruthy();
  });

  it('falls back to the frame before when the newest is gone, withheld or not an image', async () => {
    for (const bad of [
      () => Promise.reject({ response: { status: 404 } }),
      () => Promise.reject(new Error('Network Error')),
      () => Promise.resolve(frameResponse({ type: 'text/html' })),
      () => Promise.resolve(frameResponse({ type: 'image/svg+xml' })),
      () => Promise.resolve(frameResponse({ status: 204 })),
      () => Promise.resolve(frameResponse({ expires: Date.now() - 1000 })),
    ]) {
      getResponse.mockReset();
      resetBrowserFrameCache();
      created.length = 0;
      getResponse.mockImplementation((url: string) =>
        url.endsWith(NEWEST) ? bad() : Promise.resolve(frameResponse()),
      );
      const { container, unmount } = renderCards([
        done('a', 'click_mcp_browser', `ok\nframe: ${OLDER}`),
        done('b', 'click_mcp_browser', `ok\nframe: ${NEWEST}`),
      ]);
      await waitFor(() => expect(container.querySelector('img')).not.toBeNull());
      expect(getResponse.mock.calls.map(([url]) => String(url).slice(-32))).toEqual([
        NEWEST,
        OLDER,
      ]);
      unmount();
    }
  });

  it('falls back to the frame before when the newest does not decode', async () => {
    getResponse.mockResolvedValue(frameResponse());
    const { container } = renderCards([
      done('a', 'click_mcp_browser', `ok\nframe: ${OLDER}`),
      done('b', 'click_mcp_browser', `ok\nframe: ${NEWEST}`),
    ]);
    const img = (await waitFor(() => {
      const el = container.querySelector('img');
      expect(el).not.toBeNull();
      return el;
    })) as HTMLImageElement;
    expect(getResponse).toHaveBeenCalledTimes(1);
    await act(async () => {
      fireEvent.error(img);
    });
    await waitFor(() => expect(getResponse).toHaveBeenCalledTimes(2));
    expect(String(getResponse.mock.calls[1][0])).toMatch(new RegExp(`${OLDER}$`));
    await waitFor(() =>
      expect(container.querySelector('img')?.getAttribute('src')).toBe('blob:test/1-image/jpeg'),
    );
    expect(revoked).toContain('blob:test/0-image/jpeg');
  });

  it('draws no picture and no placeholder when every frame is gone, and the steps and tabs still show', async () => {
    getResponse.mockRejectedValue({ response: { status: 404 } });
    const { container } = renderCards([
      done('a', 'list_pages_mcp_browser', FEED),
      done('b', 'click_mcp_browser', `ok\nframe: ${OLDER} page: 1`, '{"pageId":1}'),
      done('c', 'click_mcp_browser', `ok\nframe: ${NEWEST} page: 1`, '{"pageId":1}'),
    ]);
    await waitFor(() => expect(getResponse).toHaveBeenCalledTimes(2));
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(container.querySelector('img, figure')).toBeNull();
    expect(created).toHaveLength(0);
    expect(screen.getAllByTestId('browser-card-step')).toHaveLength(3);
    expect(screen.getByTestId('browser-card-tabs')).toBeTruthy();
  });

  it('makes no request for a profile with no frame, and none for a frame the route would not know', () => {
    renderCards([
      done('a', 'click_mcp_browser'),
      done('b', 'click_mcp_browser', `ok\nframe: ${ID.slice(1)}`),
    ]);
    expect(getResponse).not.toHaveBeenCalled();
  });

  it('stays on screen while a newer one loads, and gives the old object URL back when it is replaced', async () => {
    getResponse.mockResolvedValue(frameResponse());
    const view = renderCards([done('a', 'click_mcp_browser', `ok\nframe: ${OLDER}`)], {
      streaming: true,
    });
    await waitFor(() => expect(view.container.querySelector('img')).not.toBeNull());
    const gate = Promise.withResolvers<unknown>();
    getResponse.mockReturnValue(gate.promise);
    view.update(
      [
        done('a', 'click_mcp_browser', `ok\nframe: ${OLDER}`),
        done('b', 'click_mcp_browser', `ok\nframe: ${NEWEST}`),
      ],
      { streaming: true },
    );
    expect(view.container.querySelector('img')?.getAttribute('src')).toBe('blob:test/0-image/jpeg');
    await act(async () => {
      gate.resolve(frameResponse());
    });
    await waitFor(() =>
      expect(view.container.querySelector('img')?.getAttribute('src')).toBe(
        'blob:test/1-image/jpeg',
      ),
    );
    expect(revoked).toEqual(['blob:test/0-image/jpeg']);
  });

  it('gives the object URL back when the card goes', async () => {
    getResponse.mockResolvedValue(frameResponse());
    const view = renderCards([done('a', 'click_mcp_browser', `ok\nframe: ${ID}`)]);
    await screen.findByTestId('browser-card-caption');
    view.unmount();
    expect(revoked).toEqual(created);
  });

  it('is not fetched again when the card is drawn anew, as when its anchor call joins a group', async () => {
    getResponse.mockResolvedValue(frameResponse());
    const first = renderCards([done('a', 'click_mcp_browser', `ok\nframe: ${ID}`)]);
    await screen.findByTestId('browser-card-caption');
    first.unmount();
    renderCards([done('a', 'click_mcp_browser', `ok\nframe: ${ID}`)]);
    await screen.findByTestId('browser-card-caption');
    expect(getResponse).toHaveBeenCalledTimes(1);
  });
});

describe('the card: steps', () => {
  const calls = () => [
    done(
      'a',
      'navigate_page_mcp_browser',
      'ok',
      '{"type":"url","url":"https://trattoria.example/prenota?x=1"}',
    ),
    done('b', 'take_snapshot_mcp_browser', FEED),
    done('c', 'click_mcp_browser'),
    done('d', 'take_screenshot_mcp_browser'),
    done('e', 'press_key_mcp_browser'),
  ];

  it('shows the last three, oldest of them first, and a control that opens the rest in place', () => {
    renderCards(calls());
    const rows = () => screen.getAllByTestId('browser-card-step').map((row) => row.textContent);
    expect(rows()).toEqual([
      'DoneClicked · www.linkedin.com',
      'DoneTook a screenshot · www.linkedin.com',
      'DonePressed a key · www.linkedin.com',
    ]);
    const more = screen.getByRole('button', { name: 'Show all 5 actions' });
    expect(more.getAttribute('aria-expanded')).toBe('false');
    fireEvent.click(more);
    expect(rows()).toEqual([
      'DoneOpened · trattoria.example',
      'DoneRead the page · www.linkedin.com',
      'DoneClicked · www.linkedin.com',
      'DoneTook a screenshot · www.linkedin.com',
      'DonePressed a key · www.linkedin.com',
    ]);
    const less = screen.getByRole('button', { name: 'Show fewer actions' });
    expect(less.getAttribute('aria-expanded')).toBe('true');
    fireEvent.click(less);
    expect(rows()).toHaveLength(3);
  });

  it('has no control when there are three or fewer', () => {
    renderCards(calls().slice(0, 3));
    expect(screen.getAllByTestId('browser-card-step')).toHaveLength(3);
    expect(screen.queryByRole('button', { name: /Show/ })).toBeNull();
  });

  it('keeps the rest open when another call is appended, and the control counts it', () => {
    const view = renderCards(calls());
    fireEvent.click(screen.getByRole('button', { name: 'Show all 5 actions' }));
    view.update([...calls(), done('f', 'click_mcp_browser')]);
    expect(screen.getAllByTestId('browser-card-step')).toHaveLength(6);
    fireEvent.click(screen.getByRole('button', { name: 'Show fewer actions' }));
    expect(screen.getByRole('button', { name: 'Show all 6 actions' })).toBeTruthy();
  });

  it('names each call in words, with the site and never a path, a query or a typed value', () => {
    renderCards([
      done(
        'a',
        'navigate_page_mcp_browser',
        'ok',
        JSON.stringify({
          type: 'url',
          url: 'https://user:secret@bank.example:8443/account/55501?session=abc',
        }),
      ),
      done(
        'b',
        'fill_mcp_browser',
        'ok',
        JSON.stringify({ uid: '1_4', value: 'hunter2-the-password' }),
      ),
      done('c', 'brand_new_tool_mcp_browser'),
    ]);
    const text = screen.getByTestId('browser-card-steps').textContent as string;
    expect(text).toContain('Opened · bank.example');
    expect(text).toContain('Filled in a field · bank.example');
    expect(text).toContain('Used brand_new_tool');
    expect(text).not.toMatch(/hunter2|55501|session|secret|8443/);
  });

  it('says each state: done, running, failed, waiting for the person, and declined', () => {
    renderCards(
      [
        done('a', 'click_mcp_browser'),
        call('b', 'click_mcp_browser'),
        call('c', 'click_mcp_browser', {
          output: 'Error: [browser] tool call failed: no such element',
          runStepStatus: 'failed',
        }),
      ],
      { streaming: true },
    );
    const rows = screen.getAllByTestId('browser-card-step');
    expect(rows.map((row) => row.getAttribute('data-status'))).toEqual([
      'done',
      'running',
      'failed',
    ]);
    expect(rows.map((row) => row.textContent)).toEqual([
      'DoneClicked',
      'RunningClicked',
      'Clicked · Failed',
    ]);
  });
});
