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
 *   - A person who closes the panel while a turn runs is obeyed until the next turn: nothing reopens it, a reload of the
 *     page included, and the header's browser button turns amber where the person is waited for.
 *   - It never takes the slot from a subagent's thread: the header's button says the browser is in use.
 *   - On a phone nothing rises by itself: a strip above the composer says a browser is in use, and a tap opens the sheet.
 */
import { useContext, useEffect, useRef } from 'react';
import { Constants } from 'librechat-data-provider';
import { useRecoilState, useRecoilValue, useSetRecoilState } from 'recoil';
import { useAtomValue } from 'jotai';
import { activeSubagentPanel, submissionStartFamily } from '@librechat/chat/react';
import { useActivity } from '~/hooks/Activity';
import { useOptionalRightPanel } from '~/components/RightPanel/RightPanelContext';
import store from '~/store';
import { announceAutoPanelChange } from '~/store/rightPanel';
import { BrowserLiveContext } from './BrowserLiveContext';
import { baselineOf, browserWorkOver, marked, waitingKeys, wantOf } from './autoModel';
import type { TurnBaseline, TurnMarks } from './autoModel';

/**
 * When the person last closed the panel during a turn of a conversation, kept for this tab: a reload resumes the turn and
 * must not undo the close. It covers a run that started before it, so a later generation is not held by it.
 */
const closedKey = (conversationId: string) => `browserPanelClosedAt:${conversationId}`;

export default function useBrowserPanelAuto(): void {
  const live = useContext(BrowserLiveContext);
  const mode = useOptionalRightPanel()?.mode;
  const conversationId = useRecoilValue(store.conversationIdByIndex(0)) ?? Constants.NEW_CONVO;
  const state = useActivity(conversationId);
  /** When the run on screen started, by this page's clock: a send sets it, and so does the resume of one after a reload. */
  const run = useAtomValue(submissionStartFamily(0));
  const [panel, setPanel] = useRecoilState(store.rightPanel);
  const [auto, setAuto] = useRecoilState(store.rightPanelAuto);
  const setIntent = useSetRecoilState(store.rightPanelIntent);
  const [strip, setStrip] = useRecoilState(store.browserStrip);

  const available = live != null;
  /** A subagent's thread the person is reading holds the slot: the header's browser button says what the browser is doing. */
  const reading = useAtomValue(activeSubagentPanel)?.host === 'conversation';
  const open = panel === 'browser';
  /** The questions or a page of the guide the person opened hold the slot as a subagent's thread does: the browser does not take it from under them. */
  const answering = panel === 'questions' || panel === 'guide';
  /** The turn the person closed the panel in, by conversation; nothing opens it again until that one's next turn. */
  const held = useRef<TurnMarks>(new Map());
  /** The turn the panel was already brought forward in for a drive, by conversation. */
  const handledDrive = useRef<TurnMarks>(new Map());
  const handledAttention = useRef(new Set<string>());
  /** The head's own close is on its way: the next open to closed change is not the person's. */
  const selfClose = useRef(false);
  const wasOpen = useRef(open);
  const latest = useRef({ state, conversationId, run });
  latest.current = { state, conversationId, run };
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
      } else if (latest.current.state.submitting) {
        const { conversationId: id, state: current, run: started } = latest.current;
        held.current.set(id, { conversationId: id, turn: current.turn, run: started });
        sessionStorage.setItem(closedKey(id), String(Date.now()));
      }
    }
    wasOpen.current = open;
  }, [open]);

  // The turn ended: what the person closed during it is theirs no more than that turn.
  useEffect(() => {
    if (!state.submitting) {
      held.current.delete(conversationId);
    }
  }, [state.submitting, conversationId]);

  // A new chat takes its id in the middle of its first turn: a close made before is kept under the id a reload will ask for.
  useEffect(() => {
    const mark = held.current.get(Constants.NEW_CONVO);
    const at = sessionStorage.getItem(closedKey(Constants.NEW_CONVO));
    if (conversationId !== Constants.NEW_CONVO && at != null && run != null && mark?.run === run) {
      sessionStorage.setItem(closedKey(conversationId), at);
    }
  }, [conversationId, run]);

  // Opening: the first browser call of a turn, a handoff for the person.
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
    const turn = { conversationId, turn: state.turn, run };
    if (want.kind === 'driving') {
      if (marked(handledDrive.current, turn)) {
        return;
      }
      handledDrive.current.set(conversationId, turn);
    } else if (want.key != null) {
      handledAttention.current.add(want.key);
    }
    if (!available) {
      return;
    }
    // The person closed it during this turn, or is reading a subagent or answering: the browser button says so instead.
    const closedAt = sessionStorage.getItem(closedKey(conversationId));
    const closed =
      marked(held.current, turn) || (closedAt != null && run != null && Number(closedAt) >= run);
    if (closed || ((reading || answering) && mode !== 'sheet')) {
      return;
    }
    if (mode === 'sheet') {
      if (!open) {
        setStrip({ profile: want.profile });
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
  // A new chat that has just taken its id has no activity derived under it yet: that is not work that is over.
  const takingItsId =
    state.turn === 0 &&
    run != null &&
    conversationId !== Constants.NEW_CONVO &&
    handledDrive.current.get(Constants.NEW_CONVO)?.run === run;
  const settled =
    headOpened && !takingItsId && browserWorkOver(state, feed, baseline.current ?? new Map());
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
