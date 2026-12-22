/**
 * TENANT-ONLY. Never goes upstream: see librechat/FORK.md in the Vera repo.
 *
 * What the browser panel shows inside the right panel slot (`components/RightPanel`): the agent's
 * Chrome profiles as chips, the questions a profile is waiting on, one large picture of the chosen tab that follows the
 * page near live and cross-fades between frames, the profile's tabs as a strip of thumbnails (each keeps its last
 * picture), the chosen tab's navigation history, and the one thing a person can do here besides look: take control. Taking
 * control swaps the picture for the profile's screen itself (`ScreenView`), inside the panel, with a banner that says so.
 * There is no back, forward, close or click on the picture: the page is not driven from it.
 *
 * Every profile, its label and its order come from the stream; nothing here knows how many there are or what they are
 * called. Pictures arrive as object URLs (`useBrowserPictures`); a tab the service withheld a picture of says why, in the
 * same box, so nothing jumps.
 */
import { useContext, useEffect, useId, useMemo, useRef, useState } from 'react';
import type { KeyboardEvent as ReactKeyboardEvent } from 'react';
import { useAtomValue } from 'jotai';
import { EyeOff, Monitor } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import { Constants } from 'librechat-data-provider';
import type { Agents } from 'librechat-data-provider';
import type { TranslationKeys } from '~/hooks';
import { AuthContext } from '~/hooks/AuthContext';
import { useLocalize } from '~/hooks';
import { useActivity } from '~/hooks/Activity';
import { useBrowserPictures } from '~/hooks/useBrowserLive';
import { Logo, useBrowserPalette } from '~/components/Logo';
import type { LogoPaletteMap, LogoRef } from '~/components/Logo';
import AskStack from '~/components/Chat/Asks/AskStack';
import { Loading } from '~/components/Loading';
import type { RightPanelIntent } from '~/components/RightPanel/rightPanelModel';
import { pendingApprovalActionFamily } from '@librechat/chat/react';
import { QuestionBand } from '~/components/Chat/Messages/Content/ToolResultCards/BrowserSessionCard';
import {
  browserServerOf,
  hostOf,
  isAllBrowserAction,
  splitMountedTool,
} from '~/components/Chat/Messages/Content/ToolResultCards/browserSessions';
import type { BrowserAsk } from '~/components/Chat/Messages/Content/ToolResultCards/browserSessions';
import { isRecord, parseJson } from '~/components/Chat/Messages/Content/ToolResultCards/safe';
import { ChatContext } from '~/Providers/ChatContext';
import { cn } from '~/utils';
import { BrowserLiveContext } from './BrowserLiveContext';
import {
  HIDDEN_TITLE,
  badgeOf,
  frontTab,
  hostOfUrl,
  isBlankTab,
  pictureAgeSeconds,
  profileLabel,
  resolveSelection,
} from './liveModel';
import type { LiveHistory, LiveProfile, LiveState, LiveTab, LiveWithheld } from './liveModel';
import BlankTabIcon from './BlankTabIcon';
import PanelActivity from './PanelActivity';
import ScreenView from './ScreenView';
import { preloadScreenClient } from './useScreenSession';

const WITHHELD_KEY: Record<LiveWithheld, TranslationKeys> = {
  password: 'com_ui_browser_live_withheld_password',
  challenge: 'com_ui_browser_live_withheld_challenge',
  handoff: 'com_ui_browser_live_withheld_handoff',
  unreadable: 'com_ui_browser_live_withheld_unreadable',
  private: 'com_ui_browser_live_withheld_private',
  sensitive: 'com_ui_browser_live_withheld_sensitive',
};

const BADGE_CLASS = {
  front: 'border-status-info-border bg-status-info-subtle text-status-info',
  idle: 'border-border-medium bg-surface-tertiary text-text-secondary',
  withheld: 'border-status-warning-border bg-status-warning-subtle text-status-warning',
} as const;

const FOCUS_RING =
  'focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-border-heavy';

/**
 * What a tab's or a step's logo is looked up by: the site the panel shows it as. A page the panel will not describe (a withheld tab, a hidden
 * step, an empty one) has none, so nothing is asked about it and the letter mark stands in.
 */
function siteLogo(profile: string, url: string, hidden: boolean): LogoRef | null {
  const host = hostOfUrl(url);
  return hidden || host === '' ? null : { kind: 'tab-site', profile, host };
}

/** A picture newer than this, of the tab in front, reads "live" instead of a count of seconds. */
const LIVE_SECONDS = 3;
/** The shape of a picture before the first one says its own: a landscape window. */
const DEFAULT_RATIO = 16 / 10;
/** How long a new picture may take to decode before it is drawn regardless. */
const DECODE_PATIENCE_MS = 1500;

/** How long the outgoing frame stays under the incoming one, a little longer than the fade. */
const FADE_MS = 400;

