/**
 * TENANT-ONLY. Never goes upstream: see librechat/FORK.md in the Vera repo.
 *
 * The person's own screen of a Chrome profile, inside the head: a noVNC client on the head's same-origin WebSocket
 * (`useScreenSession.ts` has the ticket, the socket and the reconnects), fitted to the panel, with a toolbar of real buttons:
 * "I'm done" (the one primary action), zoom and pan, the on-screen keyboard and a paste into the remote clipboard.
 *
 * Touch is noVNC's own gesture layer: a tap is a left click, a long press a right click, a two-finger drag a wheel. Its
 * pinch is a remote Ctrl+wheel (it zooms the page on the remote screen, never this view), so it cannot fight the
 * fit-to-panel scale; zooming THIS view is the Zoom toggle (scale off, one finger pans). A desktop uses the mouse and the
 * keyboard natively. Keys typed in the screen never reach the panel: an Escape there is the remote's.
 *
 * While the screen starts it is not a black box: the last picture of the page the person was looking at (`poster`) stays,
 * dimmed, with a small pill saying what is happening (the brand's mark and the step's sentence), and gives way to the live
 * screen when its first frame is drawn. Without a picture the wait is the mark and its sentence on the plain box, as everywhere.
 */
import { useContext, useEffect, useRef, useState } from 'react';
import type { FormEvent, KeyboardEvent as ReactKeyboardEvent } from 'react';
import { ClipboardPaste, Keyboard, Maximize2, Minimize2, ZoomIn } from 'lucide-react';
import { useLocalize } from '~/hooks';
import { InlineMark, Loading } from '~/components/Loading';
import { AuthContext } from '~/hooks/AuthContext';
import { ChatContext } from '~/Providers/ChatContext';
import { cn } from '~/utils';
import { applyZoom, MAX_RETRIES, useScreenSession } from './useScreenSession';
import { useRemoteFit } from './useRemoteFit';

/** How long the poster stays under the live screen while it fades out: the product's `enter` duration. */
const POSTER_FADE_MS = 200;

/** True while `active` and for `ms` after it stops: what a fade-out needs to stay mounted for. */
function useLingering(active: boolean, ms: number): boolean {
  const [lingering, setLingering] = useState(active);
  useEffect(() => {
    if (active) {
      setLingering(true);
      return undefined;
    }
    const timer = window.setTimeout(() => setLingering(false), ms);
    return () => window.clearTimeout(timer);
  }, [active, ms]);
  return active || lingering;
}

const FOCUS_RING =
  'focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring-primary focus-visible:ring-offset-2';
const TOUCH_TARGET = '[@media(pointer:coarse)]:min-h-11 [@media(pointer:coarse)]:min-w-11';
const PRIMARY_BUTTON = cn(
  'min-h-9 rounded-md border border-text-primary bg-text-primary px-3 text-sm font-medium text-surface-primary',
  'hover:opacity-90 disabled:cursor-not-allowed disabled:border-border-medium disabled:bg-surface-tertiary disabled:text-text-tertiary disabled:opacity-100',
  FOCUS_RING,
  TOUCH_TARGET,
);
const SECONDARY_BUTTON = cn(
  'min-h-9 rounded-md border border-border-medium bg-transparent px-3 text-sm font-medium text-text-primary',
  'hover:bg-surface-hover disabled:cursor-not-allowed disabled:text-text-tertiary',
  FOCUS_RING,
  TOUCH_TARGET,
);
const ICON_BUTTON = cn(
  'grid size-9 place-items-center rounded-md border border-border-medium text-text-secondary',
  'hover:bg-surface-hover hover:text-text-primary aria-pressed:border-text-primary aria-pressed:bg-surface-tertiary aria-pressed:text-text-primary',
  'disabled:cursor-not-allowed disabled:text-text-tertiary',
  FOCUS_RING,
  TOUCH_TARGET,
);

/** X11 keysyms of the keys an on-screen keyboard sends as keys rather than as text. */
const SPECIAL_KEYSYMS: Record<string, number> = {
  Backspace: 0xff08,
  Tab: 0xff09,
  Enter: 0xff0d,
  Escape: 0xff1b,
  Delete: 0xffff,
  Home: 0xff50,
  ArrowLeft: 0xff51,
  ArrowUp: 0xff52,
  ArrowRight: 0xff53,
  ArrowDown: 0xff54,
  End: 0xff57,
  PageUp: 0xff55,
  PageDown: 0xff56,
};
const KEYSYM_BACKSPACE = SPECIAL_KEYSYMS.Backspace;
const KEYSYM_RETURN = SPECIAL_KEYSYMS.Enter;
/** What the hidden input always holds, so a Backspace on a phone keyboard has something to delete and still reports. */
const SENTINEL = ' ';

