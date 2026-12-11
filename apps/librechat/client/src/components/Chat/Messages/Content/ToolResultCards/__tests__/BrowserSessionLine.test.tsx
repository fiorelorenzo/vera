import React, { useState } from 'react';
import { RecoilRoot } from 'recoil';
import { Provider as JotaiProvider, createStore } from 'jotai';
import { fireEvent, render, screen, within } from '@testing-library/react';
import { Constants, ContentTypes } from 'librechat-data-provider';
import type { Agents, TMessageContentParts } from 'librechat-data-provider';
import { pendingApprovalActionFamily } from '@librechat/chat/react';
import { BrowserLiveContext } from '~/components/Chat/BrowserPanel/BrowserLiveContext';
import type { BrowserLiveValue } from '~/components/Chat/BrowserPanel/BrowserLiveContext';
import BrowserPanelBody from '~/components/Chat/BrowserPanel/BrowserPanelBody';
import { liveSummary, parseLiveState } from '~/components/Chat/BrowserPanel/liveModel';
import type { LiveSelection, LiveState } from '~/components/Chat/BrowserPanel/liveModel';
import ApprovalProvider from '../../ApprovalContext';
import { BrowserSessionCards, BrowserSessionsProvider } from '../BrowserSessions';
import { browserCallIds } from '../browserSessions';

// Logos have their own tests (`components/Logo`): the panel drawn here fetches none, so each mark is its letter.
jest.mock('~/components/Logo/logo', () => ({
  ...jest.requireActual('~/components/Logo/logo'),
  useLogo: () => null,
}));
jest.mock('~/components/Logo/useBrowserPalette', () => ({ useBrowserPalette: () => undefined }));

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
jest.mock('react-i18next', () => ({
  useTranslation: () => ({
    i18n: { language: (globalThis as { __lang?: string }).__lang ?? 'en' },
  }),
}));
jest.mock('~/hooks/MCP', () => ({ useMCPServerTitles: () => new Map<string, string>() }));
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
/** The question cards read the head's asks through react-query; they are not what this file is about. */
jest.mock('~/components/Chat/Asks/AskStack', () => ({ __esModule: true, default: () => null }));
jest.mock('~/hooks/useBrowserLive', () => ({
  useBrowserPictures: () => new Map<string, string>(),
}));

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

const CONVO = String(Constants.NEW_CONVO);
const T1 = 'A'.repeat(32);
const T2 = 'B'.repeat(32);

const RAW = {
  at: 1000,
  profiles: [
    {
      name: 'browser',
      label: { it: 'Personale', en: 'Personal' },
      running: true,
      handoff: false,
      handoffProfile: 'personal',
      tabs: [
        {
          id: T1,
          title: 'Mail',
          url: 'https://mail.example/inbox',
          front: true,
          picture: null,
          withheld: null,
          history: null,
        },
        {
          id: T2,
          title: 'Billing',
          url: 'https://billing.example/invoices',
          front: false,
          picture: null,
          withheld: null,
          history: null,
        },
      ],
    },
    {
      name: 'browser-work',
      label: { it: 'Lavoro', en: 'Work' },
      running: false,
      handoff: false,
      handoffProfile: null,
      tabs: [],
    },
  ],
};
const STATE = parseLiveState(RAW) as LiveState;

const call = (
  id: string,
  name: string,
  { output = '', args = {} }: { output?: string; args?: unknown } = {},
): TMessageContentParts =>
  ({
    type: ContentTypes.TOOL_CALL,
    [ContentTypes.TOOL_CALL]: { id, name, args, output, progress: output ? 1 : 0.1 },
  }) as unknown as TMessageContentParts;

const done = (id: string, name: string, args: unknown = {}) =>
  call(id, name, { output: 'ok', args });

