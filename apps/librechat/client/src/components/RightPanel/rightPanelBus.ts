/**
 * TENANT-ONLY. Never goes upstream: see librechat/FORK.md in the personal-assistant repo.
 *
 * How something outside the slot (a chat line's "show", a worker's handoff in the tasks panel) asks it to open a panel:
 * a window event, because the asker is any component in the thread and neither owns the other. Nothing listening is a
 * no-op. The same intent a deep link carries (`rightPanelModel`).
 */
import type { RightPanelIntent } from './rightPanelModel';

export const OPEN_RIGHT_PANEL_EVENT = 'right-panel:open';

export function openRightPanel(intent: Omit<RightPanelIntent, 'stamp'>) {
  window.dispatchEvent(
    new CustomEvent<RightPanelIntent>(OPEN_RIGHT_PANEL_EVENT, {
      detail: { ...intent, stamp: Date.now() },
    }),
  );
}
