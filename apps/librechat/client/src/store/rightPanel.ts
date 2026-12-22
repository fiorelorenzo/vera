/**
 * TENANT-ONLY. Never goes upstream: see librechat/FORK.md in the Vera repo.
 *
 * The right panel slot: one place at the right of the chat holds at most one panel, so which one is a single
 * atom, and opening one closes the other by construction. The browser panel stays remembered open on a desktop, as the
 * left conversations column is (the key the browser panel always used).
 *
 * The head also opens the browser panel by itself while the assistant drives a browser. That is not the
 * person's choice and never becomes the remembered one: the head announces each such change (`announceAutoPanelChange`) just
 * before making it, and the change that follows is not written to the remembered key.
 */
import { atom, selector } from 'recoil';
import settings from './settings';
import type { RightPanelId, RightPanelIntent } from '~/components/RightPanel/rightPanelModel';

const BROWSER_OPEN_KEY = 'browserPanelExpanded';

function browserWasOpen(): boolean {
  try {
    return (
      localStorage.getItem(BROWSER_OPEN_KEY) === 'true' &&
      !window.matchMedia('(max-width: 767px)').matches
    );
  } catch {
    return false;
  }
}

/** True while the panel on screen was opened by the head itself, not by the person. A panel the person opened, or one they pinned open, never closes by itself. */
const rightPanelAuto = atom<boolean>({
  key: 'rightPanelAuto',
  default: false,
});

/** Changes of the slot the head announced and the atom has not yet reported: each is one that is not the person's choice. */
let announcedAutoChanges = 0;

/**
 * The head is about to open or close the browser panel itself: the change is not the person's, so it is not remembered. Call it
 * only for a change that will happen (the slot is not already what it is about to be set to).
 */
export function announceAutoPanelChange(): void {
  announcedAutoChanges += 1;
}

const rightPanel = atom<RightPanelId | null>({
  key: 'rightPanel',
  default: null,
  effects_UNSTABLE: [
    ({ setSelf, onSet }) => {
      if (browserWasOpen()) {
        setSelf('browser');
      }
      onSet((next) => {
        if (announcedAutoChanges > 0) {
          announcedAutoChanges -= 1;
          return;
        }
        try {
          localStorage.setItem(BROWSER_OPEN_KEY, JSON.stringify(next === 'browser'));
        } catch {
          /* private mode: the panel then starts closed, which is harmless. */
        }
      });
    },
  ],
});

/**
 * On a phone the head does not raise the sheet by itself: a strip above the composer says a browser is in use (or that it waits
 * for the person) and opens the sheet on a tap. The profile it is about, and why it is there.
 */
const browserStrip = atom<{ profile: string; kind: 'driving' | 'attention' } | null>({
  key: 'browserStrip',
  default: null,
});

/** What a deep link or a push asked for, until the panel's body has used it. */
const rightPanelIntent = atom<RightPanelIntent | null>({ key: 'rightPanelIntent', default: null });

/**
 * The conversation list folded to make room for a right panel. It lives only while the panel does and never touches the saved
 * preference, so a reload or another page finds the list as the person left it. `declined`: they opened it again, so it stays.
 */
const sidebarFold = atom<'none' | 'folded' | 'declined'>({ key: 'sidebarFold', default: 'none' });

/** Whether the conversation list is on screen: the person's preference, unless a panel has folded it. */
const sidebarShown = selector<boolean>({
  key: 'sidebarShown',
  get: ({ get }) => get(settings.sidebarExpanded) && get(sidebarFold) !== 'folded',
});

export default {
  sidebarFold,
  sidebarShown,
  rightPanel,
  rightPanelAuto,
  rightPanelIntent,
  browserStrip,
};