/** Never let a key typed in the screen reach the panel around it (its Escape closes it). */
const keepKeys = (event: ReactKeyboardEvent<HTMLElement>) => event.stopPropagation();

export default function ScreenView({
  profile,
  label,
  startsBrowser = false,
  held = false,
  poster,
  onKeyboard,
  onRelease,
  page,
  initialFullscreen = false,
}: {
  /** The host's mount name of the profile: what the session connects to, never shown. */
  profile: string;
  /** The profile's label in the reader's language: the only name the screen shows or announces. */
  label: string;
  /** The profile's browser is off and taking control starts it: the status says so while it comes up. */
  startsBrowser?: boolean;
  /** The panel's stream says a handoff is already held on this profile: the session asks for its ticket first, and otherwise starts the handoff at once. */
  held?: boolean;
  /** The last picture of the page (an object URL the panel took when control was asked for), drawn under the starting state until the screen's first frame. */
  poster?: string;
  /** Told whenever the on-screen keyboard opens or closes: the panel gives its room to the screen while it is up. */
  onKeyboard?: (open: boolean) => void;
  onRelease: () => void;
  /** The web page the window opens on when this view starts the handoff. */
  page?: string;
  /** Open in full screen (with the remote fit), for a person who just took control from the panel; leaving works as ever. */
  initialFullscreen?: boolean;
}) {
  const localize = useLocalize();
  const token = useContext(AuthContext)?.token;
  const conversationId = useContext(ChatContext)?.conversation?.conversationId;
  const [zoom, setZoom] = useState(false);
  /**
   * Full screen is a fixed layer over the viewport, not the browser's Fullscreen API: that API ends on Escape, a key the
   * remote page may want, and has no iPhone support. Here Escape reaches the page, and the way out is the button.
   */
  const [fullscreen, setFullscreen] = useState(initialFullscreen);
  const [coarse] = useState(() => window.matchMedia?.('(pointer: coarse)').matches === true);
  const session = useScreenSession({
    profile,
    token,
    conversationId: conversationId ?? undefined,
    page,
    held,
    zoom,
    coarse,
  });
  const { state, targetRef, rfbRef, doneBusy, doneError, asked } = session;
  const live = state.phase === 'live';
  // Full screen also asks the host for a desktop and a window of the layer's size (and gives them back), so the remote page is
  // drawn at the viewport's size and not scaled up.
  const remote = useRemoteFit({
    profile,
    token,
    active: fullscreen && state.phase !== 'ended' && state.phase !== 'error',
    live,
    targetRef,
  });
  // The layer changes size, not the session: noVNC follows its box, and the keys go back to the remote page.
  useEffect(() => {
    if (live) {
      rfbRef.current?.focus({ preventScroll: true });
    }
    // Only a change of the layer moves focus.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [fullscreen]);

  const [keyboardOpen, setKeyboardOpen] = useState(false);
  const [pasteOpen, setPasteOpen] = useState(false);
  const [pasted, setPasted] = useState(false);
  useEffect(() => {
    onKeyboard?.(keyboardOpen);
    // Gone with the screen: the room it took goes back.
    return () => onKeyboard?.(false);
    // The parent's setter is all it does with this.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [keyboardOpen]);
  const keyboardRef = useRef<HTMLInputElement>(null);
  const pasteRef = useRef<HTMLTextAreaElement>(null);
  const composing = useRef(false);
  const justComposed = useRef<string | null>(null);

  const toggleZoom = () => {
    const next = !zoom;
    setZoom(next);
    if (rfbRef.current != null) {
      applyZoom(rfbRef.current, next);
    }
  };

  const sendText = (text: string) => {
    const rfb = rfbRef.current;
    for (const char of text) {
      const point = char.codePointAt(0) ?? 0;
      if (char === '\n') {
        rfb?.sendKey(KEYSYM_RETURN, null);
      } else if (point !== 0) {
        rfb?.sendKey(point < 0x100 ? point : 0x01000000 + point, null);
      }
    }
  };

  const resetKeyboard = () => {
    const input = keyboardRef.current;
    if (input != null) {
      input.value = SENTINEL;
      input.setSelectionRange(SENTINEL.length, SENTINEL.length);
    }
  };

  const toggleKeyboard = () => {
    if (keyboardOpen) {
      keyboardRef.current?.blur();
      setKeyboardOpen(false);
      return;
    }
    setKeyboardOpen(true);
    // Focus inside the tap itself: a phone only raises its keyboard for a focus the person's gesture caused.
    keyboardRef.current?.focus();
    resetKeyboard();
  };

  const onKeyboardKeyDown = (event: ReactKeyboardEvent<HTMLInputElement>) => {
    event.stopPropagation();
    const keysym = SPECIAL_KEYSYMS[event.key];
    if (keysym != null && !composing.current && !event.ctrlKey && !event.metaKey) {
      event.preventDefault();
      rfbRef.current?.sendKey(keysym, null);
    }
  };

  const onKeyboardBeforeInput = (event: FormEvent<HTMLInputElement>) => {
    const native = event.nativeEvent as InputEvent;
    if (composing.current) {
      return;
    }
    // A phone's keyboard reports Backspace and Enter only here (its keydown is "Unidentified").
    if (native.inputType === 'deleteContentBackward') {
      event.preventDefault();
      rfbRef.current?.sendKey(KEYSYM_BACKSPACE, null);
    } else if (native.inputType === 'insertLineBreak' || native.inputType === 'insertParagraph') {
      event.preventDefault();
      rfbRef.current?.sendKey(KEYSYM_RETURN, null);
    }
  };

  const onKeyboardInput = (event: FormEvent<HTMLInputElement>) => {
    const native = event.nativeEvent as InputEvent;
    if (composing.current || native.isComposing) {
      return;
    }
    const data = native.data;
    if (data != null && data !== '' && data !== justComposed.current) {
      sendText(data);
    }
    justComposed.current = null;
    resetKeyboard();
  };

  const onCompositionEnd = (event: { data: string }) => {
    composing.current = false;
    if (event.data !== '') {
      sendText(event.data);
      justComposed.current = event.data;
      window.setTimeout(() => {
        justComposed.current = null;
      }, 0);
    }
    resetKeyboard();
  };

  const sendClipboard = (text: string) => {
    if (text === '') {
      return;
    }
    rfbRef.current?.clipboardPasteFrom(text);
    setPasted(true);
    setPasteOpen(false);
  };

  const paste = async () => {
    setPasted(false);
    try {
      sendClipboard(await navigator.clipboard.readText());
    } catch {
      // Not permitted (or no clipboard API): a field the person pastes into themselves.
      setPasteOpen(true);
    }
  };

  let status: string;
  if (state.phase === 'starting') {
    status = localize(startsBrowser ? 'com_ui_screen_starting_browser' : 'com_ui_screen_starting', {
      profile: label,
    });
  } else if (state.phase === 'connecting') {
    status =
      state.attempt > 0
        ? localize('com_ui_screen_reconnecting', { attempt: state.attempt, max: MAX_RETRIES })
        : localize('com_ui_screen_connecting');
  } else if (state.phase === 'live') {
    status = localize(doneBusy ? 'com_ui_screen_returning' : 'com_ui_screen_live', {
      profile: label,
    });
  } else if (state.phase === 'ended') {
    status = localize('com_ui_screen_ended');
  } else if (state.failure === 'refused') {
    status =
      state.reason != null
        ? localize('com_ui_screen_refused', { reason: state.reason })
        : localize('com_ui_screen_refused_plain');
  } else {
    status = localize('com_ui_screen_unreachable');
  }
  const note =
    doneError != null ? localize('com_ui_screen_done_error', { reason: doneError }) : null;
  // Connected is not yet seen: the screen is waiting until its first frame is drawn, and says so in the words of the step it is in.
  const waiting =
    state.phase === 'starting' || state.phase === 'connecting' || (live && !state.framed);
  const waitingLabel = live ? localize('com_ui_screen_connecting') : status;
  // Only for the first connection: after a drop the picture is as old as the take-control, and the connect that follows a retry starts from attempt 0 again.
  const showPoster = poster != null && waiting && state.attempt === 0 && !session.recovered;
  const posterMounted = useLingering(showPoster, POSTER_FADE_MS);

  return (
    <section
      className={cn(
        'bg-surface-primary text-text-primary flex min-h-0 flex-col',
        fullscreen ? 'fixed inset-x-0 top-0 z-[300] h-[var(--app-height,100dvh)]' : 'h-full',
      )}
      data-testid="screen-view"
      data-screen-view=""
      data-fullscreen={fullscreen ? 'true' : 'false'}
      data-remote-fit={remote}
      // In full screen the whole layer keeps its Escape from the panel behind it (the toolbar's Escape leaves full screen).
      data-screen-focus={fullscreen ? '' : undefined}
      data-phase={state.phase}
      onKeyDown={(event) => {
        // Only a key pressed on the toolbar leaves full screen; a key in the remote screen never gets here (`keepKeys`).
        if (fullscreen && event.key === 'Escape') {
          event.stopPropagation();
          setFullscreen(false);
        }
      }}
    >
      <div
        role="application"
        aria-label={localize('com_ui_screen_title', { profile: label })}
        data-screen-focus=""
        onKeyDown={keepKeys}
        onKeyUp={keepKeys}
        className="border-border-light bg-surface-secondary focus-within:ring-ring-primary relative min-h-0 flex-1 overflow-hidden border-b focus-within:ring-2 focus-within:ring-inset"
      >
        <div ref={targetRef} className="absolute inset-0 touch-none" data-testid="screen-target" />
        {posterMounted && poster != null && (
          <img
            src={poster}
            alt=""
            aria-hidden="true"
            draggable={false}
            data-testid="screen-poster"
            data-visible={showPoster ? 'true' : 'false'}
            className={cn(
              'pointer-events-none absolute inset-0 block size-full object-contain object-center',
              'motion-safe:duration-motion-enter motion-safe:transition-opacity',
              showPoster ? 'opacity-70' : 'opacity-0',
            )}
          />
        )}
        {waiting && showPoster && (
          <div
            role="status"
            aria-busy="true"
            data-testid="screen-loading"
            className="pointer-events-none absolute inset-x-3 bottom-3 flex justify-center"
          >
            <p className="border-border-light bg-surface-primary text-text-primary m-0 flex max-w-full items-center gap-2 rounded-full border px-3 py-1.5 text-xs [overflow-wrap:anywhere]">
              <InlineMark />
              <span className="min-w-0">{waitingLabel}</span>
            </p>
          </div>
        )}
        {waiting && !showPoster && (
          <Loading
            label={waitingLabel}
            testId="screen-loading"
            className="bg-surface-secondary absolute inset-0 min-h-0 p-3"
          />
        )}
        {(state.phase === 'ended' || state.phase === 'error') && (
          <div
            className="bg-surface-secondary absolute inset-0 grid place-items-center p-4"
            data-testid="screen-overlay"
          >
            <div className="flex max-w-xs flex-col items-start gap-3">
              <p
                role="status"
                aria-live="polite"
                data-testid="screen-status"
                className="text-text-primary m-0 text-sm [overflow-wrap:anywhere]"
              >
                {status}
              </p>
              <div className="flex flex-wrap gap-2">
                <button type="button" onClick={session.restart} className={PRIMARY_BUTTON}>
                  {localize(
                    state.phase === 'ended' ? 'com_ui_screen_reconnect' : 'com_ui_screen_retry',
                  )}
                </button>
              </div>
            </div>
          </div>
        )}
        <input
          ref={keyboardRef}
          type="text"
          defaultValue={SENTINEL}
          aria-label={localize('com_ui_screen_keyboard_input')}
          tabIndex={keyboardOpen ? 0 : -1}
          autoCapitalize="off"
          autoComplete="off"
          autoCorrect="off"
          spellCheck={false}
          enterKeyHint="enter"
          onKeyDown={onKeyboardKeyDown}
          onKeyUp={keepKeys}
          onBeforeInput={onKeyboardBeforeInput}
          onInput={onKeyboardInput}
          onCompositionStart={() => {
            composing.current = true;
          }}
          onCompositionEnd={onCompositionEnd}
          onBlur={() => setKeyboardOpen(false)}
          className="pointer-events-none absolute bottom-0 left-0 size-px opacity-0"
        />
      </div>

      <footer className="shrink-0 px-3 py-2.5" data-testid="screen-footer">
        {/* Why the screen was asked for and what to do in it, until "I'm done"; the keyboard takes its room for the screen. */}
        {asked != null && !keyboardOpen && state.phase !== 'ended' && (
          <div
            data-testid="screen-asked"
            className="text-text-primary mb-2 max-h-32 overflow-y-auto text-xs [overflow-wrap:anywhere]"
          >
            <p className="m-0 font-medium">{asked.reason}</p>
            {asked.steps.length > 0 && (
              <ol className="text-text-secondary m-0 mt-1 list-decimal pl-5">
                {asked.steps.map((step, index) => (
                  <li key={index}>{step}</li>
                ))}
              </ol>
            )}
          </div>
        )}
        {/* One sentence, one live region: waiting has the loader's line, ended and error the overlay's. */}
        {!keyboardOpen && live && state.framed && (
          <p
            role="status"
            aria-live="polite"
            data-testid="screen-status"
            className={cn(
              'm-0 mb-2 flex items-center gap-2 text-xs [overflow-wrap:anywhere]',
              'text-status-info font-medium',
            )}
          >
            <span aria-hidden="true" className="bg-status-info size-2 shrink-0 rounded-full" />
            <span className="min-w-0">{status}</span>
          </p>
        )}
        {note != null && (
          <p role="alert" className="text-text-primary m-0 mb-2 text-xs [overflow-wrap:anywhere]">
            {note}
          </p>
        )}
        {pasted && live && (
          <p className="text-text-secondary m-0 mb-2 text-xs">{localize('com_ui_screen_pasted')}</p>
        )}
        {coarse && live && !keyboardOpen && (
          <p className="text-text-secondary m-0 mb-2 text-xs">
            {localize('com_ui_screen_touch_hint')}
          </p>
        )}
        {pasteOpen && live && (
          <div className="mb-2 flex flex-col gap-2">
            <label className="text-text-secondary text-xs" htmlFor="screen-paste-field">
              {localize('com_ui_screen_paste_label')}
            </label>
            <textarea
              id="screen-paste-field"
              ref={pasteRef}
              rows={2}
              onKeyDown={keepKeys}
              className={cn(
                'border-border-medium bg-surface-primary text-text-primary w-full resize-none rounded-md border p-2 text-sm',
                FOCUS_RING,
              )}
            />
            <div className="flex gap-2">
              <button
                type="button"
                onClick={() => sendClipboard(pasteRef.current?.value ?? '')}
                className={SECONDARY_BUTTON}
              >
                {localize('com_ui_screen_paste_send')}
              </button>
              <button
                type="button"
                onClick={() => setPasteOpen(false)}
                className={SECONDARY_BUTTON}
              >
                {localize('com_ui_screen_paste_cancel')}
              </button>
            </div>
          </div>
        )}
        <div
          role="toolbar"
          aria-label={localize('com_ui_screen_toolbar')}
          className="flex flex-wrap items-center gap-2"
        >
          {live ? (
            <button
              type="button"
              onClick={() => void session.done(onRelease)}
              disabled={doneBusy}
              className={PRIMARY_BUTTON}
            >
              {localize(doneBusy ? 'com_ui_screen_done_busy' : 'com_ui_screen_done')}
            </button>
          ) : (
            <button type="button" onClick={onRelease} className={SECONDARY_BUTTON}>
              {localize('com_ui_screen_close')}
            </button>
          )}
          <button
            type="button"
            onClick={() => setFullscreen(!fullscreen)}
            disabled={!live && !fullscreen}
            data-testid="screen-fullscreen"
            className={cn(SECONDARY_BUTTON, 'inline-flex items-center gap-1.5')}
          >
            {fullscreen ? (
              <Minimize2 className="size-4" aria-hidden="true" />
            ) : (
              <Maximize2 className="size-4" aria-hidden="true" />
            )}
            {localize(fullscreen ? 'com_ui_screen_fullscreen_exit' : 'com_ui_screen_fullscreen')}
          </button>
          <button
            type="button"
            aria-pressed={zoom}
            aria-label={localize('com_ui_screen_zoom')}
            title={localize('com_ui_screen_zoom')}
            onClick={toggleZoom}
            disabled={!live}
            className={ICON_BUTTON}
          >
            <ZoomIn className="size-4" aria-hidden="true" />
          </button>
          <button
            type="button"
            aria-pressed={keyboardOpen}
            onMouseDown={(event) => event.preventDefault()}
            aria-label={localize('com_ui_screen_keyboard')}
            title={localize('com_ui_screen_keyboard')}
            onClick={toggleKeyboard}
            disabled={!live}
            className={ICON_BUTTON}
          >
            <Keyboard className="size-4" aria-hidden="true" />
          </button>
          <button
            type="button"
            aria-label={localize('com_ui_screen_paste')}
            title={localize('com_ui_screen_paste')}
            onClick={() => void paste()}
            disabled={!live}
            className={ICON_BUTTON}
          >
            <ClipboardPaste className="size-4" aria-hidden="true" />
          </button>
        </div>
      </footer>
    </section>
  );
}
