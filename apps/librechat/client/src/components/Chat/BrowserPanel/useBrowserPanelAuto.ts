/**
 * TENANT-ONLY. Never goes upstream: see librechat/FORK.md in the Vera repo.
 *
 * The head opens and closes the browser panel by itself, reading the activity state
 * (`hooks/Activity`) and applying the decision row of 2026-12-01 (`autoModel.ts`). Mounted once, in `Presentation`, inside the
 * browser provider and the right panel slot. It never takes a picture itself and never touches a browser: it only chooses
 * whether the panel is on screen, and the panel's own rules (capture only while it is open, withheld frames, the closed host
 * list) stay as they were.
 *
 *   - What it opens is marked (`store.rightPanelAuto`), and neither its opening nor its closing is written to the remembered
 *     choice: the person's own persisted open or closed stays what they last chose.
 *   - A person who closes the panel while a turn runs is obeyed until the next turn: nothing reopens it, an approval waits
 *     in the chat and the header's browser button turns amber instead.
 *   - It never takes the slot from a subagent's thread: the header's button says the browser is in use.
 *   - On a phone nothing rises by itself: a strip above the composer says a browser is in use, and a tap opens the sheet.
 */
import { useContext, useEffect, useRef } from 'react';
import { Constants } from 'librechat-data-provider';
import { useRecoilState, useRecoilValue, useSetRecoilState } from 'recoil';
import { useAtomValue } from 'jotai';
import { activeSubagentPanel } from '@librechat/chat/react';
import { useActivity } from '~/hooks/Activity';
import { useOptionalRightPanel } from '~/components/RightPanel/RightPanelContext';
import store from '~/store';
import { announceAutoPanelChange } from '~/store/rightPanel';
import { BrowserLiveContext } from './BrowserLiveContext';
import { baselineOf, browserWorkOver, waitingKeys, wantOf } from './autoModel';
import type { TurnBaseline } from './autoModel';

export default function useBrowserPanelAuto(): void {
  const live = useContext(BrowserLiveContext);
  const mode = useOptionalRightPanel()?.mode;
  const conversationId = useRecoilValue(store.conversationIdByIndex(0)) ?? Constants.NEW_CONVO;
  const state = useActivity(conversationId);
  const [panel, setPanel] = useRecoilState(store.rightPanel);
  const [auto, setAuto] = useRecoilState(store.rightPanelAuto);
  const setIntent = useSetRecoilState(store.rightPanelIntent);
  const [strip, setStrip] = useRecoilState(store.browserStrip);

  const available = live != null;
  /** A subagent's thread the person is reading holds the slot: the header's browser button says what the browser is doing. */
  const reading = useAtomValue(activeSubagentPanel)?.host === 'conversation';
  const open = panel === 'browser';
  /** The questions the person opened hold the slot as a subagent's thread does: the browser does not take it from under them. */
  const answering = panel === 'questions';
  /** The turn the person closed the panel in, while it ran; nothing opens it again until the next turn. */
  const held = useRef<number | null>(null);
  const handledDrive = useRef<number | null>(null);
  const handledAttention = useRef(new Set<string>());
  /** The head's own close is on its way: the next open to closed change is not the person's. */
  const selfClose = useRef(false);
  const wasOpen = useRef(open);
  const latest = useRef(state);
  latest.current = state;
  /** The feed's word on this chat's own profiles when its last turn ended; read during the render the turn ends in. */
  const baseline = useRef<TurnBaseline | null>(null);
  const feed = live?.activity ?? null;
  if (state.submitting) {
    baseline.current = null;
  } else if (baseline.current == null) {
    baseline.current = baselineOf(state, feed);
  }

  // The person closing the panel in the middle of a turn: held until the next one. The head's own close is told apart by the mark.
  useEffect(() => {
    if (wasOpen.current && !open) {
      if (selfClose.current) {
        selfClose.current = false;
      } else if (latest.current.submitting) {
        held.current = latest.current.turn;
      }
    }
    wasOpen.current = open;
  }, [open]);

  // The turn ended: what the person closed during it is theirs no more than that turn.
  useEffect(() => {
    if (!state.submitting) {
      held.current = null;
    }
  }, [state.submitting]);

  // Opening: the first browser call of a turn, a browser approval, a handoff for the person.
  useEffect(() => {
    const waiting = waitingKeys(state);
    for (const key of handledAttention.current) {
      if (!waiting.has(key)) {
        handledAttention.current.delete(key);
      }
    }
    const want = wantOf(state, handledAttention.current);
    if (want == null) {
      return;
    }
    if (want.kind === 'driving') {
      if (handledDrive.current === state.turn) {
        return;
      }
      handledDrive.current = state.turn;
    } else if (want.key != null) {
      handledAttention.current.add(want.key);
    }
    if (!available) {
      return;
    }
    // The person closed it during this turn, or is reading a subagent or answering: the browser button says so instead.
    if (held.current === state.turn || ((reading || answering) && mode !== 'sheet')) {
      return;
    }
    if (mode === 'sheet') {
      if (!open) {
        setStrip({
          profile: want.profile,
          kind: want.kind === 'driving' ? 'driving' : 'attention',
        });
      }
      return;
    }
    setIntent({
      browser: { profile: want.profile, control: want.control, ask: null, auto: true },
      stamp: Date.now(),
    });
    if (!open) {
      announceAutoPanelChange();
      setAuto(true);
      setPanel('browser');
    }
    // Only a new want acts: the panel and the mode are read as they are when it arrives.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [state, available]);

  // The sheet takes over from the strip: whoever opened it.
  useEffect(() => {
    if (open && strip != null) {
      setStrip(null);
    }
  }, [open, strip, setStrip]);

  // What the head opened is closed the moment the browser work is over; one the person opened never is.
  const headOpened = (open && auto) || strip != null;
  const settled = headOpened && browserWorkOver(state, feed, baseline.current ?? new Map());
  useEffect(() => {
    if (!settled) {
      return;
    }
    setStrip(null);
    if (open && auto) {
      selfClose.current = true;
      announceAutoPanelChange();
      setPanel(null);
    }
    // `open` and `auto` are what this closes; a change of them while settled is not a new settling.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [settled]);

  // Once the panel is gone, so is the mark: the next time it opens it is the person's unless the head says otherwise.
  useEffect(() => {
    if (!open && auto) {
      setAuto(false);
    }
  }, [open, auto, setAuto]);
}