/** The confirmations the pending tool approval holds for one profile's calls, as the chat's own band reads them. */
export function profileAsks(
  pendingAction: Agents.PendingAction | null,
  profile: LiveProfile,
): BrowserAsk[] {
  if (pendingAction?.payload.type !== 'tool_approval') {
    return [];
  }
  const current = hostOfUrl(frontTab(profile)?.url ?? '') || undefined;
  return pendingAction.payload.action_requests.flatMap((request) => {
    const mount = splitMountedTool(request.name);
    if (mount == null || browserServerOf(request.name) !== profile.name) {
      return [];
    }
    const args =
      typeof request.arguments === 'string' ? parseJson(request.arguments) : request.arguments;
    const url = isRecord(args) ? args.url : undefined;
    const navigates = mount.tool === 'navigate_page' || mount.tool === 'new_page';
    const target = navigates ? hostOf(url) : undefined;
    return [
      {
        id: request.tool_call_id,
        tool: mount.tool,
        host: navigates ? target : current,
        neutral: navigates && target == null,
        description: typeof request.description === 'string' ? request.description : undefined,
      },
    ];
  });
}

/** "Live", or "12 s ago": ticks on its own once a second, and only while it is on screen. */
function AgeChip({
  state,
  receivedAt,
  at,
  front,
}: {
  state: LiveState;
  receivedAt: number;
  at: number;
  front: boolean;
}) {
  const localize = useLocalize();
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const timer = window.setInterval(() => setNow(Date.now()), 1000);
    return () => window.clearInterval(timer);
  }, []);
  const seconds = pictureAgeSeconds(state, receivedAt, at, now);
  const live = front && seconds <= LIVE_SECONDS;
  let age = localize('com_ui_browser_live_age_seconds', { 0: seconds });
  if (live) {
    age = localize('com_ui_browser_live_age_now');
  } else if (seconds >= 3600) {
    age = localize('com_ui_browser_live_age_hours', { 0: Math.floor(seconds / 3600) });
  } else if (seconds >= 60) {
    age = localize('com_ui_browser_live_age_minutes', { 0: Math.floor(seconds / 60) });
  }
  return (
    <span
      data-testid="browser-live-age"
      data-live={live ? 'true' : 'false'}
      className="border-border-light bg-surface-primary text-text-secondary absolute right-1.5 bottom-1.5 flex items-center gap-1 rounded border px-1.5 py-px text-[11px]"
    >
      {live && <span aria-hidden="true" className="bg-status-success size-1.5 rounded-full" />}
      {age}
    </span>
  );
}

function Badge({ tab }: { tab: LiveTab }) {
  const localize = useLocalize();
  const badge = badgeOf(tab);
  let label: string;
  if (badge.kind === 'withheld') {
    label = localize('com_ui_browser_live_badge_withheld', {
      0: localize(WITHHELD_KEY[badge.reason]),
    });
  } else {
    label = localize(
      badge.kind === 'front' ? 'com_ui_browser_live_badge_front' : 'com_ui_browser_live_badge_idle',
    );
  }
  return (
    <span
      data-testid="browser-live-badge"
      data-badge={badge.kind}
      title={label}
      className={cn(
        'block max-w-full shrink-0 self-start truncate rounded-full border px-2 py-px text-[11px] leading-snug',
        BADGE_CLASS[badge.kind],
      )}
    >
      {label}
    </span>
  );
}

/** A tab's name: a hidden one says so, an empty one (`about:blank`) is a blank tab, else its title, else its site. */
function tabTitle(tab: LiveTab, untitled: string, hidden = 'Hidden page', blank = ''): string {
  if (tab.withheld != null) {
    return hidden;
  }
  if (isBlankTab(tab)) {
    return blank;
  }
  return tab.title || hostOfUrl(tab.url) || untitled;
}

/**
 * An image that follows its source: a new source is decoded first and then fades in over the one it replaces, which stays
 * underneath until the fade is done, so a frame never flashes empty. Fills its positioned parent. A source that goes away
 * clears at once.
 */