const action = (requests: Array<{ id: string; name: string }>): Agents.PendingAction => ({
  actionId: 'action-1',
  streamId: 'stream-1',
  conversationId: CONVO,
  createdAt: 1000,
  payload: {
    type: 'tool_approval',
    action_requests: requests.map(({ id, name }) => ({
      tool_call_id: id,
      name,
      arguments: {},
    })),
    review_configs: requests.map(({ id, name }) => ({
      tool_call_id: id,
      action_name: name,
      allowed_decisions: ['approve', 'reject'],
    })),
  },
});

function Live({
  children,
  reveal,
}: {
  children: React.ReactNode;
  reveal?: (selection: LiveSelection) => void;
}) {
  const [selection, select] = useState<LiveSelection | null>(null);
  const value: BrowserLiveValue = {
    state: STATE,
    receivedAt: Date.now(),
    status: 'live',
    open: true,
    setOpen: jest.fn(),
    toggle: jest.fn(),
    selection,
    select,
    reveal: (next) => {
      reveal?.(next);
      select(next);
    },
    summary: liveSummary(STATE),
    activity: null,
  };
  return <BrowserLiveContext.Provider value={value}>{children}</BrowserLiveContext.Provider>;
}

function renderMessage(
  content: TMessageContentParts[],
  {
    live = true,
    pending = null,
    withPanel = false,
    reveal,
  }: {
    live?: boolean;
    pending?: Agents.PendingAction | null;
    withPanel?: boolean;
    reveal?: (selection: LiveSelection) => void;
  } = {},
) {
  const jotai = createStore();
  jotai.set(pendingApprovalActionFamily(CONVO), pending);
  const message = (
    <BrowserSessionsProvider content={content} isSubmitting={false}>
      <BrowserSessionCards anchorIds={browserCallIds(content) ?? []} />
    </BrowserSessionsProvider>
  );
  const tree = (
    <>
      {message}
      {withPanel && <BrowserPanelBody />}
    </>
  );
  return render(
    <RecoilRoot>
      <JotaiProvider store={jotai}>
        <ApprovalProvider pendingAction={pending}>
          {live ? <Live reveal={reveal}>{tree}</Live> : tree}
        </ApprovalProvider>
      </JotaiProvider>
    </RecoilRoot>,
  );
}

beforeEach(() => {
  (globalThis as { __lang?: string }).__lang = 'it';
  mockSubmit.mockReset();
});

