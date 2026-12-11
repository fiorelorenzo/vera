/**
 * TENANT-ONLY. Never goes upstream: see librechat/FORK.md in the personal-assistant repo.
 *
 * The right panel slot (LOR-678): one place at the right of the chat holds at most one panel, so which one is a single
 * atom, and opening one closes the other by construction. The browser panel stays remembered open on a desktop, as the
 * left conversations column is (the key the browser panel always used); the tasks panel is never remembered.
 *
 * The head also opens the browser panel by itself while the assistant drives a browser (LOR-985 to LOR-987). That is not the
 * person's choice and never becomes the remembered one: the head announces each such change (`announceAutoPanelChange`) just
 * before making it, and the change that follows is not written to the remembered key.
 */
import { atom } from 'recoil';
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

/**
 * Set while the panel on screen was opened by the head itself, not by the person: `restore` is the panel it replaced (the
 * tasks panel, when nothing waited on the person), brought back when the head closes it. A panel the person opened, or one
 * they pinned open, is `null`, and never closes by itself.
 */
const rightPanelAuto = atom<{ restore: RightPanelId | null } | null>({
  key: 'rightPanelAuto',
  default: null,
});

/** Changes of the slot the head announced and the atom has not yet reported: each is one that is not the person's choice. */
let announcedAutoChanges = 0;

/**
 * The head is about to open or close the browser panel itself: the change is not the person's, so it is not remembered. Call it
 * only for a change that will happen (the slot is not already what it is about to be set to), and not for the tasks panel,
 * which is never remembered anyway.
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
        if (next === 'tasks') {
          return;
        }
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

/** The run whose transcript the agent panel shows (the `tasks` panel of the slot), by identifier: the chips mark
 * the open one, and the panel reads it. */
const agentPanelRun = atom<string | null>({ key: 'agentPanelRun', default: null });

export default {
  rightPanel,
  rightPanelAuto,
  rightPanelIntent,
  agentPanelRun,
  browserStrip,
};