function CrossfadeImage({
  src,
  alt,
  className,
  onRatio,
}: {
  src: string | undefined;
  alt: string;
  className?: string;
  onRatio?: (ratio: number) => void;
}) {
  const localize = useLocalize();
  const [shown, setShown] = useState(src);
  const [behind, setBehind] = useState<string | undefined>();
  useEffect(() => {
    if (src === shown) {
      return undefined;
    }
    if (src == null) {
      setBehind(undefined);
      setShown(undefined);
      return undefined;
    }
    let cancelled = false;
    const swap = () => {
      if (!cancelled) {
        setBehind(shown);
        setShown(src);
      }
    };
    const image = new Image();
    image.src = src;
    // `decode()` can stay pending (a page just reloaded, a tab not yet visible): the picture is shown anyway after a moment
    // rather than leaving the placeholder up for good.
    const giveUp = window.setTimeout(swap, DECODE_PATIENCE_MS);
    const done = () => {
      window.clearTimeout(giveUp);
      swap();
    };
    if (typeof image.decode === 'function') {
      image.decode().then(done, done);
    } else {
      done();
    }
    return () => {
      cancelled = true;
      window.clearTimeout(giveUp);
    };
  }, [src, shown]);
  useEffect(() => {
    if (behind == null) {
      return undefined;
    }
    const timer = window.setTimeout(() => setBehind(undefined), FADE_MS);
    return () => window.clearTimeout(timer);
  }, [behind]);
  const fit = cn('absolute inset-0 block size-full', className);
  return (
    <>
      {/* Until the first picture is decoded the box shows the mark, centred, and nothing else. */}
      {shown == null && src != null && (
        <Loading
          label={localize('com_ui_loading')}
          testId="browser-live-picture-loading"
          className="bg-surface-tertiary absolute inset-0 min-h-0 p-3"
        />
      )}
      {behind != null && (
        <img src={behind} alt="" aria-hidden="true" draggable={false} className={fit} />
      )}
      {shown != null && (
        <img
          key={shown}
          src={shown}
          alt={alt}
          decoding="async"
          draggable={false}
          onLoad={(event) => {
            const { naturalWidth, naturalHeight } = event.currentTarget;
            if (onRatio != null && naturalWidth > 0 && naturalHeight > 0) {
              onRatio(naturalWidth / naturalHeight);
            }
          }}
          className={cn(
            fit,
            behind != null &&
              'motion-safe:duration-motion-panel motion-safe:animate-in motion-safe:fade-in',
          )}
        />
      )}
    </>
  );
}

function Thumb({
  src,
  tab,
  untitled,
}: {
  src: string | undefined;
  tab: LiveTab;
  untitled: string;
}) {
  const blank = isBlankTab(tab);
  return (
    <span
      aria-hidden="true"
      className="border-border-light bg-surface-tertiary relative block aspect-[16/10] w-full overflow-hidden rounded-sm border"
    >
      <CrossfadeImage src={src} alt="" className="object-cover object-top" />
      {src == null && (
        <span className="text-text-secondary absolute inset-0 grid place-items-center text-sm font-semibold">
          {!blank && tabTitle(tab, untitled).slice(0, 1).toUpperCase()}
        </span>
      )}
    </span>
  );
}

/** A step's name: a withheld one says so, a blank one (`about:blank`, no title and no address) is a blank tab, else its title, site or address. */
function stepLabel(
  entry: { title: string; url: string },
  host: string,
  localize: (key: 'com_ui_browser_live_tab_hidden' | 'com_ui_browser_live_tab_blank') => string,
): string {
  if (entry.title === HIDDEN_TITLE) {
    return localize('com_ui_browser_live_tab_hidden');
  }
  if (entry.title === '' && entry.url === '') {
    return localize('com_ui_browser_live_tab_blank');
  }
  return entry.title || host || entry.url;
}

function History({
  history,
  profile,
  palette,
}: {
  history: LiveHistory | null;
  profile: string;
  palette?: LogoPaletteMap;
}) {
  const localize = useLocalize();
  return (
    <section aria-labelledby="browser-live-history" className="px-3 py-2.5">
      <h3
        id="browser-live-history"
        className="text-text-tertiary mb-1.5 text-[11px] font-medium tracking-wide uppercase"
      >
        {localize('com_ui_browser_live_history')}
      </h3>
      {history == null ? (
        <p className="text-text-secondary m-0 text-xs">
          {localize('com_ui_browser_live_history_none')}
        </p>
      ) : (
        <ol className="m-0 list-none p-0" data-testid="browser-live-history">
          {history.entries.map((entry, index) => {
            const current = index === history.current;
            const forward = index > history.current;
            const host = hostOfUrl(entry.url);
            let stepKind = 'past';
            if (current) {
              stepKind = 'current';
            } else if (forward) {
              stepKind = 'forward';
            }
            return (
              <li
                key={index}
                aria-current={current ? 'step' : undefined}
                data-step={stepKind}
                className={cn(
                  'flex items-start gap-2 py-1 text-xs',
                  current && 'text-text-primary font-medium',
                  forward && 'text-text-tertiary italic',
                  !current && !forward && 'text-text-secondary',
                )}
              >
                <span
                  aria-hidden="true"
                  className={cn(
                    'mt-px grid size-[18px] shrink-0 place-items-center rounded-full border text-[10px]',
                    current
                      ? 'border-text-primary bg-text-primary text-surface-primary'
                      : 'border-border-medium',
                  )}
                >
                  {index + 1}
                </span>
                {entry.title === '' && entry.url === '' ? (
                  <BlankTabIcon className="mt-px" />
                ) : (
                  <Logo
                    logo={siteLogo(profile, entry.url, entry.title === HIDDEN_TITLE)}
                    name={host || stepLabel(entry, host, localize)}
                    hue={host || undefined}
                    size="xs"
                    palette={palette}
                    className="mt-px"
                  />
                )}
                <span className="min-w-0 flex-1 [overflow-wrap:anywhere]">
                  {stepLabel(entry, host, localize)}
                  {entry.title !== '' && host !== '' && (
                    <span className="text-text-tertiary block text-[11px] font-normal">{host}</span>
                  )}
                  {current && (
                    <span className="sr-only">
                      {' '}
                      ({localize('com_ui_browser_live_step_current')})
                    </span>
                  )}
                  {forward && (
                    <span className="sr-only">
                      {' '}
                      ({localize('com_ui_browser_live_step_forward')})
                    </span>
                  )}
                </span>
              </li>
            );
          })}
        </ol>
      )}
    </section>
  );
}