describe('the chat line (live browser panel on)', () => {
  it('is one line per profile per message, in place of the card, with the steps counted', () => {
    renderMessage([
      done('a', 'navigate_page_mcp_browser', { url: 'https://mail.example/inbox' }),
      done('b', 'click_mcp_browser'),
      done('c', 'take_snapshot_mcp_browser'),
      done('d', 'click_mcp_browser-work'),
    ]);
    expect(screen.queryByTestId('browser-card')).toBeNull();
    const lines = screen.getAllByTestId('browser-line');
    expect(lines.map((line) => line.getAttribute('data-server'))).toEqual([
      'browser',
      'browser-work',
    ]);
    expect(screen.getAllByTestId('browser-line-text').map((text) => text.textContent)).toEqual([
      'Browser · Personale, 3 passi',
      'Browser · Lavoro, 1 passo',
    ]);
    expect(
      within(lines[0]).getByRole('button', { name: 'Mostra Personale nel pannello del browser' })
        .textContent,
    ).toBe('mostra');
  });

  it('says it in English, and falls back to the server name for a profile the stream does not know', () => {
    (globalThis as { __lang?: string }).__lang = 'en';
    renderMessage([done('a', 'click_mcp_browser'), done('b', 'click_mcp_browser-new')]);
    expect(screen.getAllByTestId('browser-line-text').map((text) => text.textContent)).toEqual([
      'Browser · Personal, 1 step',
      'Browser · browser-new, 1 step',
    ]);
  });

  it('marks a running profile with a green dot and one that is off with a grey one', () => {
    renderMessage([done('a', 'click_mcp_browser'), done('b', 'click_mcp_browser-work')]);
    const dots = screen
      .getAllByTestId('browser-line')
      .map((line) => line.querySelector('span[aria-hidden="true"]')?.className ?? '');
    expect(dots[0]).toContain('bg-status-success');
    expect(dots[1]).toContain('bg-border-heavy');
  });

  it('"mostra" opens the panel on that profile and on the tab that has the site the profile was last on', () => {
    const reveal = jest.fn();
    renderMessage(
      [
        done('a', 'navigate_page_mcp_browser', { url: 'https://billing.example/invoices/12?x=1' }),
        done('b', 'click_mcp_browser'),
      ],
      { reveal, withPanel: true },
    );
    fireEvent.click(
      screen.getByRole('button', { name: 'Mostra Personale nel pannello del browser' }),
    );
    expect(reveal).toHaveBeenCalledWith({ profile: 'browser', host: 'billing.example' });
    const rows = within(screen.getByTestId('browser-live-tabs')).getAllByRole('button');
    expect(rows[1].getAttribute('aria-current')).toBe('true');
    expect(rows[0].getAttribute('aria-current')).toBeNull();
  });

  it('"mostra" names only the profile when no step knows a site', () => {
    const reveal = jest.fn();
    renderMessage([done('a', 'list_pages_mcp_browser')], { reveal });
    fireEvent.click(screen.getByRole('button', { name: /Mostra/ }));
    expect(reveal).toHaveBeenCalledWith({ profile: 'browser' });
  });

  it('keeps a confirmation in the chat as the same approval card, after the line', () => {
    renderMessage([done('a', 'click_mcp_browser'), call('b', 'click_mcp_browser')], {
      pending: action([{ id: 'b', name: 'click_mcp_browser' }]),
    });
    const line = screen.getByTestId('browser-line');
    const band = screen.getByTestId('browser-card-band');
    expect(line.compareDocumentPosition(band) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    const yes = within(band).getByRole('button', { name: 'Sì, fai clic' });
    const no = within(band).getByRole('button', { name: 'No, lascia stare' });
    expect(yes.getAttribute('data-variant')).toBe('submit');
    expect(no.className).toContain('border-border-destructive');
    fireEvent.click(yes);
    expect(mockSubmit).toHaveBeenCalledWith('action-1', [
      { tool_call_id: 'b', decision: 'approve' },
    ]);
  });

  it("is answered once for the chat and the panel together: a Yes in the panel is the chat card's Yes", () => {
    renderMessage([done('a', 'click_mcp_browser'), call('b', 'click_mcp_browser')], {
      pending: action([{ id: 'b', name: 'click_mcp_browser' }]),
      withPanel: true,
    });
    const chatBand = screen.getByTestId('browser-line').nextElementSibling as HTMLElement;
    const panelBand = within(screen.getByTestId('browser-live-asks')).getByTestId(
      'browser-card-band',
    );
    expect(chatBand.querySelector('[data-testid="browser-card-band"]')).toBeTruthy();
    expect(screen.getAllByTestId('browser-card-band')).toHaveLength(2);

    fireEvent.click(within(panelBand).getByRole('button', { name: 'Sì, fai clic' }));
    expect(mockSubmit).toHaveBeenCalledTimes(1);
    expect(mockSubmit).toHaveBeenCalledWith('action-1', [
      { tool_call_id: 'b', decision: 'approve' },
    ]);
    for (const band of screen.getAllByTestId('browser-card-band')) {
      expect(
        within(band).getByRole('button', { name: 'Sì, fai clic' }).getAttribute('aria-pressed'),
      ).toBe('true');
    }
  });
});

describe('the chat (no live browser)', () => {
  it('draws the per-profile card exactly as before, and no line', () => {
    renderMessage([done('a', 'click_mcp_browser'), done('b', 'click_mcp_browser')], {
      live: false,
    });
    expect(screen.getByTestId('browser-card')).toBeTruthy();
    expect(screen.queryByTestId('browser-line')).toBeNull();
  });
});
