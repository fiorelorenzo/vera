/**
 * TENANT-ONLY. Never goes upstream: see librechat/FORK.md in the personal-assistant repo.
 *
 * What the right panel slot decides without drawing anything (LOR-678): which panels exist, how wide each may be, how a
 * width is kept, and what a deep link (`?browser=`, `&control=1`, `&ask=`, `?task=`) asks the slot to open. Pure, so the
 * rules are testable without a render.
 */

export type RightPanelId = 'browser' | 'tasks';

/** How the open panel sits: beside the chat, over it at the right edge, or as a bottom sheet. */
export type RightPanelMode = 'column' | 'drawer' | 'sheet';

/** What a deep link asked for; `stamp` makes two identical links two requests. */
export interface RightPanelIntent {
  /** `auto`: the head raised it itself (a handoff the assistant asked for), not the person's tap; its screen opens in the
   * panel, never full screen over the chat (LOR-1156). */
  browser?: { profile: string; control: boolean; ask: string | null; auto?: boolean };
  task?: string | null;
  /** A question that belongs to no profile: it opens the tasks panel. */
  ask?: string | null;
  stamp: number;
}

/** One default for both panels: switching from one to the other must not move the chat beside them. */
const DEFAULT_WIDTH = 440;
export const PANEL_DEFAULT_WIDTH: Record<RightPanelId, number> = {
  browser: DEFAULT_WIDTH,
  tasks: DEFAULT_WIDTH,
};
export const PANEL_MIN_WIDTH = 320;
export const PANEL_MAX_WIDTH = 720;
/** The least the chat keeps beside a column. */
export const CHAT_MIN_WIDTH = 560;
export const KEY_STEP = 20;
export const KEY_STEP_LARGE = 80;
/** The phone breakpoint: the same 768px the tasks tray always used. */
export const PHONE_QUERY = '(max-width: 767px)';

export const widthKey = (panel: RightPanelId) => `rightPanel:width:${panel}`;

export const clampWidth = (width: number, max: number = PANEL_MAX_WIDTH): number =>
  Math.round(Math.min(Math.max(width, PANEL_MIN_WIDTH), Math.max(PANEL_MIN_WIDTH, max)));

/** The widest a panel may be in a row `rowWidth` wide: the chat keeps its share in a column, and a drawer may take the row. */
export function maxWidthFor(mode: RightPanelMode, rowWidth: number): number {
  if (mode === 'column') {
    return Math.min(PANEL_MAX_WIDTH, Math.max(PANEL_MIN_WIDTH, rowWidth - CHAT_MIN_WIDTH));
  }
  return Math.min(PANEL_MAX_WIDTH, Math.max(PANEL_MIN_WIDTH, rowWidth));
}

/** Whether a panel `width` wide may sit beside the chat in a row `rowWidth` wide. */
export const canDock = (rowWidth: number, width: number): boolean =>
  rowWidth >= width + CHAT_MIN_WIDTH;

export function pickMode(phone: boolean, rowWidth: number, width: number): RightPanelMode {
  if (phone) {
    return 'sheet';
  }
  return canDock(rowWidth, width) ? 'column' : 'drawer';
}

export function readWidth(
  storage: Pick<Storage, 'getItem'> | undefined,
  panel: RightPanelId,
): number {
  try {
    const raw = Number(storage?.getItem(widthKey(panel)));
    return Number.isFinite(raw) && raw > 0 ? clampWidth(raw) : PANEL_DEFAULT_WIDTH[panel];
  } catch {
    return PANEL_DEFAULT_WIDTH[panel];
  }
}

export function writeWidth(
  storage: Pick<Storage, 'setItem'> | undefined,
  panel: RightPanelId,
  width: number,
): void {
  try {
    storage?.setItem(widthKey(panel), String(Math.round(width)));
  } catch {
    /* private mode or a full quota: the width then resets on a reload, which is harmless. */
  }
}

/** A keyboard move of the handle: arrows grow towards the left (the panel is at the right), Home and End go to the ends. */
export function keyboardWidth(
  key: string,
  shift: boolean,
  width: number,
  max: number,
): number | null {
  const step = shift ? KEY_STEP_LARGE : KEY_STEP;
  switch (key) {
    case 'ArrowLeft':
      return clampWidth(width + step, max);
    case 'ArrowRight':
      return clampWidth(width - step, max);
    case 'Home':
      return PANEL_MIN_WIDTH;
    case 'End':
      return clampWidth(max, max);
    default:
      return null;
  }
}

/** A profile as a head route names it: a mount name or a host profile name. */
const PROFILE = /^[a-z0-9][a-z0-9-]{0,39}$/;
const GATE = /^[A-Za-z0-9_-]{1,80}$/;
const RUN = /^[A-Za-z0-9._-]{1,64}$/;

export const DEEP_LINK_PARAMS = ['browser', 'control', 'ask', 'task'] as const;

/**
 * What the query string asks the slot to open, or `null`. `?browser=<profile>` opens the browser panel on it (with
 * `&control=1` on its screen view and `&ask=<gate>` on that question); `?ask=<gate>` alone is a question that belongs to
 * no profile and opens the tasks panel; `?task=<run>` opens the tasks panel on that run. A malformed value is ignored,
 * so nothing unchecked reaches a lookup.
 */
export function intentFromSearch(search: string, stamp: number): RightPanelIntent | null {
  const params = new URLSearchParams(search);
  const profile = params.get('browser');
  const ask = params.get('ask');
  const task = params.get('task');
  const validAsk = ask != null && GATE.test(ask) ? ask : null;
  if (profile != null && PROFILE.test(profile)) {
    return {
      browser: { profile, control: params.get('control') === '1', ask: validAsk },
      stamp,
    };
  }
  if (task != null && RUN.test(task)) {
    return { task, ask: validAsk, stamp };
  }
  if (validAsk != null) {
    return { ask: validAsk, stamp };
  }
  return null;
}

/** The query string without the deep-link parameters; `null` when none was there. */
export function withoutDeepLink(search: string): string | null {
  const params = new URLSearchParams(search);
  if (!DEEP_LINK_PARAMS.some((name) => params.has(name))) {
    return null;
  }
  for (const name of DEEP_LINK_PARAMS) {
    params.delete(name);
  }
  return params.toString();
}

/** The panel an intent opens. */
export function panelFor(intent: RightPanelIntent): RightPanelId {
  return intent.browser != null ? 'browser' : 'tasks';
}
