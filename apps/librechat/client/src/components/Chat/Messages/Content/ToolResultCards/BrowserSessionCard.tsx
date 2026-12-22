import {
  memo,
  useContext,
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from 'react';
import type { KeyboardEvent as ReactKeyboardEvent } from 'react';
import { useAtomValue, useSetAtom } from 'jotai';
import { useRecoilValue } from 'recoil';
import { Ban, Check, Clock, Globe, X } from 'lucide-react';
import { Button } from '@librechat/client';
import { Constants, apiBaseUrl, normalizeServerName, request } from 'librechat-data-provider';
import type { TranslationKeys } from '~/hooks';
import { useLocalize } from '~/hooks';
import { useMCPServerTitles } from '~/hooks/MCP';
import {
  browserAnswersFamily,
  browserBandIdsFamily,
  pendingApprovalActionFamily,
} from '@librechat/chat/react';
import { boundApprovalLabel } from '@librechat/chat';
import { useApprovalContext, useResumeSubmit } from '../ApprovalContext';
import ComposedApprovalCard from '~/components/Chat/ActionCard/ComposedApprovalCard';
import SecondReadLine from '~/components/Chat/approval/SecondReadLine';
import { useComposedCard } from '~/components/Chat/ActionCard/useComposedCard';
import { ChatContext } from '~/Providers/ChatContext';
import { InlineMark } from '~/components/Loading';
import AskStack from '~/components/Chat/Asks/AskStack';
import { cn, formatTime } from '~/utils';
import store from '~/store';
import {
  applyAnswers,
  cardTabs,
  defaultTabIndex,
  framesOfTab,
  isAllBrowserAction,
  sessionState,
  stepsOfTab,
} from './browserSessions';
import type {
  BrowserAsk,
  BrowserFrameRef,
  BrowserSession,
  BrowserStep,
  BrowserStepStatus,
  BrowserVerb,
} from './browserSessions';

/** The steps shown before the rest open in place. */
const VISIBLE_STEPS = 3;

const VERB_KEY: Record<BrowserVerb, TranslationKeys> = {
  navigate: 'com_ui_browser_step_navigate',
  back: 'com_ui_browser_step_back',
  forward: 'com_ui_browser_step_forward',
  reload: 'com_ui_browser_step_reload',
  new_tab: 'com_ui_browser_step_new_tab',
  select_tab: 'com_ui_browser_step_select_tab',
  close_tab: 'com_ui_browser_step_close_tab',
  list_tabs: 'com_ui_browser_step_list_tabs',
  click: 'com_ui_browser_step_click',
  drag: 'com_ui_browser_step_drag',
  hover: 'com_ui_browser_step_hover',
  fill: 'com_ui_browser_step_fill',
  fill_form: 'com_ui_browser_step_fill_form',
  type_text: 'com_ui_browser_step_type_text',
  press_key: 'com_ui_browser_step_press_key',
  upload_file: 'com_ui_browser_step_upload_file',
  handle_dialog: 'com_ui_browser_step_handle_dialog',
  wait: 'com_ui_browser_step_wait',
  snapshot: 'com_ui_browser_step_snapshot',
  screenshot: 'com_ui_browser_step_screenshot',
  script: 'com_ui_browser_step_script',
  console: 'com_ui_browser_step_console',
  network: 'com_ui_browser_step_network',
  resize: 'com_ui_browser_step_resize',
  emulate: 'com_ui_browser_step_emulate',
  performance: 'com_ui_browser_step_performance',
  request_secret: 'com_ui_browser_step_request_secret',
  fill_secret: 'com_ui_browser_step_fill_secret',
  other: 'com_ui_browser_step_misc',
};

/** The question and the yes of each gated tool, in the words the guard's own confirmations use. */
const ASK_KEY: Record<string, { lead: TranslationKeys; yes: TranslationKeys }> = {
  click: { lead: 'com_ui_browser_ask_click', yes: 'com_ui_browser_yes_click' },
  drag: { lead: 'com_ui_browser_ask_drag', yes: 'com_ui_browser_yes_drag' },
  fill: { lead: 'com_ui_browser_ask_fill', yes: 'com_ui_browser_yes_fill' },
  fill_form: { lead: 'com_ui_browser_ask_fill_form', yes: 'com_ui_browser_yes_fill_form' },
  type_text: { lead: 'com_ui_browser_ask_type_text', yes: 'com_ui_browser_yes_type_text' },
  press_key: { lead: 'com_ui_browser_ask_press_key', yes: 'com_ui_browser_yes_press_key' },
  upload_file: { lead: 'com_ui_browser_ask_upload_file', yes: 'com_ui_browser_yes_upload_file' },
  handle_dialog: {
    lead: 'com_ui_browser_ask_handle_dialog',
    yes: 'com_ui_browser_yes_handle_dialog',
  },
  evaluate_script: {
    lead: 'com_ui_browser_ask_evaluate_script',
    yes: 'com_ui_browser_yes_evaluate_script',
  },
  navigate_page: {
    lead: 'com_ui_browser_ask_navigate_page',
    yes: 'com_ui_browser_yes_navigate_page',
  },
  fill_secret: { lead: 'com_ui_browser_ask_fill_secret', yes: 'com_ui_browser_yes_fill_secret' },
};
const ASK_DEFAULT = {
  lead: 'com_ui_browser_ask_default',
  yes: 'com_ui_browser_yes_default',
} as const;

const PILL_CLASS = {
  working: 'bg-status-info-subtle text-status-info',
  waiting: 'bg-status-warning-subtle text-status-warning',
  finished: 'bg-surface-tertiary text-text-secondary',
} as const;

const PILL_KEY = {
  working: 'com_ui_browser_card_working',
  waiting: 'com_ui_browser_card_waiting',
  finished: 'com_ui_browser_card_finished',
} as const satisfies Record<string, TranslationKeys>;

const STEP_KEY: Record<BrowserStepStatus, TranslationKeys> = {
  done: 'com_ui_browser_card_step_done',
  running: 'com_ui_browser_card_step_running',
  failed: 'com_ui_browser_card_step_failed',
  waiting: 'com_ui_browser_card_step_waiting',
  'answered-no': 'com_ui_browser_card_step_declined',
};

/** The only two types the route answers with; anything else is not a picture this card draws. */
const IMAGE_TYPES: Record<string, true> = { 'image/jpeg': true, 'image/png': true };

interface LoadedFrame {
  src: string;
  id: string;
  host?: string;
  /** Epoch milliseconds the server copy is deleted at, from the route's own header, when it states one. */
  expiresAt?: number;
  /** The tab the picture was loaded for, so a picture of one tab is never drawn under another's chip. */
  scope: number;
}

interface FetchedFrame {
  blob: Blob;
  expiresAt?: number;
}

/**
 * The pictures already fetched, by frame id. A card moves when its anchor call changes group (a lone call joins a
 * group as the turn goes on) and remounts, and a remount that fetched again would blank the picture for a moment
 * on every regroup. Small on purpose: the shim keeps forty pictures at most, and a card shows a few.
 */
const FETCHED = new Map<string, FetchedFrame>();
const MAX_FETCHED = 24;

/** Forgets every picture held in memory. For tests. */
export function resetBrowserFrameCache(): void {
  FETCHED.clear();
}

/**
 * One picture, fetched with the session (the route needs it, so an `<img src>` cannot), or `null`. A frame that is
 * not there, expired, not an image or unreadable is `null`, never an error: the shim withholds a frame on purpose
 * in several cases, and a card that said "could not load" for those would report a fault where the guard worked.
 */
async function fetchFrame(frameId: string): Promise<FetchedFrame | null> {
  const held = FETCHED.get(frameId);
  if (held != null) {
    return held.expiresAt != null && held.expiresAt <= Date.now() ? null : held;
  }
  try {
    const response = await request.getResponse<ArrayBuffer>(
      `${apiBaseUrl()}/api/browser-frames/${frameId}`,
      { responseType: 'arraybuffer' },
    );
    const type = String(response.headers?.['content-type'] ?? '')
      .split(';')[0]
      .trim();
    if (response.status !== 200 || IMAGE_TYPES[type] !== true) {
      return null;
    }
    const expires = Number(response.headers?.['x-frame-expires-at']);
    if (Number.isFinite(expires) && expires <= Date.now()) {
      return null;
    }
    const fetched = {
      blob: new Blob([response.data], { type }),
      expiresAt: Number.isFinite(expires) ? expires : undefined,
    };
    if (FETCHED.size >= MAX_FETCHED) {
      FETCHED.delete(FETCHED.keys().next().value as string);
    }
    FETCHED.set(frameId, fetched);
    return fetched;
  } catch {
    return null;
  }
}

/**
 * The newest picture of a tab that loads. The candidates are the tab's frames, newest first: one that is gone (expired,
 * withheld) or does not decode gives way to the one before it, and with none left there is no picture and no placeholder.
 * While a newer picture of the same tab loads the one on screen stays, so a turn that keeps acting does not blank the card at
 * every step; a picture of another tab is never held on screen (`scope` is the tab, `-1` for the profile's one sequence).
 * The object URL lives as long as the picture is on screen and is revoked when it is replaced or the card goes.
 */
export function useBrowserFrame(
  candidates: readonly BrowserFrameRef[],
  scope = -1,
): {
  picture: LoadedFrame | null;
  reject: (id: string) => void;
} {
  const [held, setPicture] = useState<LoadedFrame | null>(null);
  const picture = held?.scope === scope ? held : null;
  const [rejected, setRejected] = useState<ReadonlySet<string>>(() => new Set());
  const urlRef = useRef<string | null>(null);
  const key = candidates.map((candidate) => candidate.id).join(',');

  useEffect(() => {
    let cancelled = false;
    void (async () => {
      for (const candidate of candidates) {
        if (rejected.has(candidate.id)) {
          continue;
        }
        const fetched = await fetchFrame(candidate.id);
        if (cancelled) {
          return;
        }
        if (fetched != null) {
          const previous = urlRef.current;
          const src = URL.createObjectURL(fetched.blob);
          urlRef.current = src;
          setPicture({
            src,
            id: candidate.id,
            host: candidate.host,
            expiresAt: fetched.expiresAt,
            scope,
          });
          if (previous != null) {
            URL.revokeObjectURL(previous);
          }
          return;
        }
      }
      if (urlRef.current != null) {
        URL.revokeObjectURL(urlRef.current);
        urlRef.current = null;
      }
      setPicture(null);
    })();
    return () => {
      cancelled = true;
    };
    // `candidates` is read through `key`: a streamed delta builds a new array of the same frames.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [key, rejected, scope]);

  useEffect(
    () => () => {
      if (urlRef.current != null) {
        URL.revokeObjectURL(urlRef.current);
        urlRef.current = null;
      }
    },
    [],
  );

  return {
    picture,
    reject: (id: string) => setRejected((current) => new Set(current).add(id)),
  };
}

function StepMark({ status, label }: { status: BrowserStepStatus; label?: string }) {
  const icon = {
    done: <Check className="text-status-success size-4" aria-hidden="true" />,
    running: <InlineMark className="text-text-secondary" />,
    failed: <X className="text-text-destructive size-4" aria-hidden="true" />,
    waiting: <Clock className="text-status-warning size-4" aria-hidden="true" />,
    'answered-no': <Ban className="text-text-secondary size-4" aria-hidden="true" />,
  }[status];
  return (
    <span className="mt-0.5 flex size-4 shrink-0 items-center justify-center">
      {icon}
      {label != null && <span className="sr-only">{label}</span>}
    </span>
  );
}

/** A step that did not simply run says so in words, not by its mark alone: the verb names what was attempted. */
const SAID_ALOUD: Record<BrowserStepStatus, boolean> = {
  done: false,
  running: false,
  failed: true,
  waiting: true,
  'answered-no': true,
};

/** `tab` names the tab the step acted on, in the history that spans every tab (the chip's own label). */
function StepRow({ step, tab }: { step: BrowserStep; tab?: string }) {
  const localize = useLocalize();
  const verb =
    step.verb === 'other'
      ? localize(VERB_KEY.other, { 0: step.tool })
      : localize(VERB_KEY[step.verb]);
  return (
    <li
      className="grid grid-cols-[1rem_minmax(0,1fr)] items-start gap-2 px-3.5 py-1.5 text-sm"
      data-testid="browser-card-step"
      data-status={step.status}
    >
      <StepMark
        status={step.status}
        label={SAID_ALOUD[step.status] ? undefined : localize(STEP_KEY[step.status])}
      />
      <span className="[overflow-wrap:anywhere]">
        <span className="text-text-primary">{verb}</span>
        {step.host != null && <span className="text-text-secondary"> · {step.host}</span>}
        {tab != null && tab !== step.host && (
          <span className="text-text-secondary" data-testid="browser-card-step-tab">
            {' '}
            · {tab}
          </span>
        )}
        {SAID_ALOUD[step.status] && (
          <span className="text-text-secondary"> · {localize(STEP_KEY[step.status])}</span>
        )}
      </span>
    </li>
  );
}

/**
 * Whether the default review UI stands down for the calls of `asks`: only while a card is mounted that answers them
 * (the pending action is all browser calls) and only for as long as it is. A card or a line that draws bands calls it.
 */
export function useBrowserBandOwnership(
  asks: ReadonlyArray<Pick<BrowserAsk, 'id'>>,
  answerable: boolean,
  conversationId: string,
): void {
  const setBands = useSetAtom(browserBandIdsFamily(conversationId));
  const ownedKey = answerable ? asks.map((ask) => ask.id).join('\n') : '';
  useLayoutEffect(() => {
    const ids = ownedKey === '' ? [] : ownedKey.split('\n');
    if (ids.length === 0) {
      return;
    }
    setBands((current) => Array.from(new Set([...current, ...ids])));
    return () => setBands((current) => current.filter((id) => !ids.includes(id)));
  }, [ownedKey, setBands]);
}

/**
 * One confirmation of the session's profile. When the whole pending action is browser calls the buttons answer it
 * through the head's own approval machinery (one decision per call, one submit for the batch, sent by whichever
 * answer completes it). When the action also holds another tool the default review UI keeps the answers, and the
 * band only points to it.
 */
export function QuestionBand({
  ask,
  actionId,
  answerable,
  conversationId,
}: {
  ask: BrowserAsk;
  actionId: string;
  answerable: boolean;
  conversationId: string;
}) {
  const localize = useLocalize();
  const { setDecision, getDecision, isReady, getStatus, registerToolCall, unregisterToolCall } =
    useApprovalContext();
  const { submitToolApproval } = useResumeSubmit();
  const setAnswers = useSetAtom(browserAnswersFamily(conversationId));
  const leadId = useId();
  /** The band is the card that answers this call, so it declares the call to the batch the way the thread's
   *  approval card does: `isReady` counts registered calls, and a band that answered an unregistered call
   *  never submitted (measured live 2026-10-15, the first turn of a new conversation, where no thread card
   *  had registered it). */
  useEffect(() => {
    if (actionId === '') {
      return undefined;
    }
    registerToolCall(actionId, ask.id);
    return () => unregisterToolCall(actionId, ask.id);
  }, [registerToolCall, unregisterToolCall, actionId, ask.id]);
  const composed = useComposedCard(ask.id);
  /** A call the card composer worded is answered on its card, here in the profile's own band. */
  if (answerable && composed != null) {
    return <ComposedApprovalCard card={composed} actionId={actionId} toolCallId={ask.id} compact />;
  }
  const status = getStatus(actionId);
  if (status === 'submitted') {
    return null;
  }
  const locked = status === 'submitting' || status === 'expired';
  const chosen = getDecision(actionId, ask.id)?.decision;
  const keys = ASK_KEY[ask.tool] ?? ASK_DEFAULT;
  /** A navigation that names no site is asked without one: never with the page the profile happens to be on. */
  let lead: string;
  if (ask.neutral === true) {
    lead = localize('com_ui_browser_ask_navigate_neutral');
  } else if (ask.element != null) {
    lead = localize('com_ui_browser_ask_click_element', { 0: ask.element });
  } else {
    lead = localize(keys.lead, { 0: ask.host ?? localize('com_ui_browser_card_this_site') });
  }
  const reason =
    ask.description == null ? undefined : boundApprovalLabel(ask.description, 1024).label;

  const decide = (decision: 'approve' | 'reject') => {
    if (locked) {
      return;
    }
    setDecision(actionId, ask.id, { tool_call_id: ask.id, decision });
    setAnswers((current) => ({ ...current, [ask.id]: decision }));
    if (isReady(actionId)) {
      submitToolApproval(actionId);
    }
  };

  return (
    <div
      role="group"
      aria-labelledby={leadId}
      data-testid="browser-card-band"
      data-tool-call-id={ask.id}
      data-browser-band={ask.id}
      className="border-status-warning-border bg-status-warning-subtle mx-3.5 mb-3 rounded-lg border p-3.5"
    >
      <SecondReadLine actionId={actionId} toolCallId={ask.id} className="mb-2" />
      <p id={leadId} className="text-text-primary text-sm [overflow-wrap:anywhere]">
        {lead}
      </p>
      {reason != null && reason.length > 0 && (
        <p
          className="text-text-secondary mt-2 text-xs [overflow-wrap:anywhere]"
          data-testid="browser-card-reason"
        >
          {reason}
        </p>
      )}
      {answerable ? (
        <div className="mt-3 flex flex-wrap gap-2">
          <Button
            type="button"
            variant="submit"
            disabled={locked}
            aria-pressed={chosen === 'approve'}
            aria-describedby={leadId}
            className={cn(
              'min-h-10 px-3.5 font-semibold',
              chosen === 'approve' && 'ring-2 ring-offset-2',
            )}
            onClick={() => decide('approve')}
          >
            {localize(keys.yes)}
          </Button>
          <Button
            type="button"
            variant="outline"
            disabled={locked}
            aria-pressed={chosen === 'reject'}
            aria-describedby={leadId}
            className={cn(
              'border-border-destructive text-text-destructive hover:text-text-destructive min-h-10 px-3.5 font-semibold',
              chosen === 'reject' && 'bg-surface-hover',
            )}
            onClick={() => decide('reject')}
          >
            {localize('com_ui_browser_card_no')}
          </Button>
        </div>
      ) : (
        <p className="text-text-secondary mt-2 text-xs" data-testid="browser-card-panel-pointer">
          {localize('com_ui_browser_card_panel')}
        </p>
      )}
      {status === 'submitting' && (
        <p className="text-text-secondary mt-2 text-xs" role="status">
          {localize('com_ui_submitting')}
        </p>
      )}
      {(status === 'error' || status === 'expired') && (
        <p className="text-text-warning mt-2 text-xs" role="alert">
          {localize(status === 'expired' ? 'com_ui_approval_expired' : 'com_ui_approval_error')}
        </p>
      )}
    </div>
  );
}

/**
 * One Chrome profile's card for one assistant message: the profile and what it has done, the question while one
 * is open, the tabs it has open, the page as it looks now and the steps. Everything comes from `session`, which
 * is recomputed from the message on every render, so it moves while the message streams.
 */
export const BrowserSessionCard = memo(function BrowserSessionCard({
  session,
  streaming,
}: {
  session: BrowserSession;
  streaming: boolean;
}) {
  const localize = useLocalize();
  const lang = useRecoilValue(store.lang);
  const titles = useMCPServerTitles();
  const conversationId =
    useContext(ChatContext)?.conversation?.conversationId ?? Constants.NEW_CONVO;
  const pendingAction = useAtomValue(pendingApprovalActionFamily(conversationId));
  const answers = useAtomValue(browserAnswersFamily(conversationId));
  const [expanded, setExpanded] = useState(false);
  /** The tab the person picked; until then, and once that tab is closed, the card follows the tab of the newest call. */
  const [pinned, setPinned] = useState<number | null>(null);
  const stepsId = useId();
  const tabsId = useId();
  const cardRef = useRef<HTMLElement>(null);
  const pillRef = useRef<HTMLSpanElement>(null);
  const { getStatus } = useApprovalContext();
  const chips = cardTabs(session);
  const page =
    pinned != null && chips.some((tab) => tab.index === pinned)
      ? pinned
      : defaultTabIndex(session, chips);
  const tabFrames = framesOfTab(session, page);
  const { picture, reject } = useBrowserFrame(tabFrames, page ?? -1);

  const payload = pendingAction?.payload.type === 'tool_approval' ? pendingAction.payload : null;
  const answerable = payload != null && isAllBrowserAction(payload);
  useBrowserBandOwnership(session.asks, answerable, conversationId);

  /** A band the person answered goes away with the button that held focus; focus goes to the card's state, which then
   *  reads what happened, instead of falling to the document. Only when focus was lost or was inside this card. */
  const bandsOpen =
    payload != null &&
    session.asks.length > 0 &&
    getStatus(pendingAction?.actionId ?? '') !== 'submitted';
  const bandsWereOpen = useRef(false);
  useEffect(() => {
    if (bandsWereOpen.current && !bandsOpen) {
      const active = document.activeElement;
      if (active == null || active === document.body || cardRef.current?.contains(active)) {
        pillRef.current?.focus({ preventScroll: true });
      }
    }
    bandsWereOpen.current = bandsOpen;
  }, [bandsOpen]);

  const steps = useMemo(() => applyAnswers(session.steps, answers), [session.steps, answers]);
  const state = sessionState(session, streaming);
  const title = titles.get(normalizeServerName(session.server)) ?? session.server;
  /** Each chip's words: the title, else the site, else a word for a blank page (a tab no page list showed is "Tab n"); two
   *  tabs that read the same are told apart by their page number. */
  const baseLabels = chips.map(
    (tab) =>
      tab.title ||
      tab.host ||
      (tab.listed === false
        ? localize('com_ui_browser_card_tab_number', { 0: tab.index })
        : localize('com_ui_browser_card_tab_blank')),
  );
  const labels = chips.map((tab, at) =>
    baseLabels.filter((label) => label === baseLabels[at]).length > 1
      ? localize('com_ui_browser_card_tab_numbered', { 0: baseLabels[at], 1: tab.index })
      : baseLabels[at],
  );
  const pageLabel = labels[chips.findIndex((tab) => tab.index === page)];
  /** With one tab there is nothing to tell tabs apart by: every step is its, a profile-wide one (a list of the tabs) included. */
  const tabSteps = stepsOfTab(steps, chips.length > 1 ? page : null).slice(-VISIBLE_STEPS);
  const shown = expanded ? steps : tabSteps;
  /** Only with more than one tab is a step's tab worth naming. */
  const nameTab = (step: BrowserStep): string | undefined => {
    if (chips.length < 2 || step.pageId == null) {
      return undefined;
    }
    return (
      labels[chips.findIndex((tab) => tab.index === step.pageId)] ??
      localize('com_ui_browser_card_tab_number', { 0: step.pageId })
    );
  };
  const hasMore = steps.length > tabSteps.length;
  let stepsLabel = localize('com_ui_browser_card_steps_label');
  if (expanded) {
    stepsLabel = localize('com_ui_browser_card_history_label');
  } else if (chips.length > 1 && pageLabel != null) {
    stepsLabel = localize('com_ui_browser_card_steps_tab_label', { 0: pageLabel });
  }

  /** Arrow keys, Home and End move between the chips and select the one they land on, as a tab list does. */
  const onTabKeyDown = (event: ReactKeyboardEvent<HTMLDivElement>) => {
    const at = chips.findIndex((tab) => tab.index === page);
    const targets: Record<string, number> = {
      ArrowRight: (at + 1) % chips.length,
      ArrowLeft: (at - 1 + chips.length) % chips.length,
      Home: 0,
      End: chips.length - 1,
    };
    if (at < 0 || !Object.hasOwn(targets, event.key)) {
      return;
    }
    const next = chips[targets[event.key]].index;
    event.preventDefault();
    setPinned(next);
    document.getElementById(`${tabsId}-tab-${next}`)?.focus();
  };

  const expiry = picture?.expiresAt == null ? undefined : formatTime(picture.expiresAt, lang);

  const countLine = [
    localize(
      steps.length === 1 ? 'com_ui_browser_card_actions_one' : 'com_ui_browser_card_actions_other',
      { count: steps.length },
    ),
    session.tabs != null
      ? localize(
          chips.length === 1 ? 'com_ui_browser_card_tabs_one' : 'com_ui_browser_card_tabs_other',
          { count: chips.length },
        )
      : undefined,
  ]
    .filter(Boolean)
    .join(' · ');

  return (
    <section
      ref={cardRef}
      data-testid="browser-card"
      data-server={session.server}
      aria-label={localize('com_ui_browser_card_aria', { 0: title })}
      className="not-prose border-border-light bg-surface-primary text-text-primary my-2 overflow-hidden rounded-xl border"
    >
      <header className="flex items-center gap-2.5 px-3.5 py-3">
        <div className="bg-surface-tertiary text-text-secondary grid size-7 shrink-0 place-items-center rounded-lg">
          <Globe className="size-4" aria-hidden="true" />
        </div>
        <div className="min-w-0 flex-1">
          <h3
            className="text-sm leading-snug font-semibold [overflow-wrap:anywhere]"
            data-testid="browser-card-title"
          >
            {title}
          </h3>
          <p className="text-text-secondary text-xs" data-testid="browser-card-count">
            {countLine}
          </p>
        </div>
        <span
          role="status"
          ref={pillRef}
          tabIndex={-1}
          data-testid="browser-card-state"
          data-state={state}
          className={cn(
            'focus-visible:ring-border-heavy shrink-0 rounded-full px-2 py-0.5 text-xs font-semibold focus-visible:ring-2 focus-visible:outline-none',
            PILL_CLASS[state],
          )}
        >
          {localize(PILL_KEY[state])}
        </span>
      </header>
      {payload != null &&
        session.asks.map((ask) => (
          <QuestionBand
            key={ask.id}
            ask={ask}
            actionId={pendingAction?.actionId ?? ''}
            answerable={answerable}
            conversationId={conversationId}
          />
        ))}
      {/* A password the assistant asked for while this browser works (`request_secret`): typed here, in one step. */}
      {session.running && <AskStack scope="passwords" className="px-3.5" />}
      {chips.length > 0 && (
        <div
          role="tablist"
          aria-label={localize('com_ui_browser_card_tabs_label')}
          data-testid="browser-card-tabs"
          onKeyDown={onTabKeyDown}
          className="flex [scrollbar-width:none] gap-1.5 overflow-x-auto px-3.5 pb-2.5"
        >
          {chips.map((tab, at) => {
            const selected = tab.index === page;
            return (
              <button
                key={tab.index}
                type="button"
                role="tab"
                id={`${tabsId}-tab-${tab.index}`}
                aria-selected={selected}
                aria-controls={`${tabsId}-panel`}
                tabIndex={selected ? 0 : -1}
                title={labels[at]}
                data-selected={selected ? 'true' : 'false'}
                onClick={() => setPinned(tab.index)}
                className={cn(
                  'focus-visible:ring-border-heavy flex max-w-[12.5rem] shrink-0 items-center rounded-lg border px-2.5 py-1.5 text-xs focus-visible:ring-2 focus-visible:outline-none focus-visible:ring-inset',
                  selected
                    ? 'border-border-xheavy bg-surface-primary text-text-primary font-semibold'
                    : 'border-border-light bg-surface-secondary text-text-secondary hover:bg-surface-tertiary',
                )}
              >
                <span className="truncate">{labels[at]}</span>
              </button>
            );
          })}
        </div>
      )}
      <div
        id={`${tabsId}-panel`}
        role={chips.length > 0 ? 'tabpanel' : undefined}
        aria-labelledby={chips.length > 0 && page != null ? `${tabsId}-tab-${page}` : undefined}
        data-testid="browser-card-panel"
      >
        {picture != null && (
          <figure className="border-border-light bg-surface-secondary m-0 border-y">
            <img
              src={picture.src}
              alt={localize('com_ui_browser_card_picture_alt')}
              decoding="async"
              draggable={false}
              onError={() => reject(picture.id)}
              className="block h-auto max-h-[28rem] w-full object-contain"
            />
            <figcaption
              className="text-text-secondary flex flex-wrap gap-x-1.5 px-3.5 py-2 text-xs"
              data-testid="browser-card-caption"
            >
              {picture.host != null && <span>{picture.host} ·</span>}
              <span>
                {expiry != null
                  ? localize('com_ui_browser_card_until', { 0: expiry })
                  : localize('com_ui_browser_card_temporary')}
              </span>
            </figcaption>
          </figure>
        )}
        {picture == null && tabFrames.length === 0 && chips.length > 1 && (
          <p
            className="border-border-light bg-surface-secondary text-text-secondary m-0 border-y px-3.5 py-6 text-center text-xs"
            data-testid="browser-card-no-picture"
          >
            {localize('com_ui_browser_card_no_picture')}
          </p>
        )}
        <div id={stepsId}>
          {shown.length === 0 && steps.length > 0 ? (
            <p
              className="text-text-secondary m-0 px-3.5 py-2.5 text-sm"
              data-testid="browser-card-tab-empty"
            >
              {localize('com_ui_browser_card_tab_no_steps')}
            </p>
          ) : (
            <ol
              aria-label={stepsLabel}
              className="m-0 list-none py-1.5 pl-0"
              data-testid="browser-card-steps"
            >
              {shown.map((step, index) => (
                <StepRow
                  key={`${step.id}:${index}`}
                  step={step}
                  tab={expanded ? nameTab(step) : undefined}
                />
              ))}
            </ol>
          )}
        </div>
      </div>
      {(hasMore || expanded) && (
        <button
          type="button"
          aria-expanded={expanded}
          aria-controls={stepsId}
          onClick={() => setExpanded((open) => !open)}
          className="border-border-light text-text-secondary hover:bg-surface-secondary focus-visible:ring-border-heavy block w-full border-t px-3.5 py-2.5 text-left text-xs font-semibold focus-visible:ring-2 focus-visible:outline-none focus-visible:ring-inset"
        >
          {expanded
            ? localize('com_ui_browser_card_show_less')
            : localize('com_ui_browser_card_show_all', { 0: steps.length })}
        </button>
      )}
    </section>
  );
});