/**
 * The footer's one action: take control of the profile, which swaps the picture for its screen. It says why it cannot when
 * it cannot: control cannot be offered for it. A profile that is off is started by taking control. A handoff already open on
 * the profile (the person's agent, a voice or a run handed the browser over) is not a reason to refuse: taking control opens
 * its screen, and the host, which knows whose it is, answers with who holds it when it is not the person's.
 */
function ControlFooter({
  profile,
  ended,
  onTake,
}: {
  profile: LiveProfile;
  ended: boolean;
  onTake: () => void;
}) {
  const localize = useLocalize();
  const token = useContext(AuthContext)?.token;
  const [ending, setEnding] = useState<'busy' | 'failed' | null>(null);
  /** Ends the handoff whoever asked for it, with no screen to open first: a screen that cannot connect must still be closable. */
  const end = async () => {
    setEnding('busy');
    try {
      const response = await fetch(
        `/api/tenant/screen/${encodeURIComponent(profile.handoffProfile ?? '')}/done`,
        {
          method: 'POST',
          headers: { 'content-type': 'application/json', Authorization: `Bearer ${token ?? ''}` },
          body: '{}',
        },
      );
      // A refusal is a 200 too: only `closed: true` says the handoff is over.
      const body = response.ok ? ((await response.json()) as { closed?: boolean }) : null;
      setEnding(body?.closed === true ? null : 'failed');
    } catch {
      setEnding('failed');
    }
  };
  const noteId = useId();
  const blocked: TranslationKeys | null =
    profile.handoffProfile == null ? 'com_ui_browser_live_control_unavailable' : null;
  // The button is offered, so the screen's client is fetched now and is not part of the wait after the press.
  useEffect(() => {
    if (blocked == null) {
      preloadScreenClient();
    }
  }, [blocked]);
  /** Handed back just now: the stream may still say the handoff is open for a moment, and a second take-control waits for it to clear. */
  const settling = ended && profile.handoff;
  let note: string | null = null;
  if (ending === 'failed') {
    note = localize('com_ui_browser_live_handoff_end_failed');
  } else if (ended) {
    note = localize('com_ui_browser_live_control_ended');
  } else if (blocked != null) {
    note = localize(blocked);
  } else if (profile.handoff) {
    note = localize('com_ui_browser_live_control_handed');
  } else if (!profile.running) {
    // Off is not a reason to refuse: taking control starts the browser. The note says so.
    note = localize('com_ui_browser_live_control_off');
  }
  return (
    <footer
      className="border-border-light shrink-0 border-t px-3 py-2.5"
      data-testid="browser-live-footer"
    >
      <button
        type="button"
        onClick={onTake}
        disabled={blocked != null || settling}
        aria-describedby={note != null ? noteId : undefined}
        className={cn(
          'border-text-primary bg-text-primary text-surface-primary flex min-h-9 w-full items-center justify-center gap-2 rounded-md border px-3 text-sm font-medium',
          'disabled:border-border-medium disabled:bg-surface-tertiary disabled:text-text-tertiary hover:opacity-90 disabled:cursor-not-allowed disabled:opacity-100',
          'focus-visible:ring-ring-primary focus-visible:ring-2 focus-visible:ring-offset-2 focus-visible:outline-none motion-safe:transition-opacity',
        )}
      >
        <Monitor className="size-4" aria-hidden="true" />
        {localize('com_ui_browser_live_take_control')}
      </button>
      {profile.handoff && blocked == null && !ended && (
        <button
          type="button"
          onClick={() => void end()}
          disabled={ending === 'busy'}
          className={cn(
            'border-border-medium text-text-primary hover:bg-surface-hover mt-1.5 min-h-9 w-full rounded-md border px-3 text-sm',
            'disabled:border-border-medium disabled:bg-surface-tertiary disabled:text-text-tertiary disabled:cursor-not-allowed',
            FOCUS_RING,
          )}
        >
          {localize('com_ui_browser_live_handoff_end')}
        </button>
      )}
      <p
        id={noteId}
        role="status"
        className="text-text-secondary m-0 mt-1.5 min-h-4 text-xs [overflow-wrap:anywhere]"
      >
        {note}
      </p>
    </footer>
  );
}

export default function BrowserPanelBody({
  intent,
  onIntentUsed,
}: {
  intent?: NonNullable<RightPanelIntent['browser']>;
  onIntentUsed?: () => void;
}) {
  const live = useContext(BrowserLiveContext);
  const localize = useLocalize();
  const { i18n } = useTranslation();
  const conversationId =
    useContext(ChatContext)?.conversation?.conversationId ?? Constants.NEW_CONVO;
  const pendingAction = useAtomValue(pendingApprovalActionFamily(conversationId));
  const { driven, approvals, handoffs } = useActivity(conversationId);
  const chipsId = useId();
  const panelId = useId();
  const chipRefs = useRef(new Map<string, HTMLButtonElement>());
  /** The mount names of the profiles whose screen the person has taken here: going back to one shows it again. */
  const [controlling, setControlling] = useState<ReadonlySet<string>>(new Set<string>());
  /** The profile whose screen is on show, or `null`: what the head brings forward by itself never replaces it. */
  const shownScreen = useRef<string | null>(null);
  /** The person just took control here (the button, a link or the panel's question): the screen opens in full screen. */
  const [tookControl, setTookControl] = useState(false);
  /** The screen's on-screen keyboard is up: the chips give their room to the screen. */
  const [typing, setTyping] = useState(false);
  /** The profile whose browser was off when control was taken: the screen says it is starting it, not just asking. */
  const [startedOff, setStartedOff] = useState<string | null>(null);
  /** The last picture of the chosen tab, as it was when control was asked for: drawn under the screen's starting state, never refreshed (the stream withholds the pictures once the handoff opens). */
  const [poster, setPoster] = useState<string | null>(null);
  /** A profile whose screen the person just closed: the stream may still say it is held for a moment. */
  const [released, setReleased] = useState<string | null>(null);
  /** The profile whose control was just handed back: the footer says so until the person does something else. */
  const [handedBack, setHandedBack] = useState<string | null>(null);
  /** The question a link pointed at; kept after the link's intent is used, until another one comes. */
  const [askFocus, setAskFocus] = useState<string | null>(null);
  /** The shape of each profile's pictures, so the stage keeps its height between frames. */
  const [ratios, setRatios] = useState<Record<string, number>>({});

  const resolved = resolveSelection(live?.state ?? null, live?.selection ?? null);
  const profile = resolved?.profile;
  const tab = resolved?.tab;
  const pictures = useBrowserPictures(profile?.name ?? null, profile?.tabs ?? [], true);
  const palette = useBrowserPalette();
  const asks = useMemo(
    () => (profile == null ? [] : profileAsks(pendingAction, profile)),
    [pendingAction, profile],
  );
  const askNames = useMemo(
    () =>
      new Set(
        (live?.state?.profiles ?? [])
          .filter((candidate) => profileAsks(pendingAction, candidate).length > 0)
          .map((candidate) => candidate.name),
      ),
    [pendingAction, live?.state],
  );
  const payload = pendingAction?.payload.type === 'tool_approval' ? pendingAction.payload : null;
  const answerable = payload != null && isAllBrowserAction(payload);

  // A link or a push that asked for a profile (by its mount name or its host name), its screen and a question.
  const state = live?.state ?? null;
  const select = live?.select;
  useEffect(() => {
    if (intent == null || state == null || select == null) {
      return;
    }
    const target = state.profiles.find(
      (candidate) =>
        candidate.name === intent.profile || candidate.handoffProfile === intent.profile,
    );
    const away = shownScreen.current != null && shownScreen.current !== target?.name;
    if (target != null && !(intent.auto === true && away)) {
      select({ profile: target.name });
      setAskFocus(intent.ask);
      if (intent.control && target.handoffProfile != null) {
        setReleased(null);
        setStartedOff(target.running ? null : target.name);
        // Full screen only when the person asked (a tap, a push, a link); a handoff the head brought forward opens in the panel.
        setTookControl(intent.auto !== true);
        setControlling((previous) => new Set(previous).add(target.name));
      }
    }
    onIntentUsed?.();
  }, [intent, state, select, onIntentUsed]);

  const shownName = profile?.name;
  useEffect(() => setHandedBack(null), [shownName]);
  useEffect(() => setPoster(null), [shownName]);

  // The person's own handoff is shown as their screen, also after a reload; and once it is over the flag is forgotten.
  const mine = profile != null && profile.running && profile.handoffBy === 'person';
  useEffect(() => {
    if (released != null && profile != null && profile.name === released && !profile.handoff) {
      setReleased(null);
    }
  }, [released, profile]);

  // The screen on show stays chosen: with no choice made, the default follows whichever profile runs first.
  const onShow =
    profile != null &&
    profile.handoffProfile != null &&
    (controlling.has(profile.name) || (mine && released !== profile.name))
      ? profile.name
      : null;
  shownScreen.current = onShow;
  const chosenName = live?.selection?.profile;
  // A tapped push or link not yet followed names the profile: pinning the one on screen now would undo it.
  const asked = intent != null && intent.auto !== true;
  useEffect(() => {
    if (!asked && onShow != null && chosenName !== onShow) {
      select?.({ profile: onShow });
    }
  }, [asked, onShow, chosenName, select]);

  // A handoff that ended while its screen was not on show is no longer taken: going back would start a new one and take the browser.
  const heldBefore = useRef<ReadonlySet<string>>(new Set<string>());
  const over = useRef(new Set<string>());
  useEffect(() => {
    const held = new Set(
      (state?.profiles ?? []).filter((entry) => entry.handoff).map((entry) => entry.name),
    );
    for (const name of heldBefore.current) {
      if (!held.has(name)) {
        over.current.add(name);
      }
    }
    heldBefore.current = held;
    const gone = [...over.current].filter((name) => held.has(name) || name !== onShow);
    if (gone.length === 0) {
      return;
    }
    const ended = gone.filter((name) => !held.has(name));
    for (const name of gone) {
      over.current.delete(name);
    }
    if (ended.length > 0) {
      setControlling((previous) => new Set([...previous].filter((name) => !ended.includes(name))));
    }
  }, [state, onShow]);

  /** The profile a banner tap chose: its chip takes the focus once it is drawn as chosen. */
  const focusChip = useRef<string | null>(null);
  useEffect(() => {
    if (focusChip.current != null && focusChip.current === shownName) {
      chipRefs.current.get(shownName)?.focus();
      focusChip.current = null;
    }
  });

  if (live == null) {
    return null;
  }
  const untitled = localize('com_ui_browser_live_tab_untitled');

  if (state == null || profile == null) {
    const unreachable = live.status === 'reconnecting' || live.status === 'unavailable';
    // Unreachable is a fact to read at once; connecting is a wait, drawn as one: the mark, and the sentence once it
    // has lasted.
    if (!unreachable) {
      return (
        <div data-testid="browser-live-status" className="min-h-0 flex-1">
          <Loading label={localize('com_ui_browser_live_connecting')} />
        </div>
      );
    }
    return (
      <div role="status" data-testid="browser-live-status" className="min-h-0 flex-1">
        <p className="text-text-secondary m-0 px-4 pt-4 text-sm">
          {localize('com_ui_browser_live_unreachable')}
        </p>
      </div>
    );
  }

  const profiles = state.profiles;
  /** Arrow keys, Home and End move between the chips and choose the one they land on, as a tab list does. */
  const onChipKeyDown = (event: ReactKeyboardEvent<HTMLDivElement>) => {
    const at = profiles.findIndex((candidate) => candidate.name === profile.name);
    const targets: Record<string, number> = {
      ArrowRight: (at + 1) % profiles.length,
      ArrowLeft: (at - 1 + profiles.length) % profiles.length,
      Home: 0,
      End: profiles.length - 1,
    };
    if (at < 0 || !Object.hasOwn(targets, event.key)) {
      return;
    }
    event.preventDefault();
    const next = profiles[targets[event.key]];
    live.select({ profile: next.name });
    chipRefs.current.get(next.name)?.focus();
  };

  const name = profileLabel(profile, i18n.language);
  const picture = tab == null ? undefined : pictures.get(tab.id);
  const showScreen = onShow != null;
  /** Every profile that waits for the person: a question of the assistant, or a handoff somebody asked them to take. */
  const waitingNames = new Set([...askNames, ...handoffs]);
  const elsewhere = profiles.filter(
    (candidate) => candidate.name !== profile.name && waitingNames.has(candidate.name),
  );
  let emptyKey: TranslationKeys = 'com_ui_browser_live_empty_no_picture';
  if (!profile.running) {
    emptyKey = 'com_ui_browser_live_empty_off';
  } else if (tab == null) {
    emptyKey = 'com_ui_browser_live_empty_no_tab';
  } else if (isBlankTab(tab)) {
    emptyKey = 'com_ui_browser_live_empty_blank';
  } else if (!profile.pictures) {
    emptyKey = 'com_ui_browser_live_empty_pictures_off';
  }
  const hiddenTitle = localize('com_ui_browser_live_tab_hidden');
  const blankTitle = localize('com_ui_browser_live_tab_blank');
  const withheld = tab?.withheld != null;
  const showPicture = picture != null && !withheld;
  const ratio = ratios[profile.name] ?? DEFAULT_RATIO;
  // Driving: the edge is for a page the assistant is acting on, not one it is waiting on the person for.
  const driving =
    driven.includes(profile.name) &&
    !approvals.includes(profile.name) &&
    !handoffs.includes(profile.name);

  const chips = (
    <div
      role="tablist"
      aria-label={localize('com_ui_browser_live_profiles')}
      onKeyDown={onChipKeyDown}
      className="border-border-light flex shrink-0 flex-wrap gap-1.5 border-b px-3 py-2.5"
    >
      {profiles.map((candidate) => {
        const selected = candidate.name === profile.name;
        const label = profileLabel(candidate, i18n.language);
        const waiting = waitingNames.has(candidate.name);
        return (
          <button
            key={candidate.name}
            ref={(node) => {
              if (node == null) {
                chipRefs.current.delete(candidate.name);
              } else {
                chipRefs.current.set(candidate.name, node);
              }
            }}
            type="button"
            role="tab"
            id={`${chipsId}-${candidate.name}`}
            aria-selected={selected}
            aria-controls={panelId}
            tabIndex={selected ? 0 : -1}
            data-waiting={waiting ? 'true' : undefined}
            aria-label={[
              candidate.running
                ? localize(
                    candidate.tabs.length === 1
                      ? 'com_ui_browser_live_chip_running_one'
                      : 'com_ui_browser_live_chip_running_other',
                    { 0: label, count: candidate.tabs.length },
                  )
                : localize('com_ui_browser_live_chip_off', { 0: label }),
              waiting ? localize('com_ui_browser_live_state_waiting') : null,
            ]
              .filter(Boolean)
              .join(', ')}
            data-profile={candidate.name}
            data-running={candidate.running ? 'true' : 'false'}
            onClick={() => live.select({ profile: candidate.name })}
            className={cn(
              'motion-safe:duration-motion-fast motion-safe:animate-in motion-safe:fade-in flex min-h-8 items-center gap-1.5 rounded-md border px-2.5 py-1 text-xs motion-safe:transition-colors',
              selected
                ? 'border-border-xheavy bg-surface-secondary text-text-primary font-medium'
                : 'border-border-medium text-text-secondary hover:bg-surface-hover',
              'focus-visible:ring-ring-primary focus-visible:ring-2 focus-visible:outline-none',
            )}
          >
            <span
              aria-hidden="true"
              data-testid="browser-live-chip-dot"
              className={cn(
                'motion-safe:duration-motion-fast size-1.5 shrink-0 rounded-full motion-safe:transition-colors',
                waiting && 'bg-status-warning',
                !waiting && (candidate.running ? 'bg-status-success' : 'bg-border-heavy'),
              )}
            />
            <span aria-hidden="true">
              {candidate.running
                ? `${label} · ${candidate.tabs.length}`
                : `${label} · ${localize('com_ui_browser_live_off')}`}
            </span>
          </button>
        );
      })}
    </div>
  );

  // Always mounted, so that what appears in it is announced.
  const banner = (
    <div
      aria-live="polite"
      data-testid="browser-live-waiting"
      className={
        elsewhere.length > 0
          ? 'border-status-warning-border bg-status-warning-subtle text-status-warning flex shrink-0 flex-wrap items-center gap-x-2 gap-y-1 border-b px-3 py-1.5 text-xs'
          : 'sr-only'
      }
    >
      {elsewhere.length > 0 && <span>{localize('com_ui_browser_live_waiting_in')}</span>}
      {elsewhere.map((candidate) => (
        <button
          key={candidate.name}
          type="button"
          onClick={() => {
            focusChip.current = candidate.name;
            live.select({ profile: candidate.name });
          }}
          className={cn(
            'min-h-8 rounded-md px-1 font-medium underline underline-offset-2',
            FOCUS_RING,
          )}
        >
          {profileLabel(candidate, i18n.language)}
        </button>
      ))}
    </div>
  );

  if (showScreen && profile.handoffProfile != null) {
    return (
      <>
        {!typing && chips}
        {!typing && banner}
        <div
          role="tabpanel"
          id={panelId}
          aria-labelledby={`${chipsId}-${profile.name}`}
          className="flex min-h-0 flex-1 flex-col"
        >
          <ScreenView
            key={profile.name}
            profile={profile.handoffProfile}
            label={name}
            startsBrowser={startedOff === profile.name}
            held={profile.handoff}
            poster={poster ?? undefined}
            initialFullscreen={tookControl && controlling.has(profile.name)}
            onKeyboard={setTyping}
            onRelease={() => {
              setControlling((previous) => {
                const next = new Set(previous);
                next.delete(profile.name);
                return next;
              });
              setTookControl(false);
              setPoster(null);
              setReleased(profile.name);
              setHandedBack(profile.name);
            }}
          />
        </div>
      </>
    );
  }

  return (
    <>
      <div
        className="min-h-0 flex-1 overflow-y-auto overscroll-contain"
        data-testid="browser-live-scroll"
      >
        {chips}
        {banner}

        <div role="tabpanel" id={panelId} aria-labelledby={`${chipsId}-${profile.name}`}>
          <PanelActivity conversationId={conversationId} profile={profile.name} />
          <AskStack
            scope={{ profile: profile.handoffProfile ?? profile.name }}
            focusId={askFocus}
            className="px-3 pt-2.5"
          />
          {asks.length > 0 && (
            <div className="px-3 pt-2.5" data-testid="browser-live-asks">
              {asks.map((ask) => (
                <div key={ask.id} className="[&>div]:mx-0">
                  <QuestionBand
                    ask={ask}
                    actionId={pendingAction?.actionId ?? ''}
                    answerable={answerable}
                    conversationId={conversationId}
                  />
                </div>
              ))}
            </div>
          )}

          <div
            className={cn(
              'bg-surface-secondary relative m-3 mb-0 w-full max-w-[calc(100%-1.5rem)] overflow-hidden rounded-md border',
              'motion-safe:duration-motion-enter motion-safe:transition-[border-color,box-shadow]',
              // Where the assistant acts: a light runs round a blue edge while it drives this profile (still under reduced motion).
              driving
                ? 'browser-edge-running border-status-info-border ring-status-info-border ring-1 ring-inset'
                : 'border-border-light ring-0',
            )}
            style={{ aspectRatio: String(ratio) }}
            data-testid="browser-live-picture"
            data-driving={driving ? 'true' : 'false'}
          >
            <CrossfadeImage
              src={showPicture ? picture : undefined}
              alt={localize('com_ui_browser_live_picture_alt')}
              className="object-contain object-top"
              onRatio={(next) =>
                setRatios((previous) =>
                  Math.abs((previous[profile.name] ?? 0) - next) < 0.01
                    ? previous
                    : { ...previous, [profile.name]: next },
                )
              }
            />
            {showPicture ? (
              tab?.picture != null && (
                <AgeChip
                  state={state}
                  receivedAt={live.receivedAt}
                  at={tab.picture.at}
                  front={tab.front}
                />
              )
            ) : (
              <p
                data-testid="browser-live-empty"
                className="text-text-secondary absolute inset-0 m-0 flex flex-col items-center justify-center gap-2 px-4 text-center text-xs"
              >
                {withheld && <EyeOff className="text-text-tertiary size-5" aria-hidden="true" />}
                {tab?.withheld != null
                  ? localize('com_ui_browser_live_empty_withheld', {
                      0: localize(WITHHELD_KEY[tab.withheld]),
                    })
                  : localize(emptyKey)}
              </p>
            )}
          </div>

          <section
            aria-labelledby={`${chipsId}-tabs`}
            className="border-border-light border-b px-3 py-2.5"
          >
            <h3
              id={`${chipsId}-tabs`}
              className="text-text-tertiary mb-1.5 text-[11px] font-medium tracking-wide uppercase"
            >
              {localize('com_ui_browser_live_tabs_of', { 0: name })}
            </h3>
            {profile.tabs.length === 0 ? (
              <p className="text-text-secondary m-0 text-xs">
                {localize(
                  profile.running ? 'com_ui_browser_live_no_tabs' : 'com_ui_browser_live_empty_off',
                )}
              </p>
            ) : (
              <ul
                className="m-0 grid list-none grid-cols-[repeat(auto-fill,minmax(8rem,1fr))] gap-2 p-0"
                data-testid="browser-live-tabs"
              >
                {profile.tabs.map((candidate) => {
                  const selected = candidate.id === tab?.id;
                  return (
                    <li
                      key={candidate.id}
                      className="motion-safe:duration-motion-enter motion-safe:animate-in motion-safe:fade-in min-w-0"
                    >
                      <button
                        type="button"
                        aria-current={selected ? 'true' : undefined}
                        data-tab={candidate.id}
                        onClick={() => live.select({ profile: profile.name, tabId: candidate.id })}
                        className={cn(
                          'motion-safe:duration-motion-fast flex w-full flex-col gap-1 rounded-md border p-1.5 text-left text-xs motion-safe:transition-colors',
                          selected
                            ? 'border-border-xheavy bg-surface-secondary'
                            : 'hover:bg-surface-hover border-transparent',
                          FOCUS_RING,
                        )}
                      >
                        <Thumb
                          src={pictures.get(candidate.id)}
                          tab={candidate}
                          untitled={untitled}
                        />
                        <span className="flex items-center gap-1.5">
                          {isBlankTab(candidate) ? (
                            <BlankTabIcon />
                          ) : (
                            <Logo
                              logo={siteLogo(
                                profile.name,
                                candidate.url,
                                candidate.withheld === 'private',
                              )}
                              name={
                                hostOfUrl(candidate.url) ||
                                tabTitle(candidate, untitled, hiddenTitle, blankTitle)
                              }
                              hue={hostOfUrl(candidate.url) || undefined}
                              size="xs"
                              palette={palette}
                            />
                          )}
                          <span className="text-text-primary block min-w-0 truncate font-medium">
                            {tabTitle(candidate, untitled, hiddenTitle, blankTitle)}
                          </span>
                        </span>
                        <span className="text-text-tertiary block truncate text-[11px]">
                          {isBlankTab(candidate)
                            ? '\u00a0'
                            : hostOfUrl(candidate.url) || candidate.url}
                        </span>
                        <Badge tab={candidate} />
                      </button>
                    </li>
                  );
                })}
              </ul>
            )}
          </section>

          {tab != null && (
            <History history={tab.history} profile={profile.name} palette={palette} />
          )}
        </div>
      </div>
      <ControlFooter
        key={profile.name}
        profile={profile}
        ended={handedBack === profile.name}
        onTake={() => {
          if (chosenName !== profile.name) {
            live.select({ profile: profile.name });
          }
          setReleased(null);
          setHandedBack(null);
          setPoster(showPicture ? (picture ?? null) : null);
          setStartedOff(profile.running ? null : profile.name);
          setTookControl(true);
          setControlling((previous) => new Set(previous).add(profile.name));
        }}
      />
    </>
  );
}
