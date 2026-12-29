import { useCallback } from 'react';
import { atom, useSetAtom } from 'jotai';

/** TENANT-ONLY. The page of the guide open over where the person is, and what to give the focus back to. */
export type GuideSheetState = {
  page: string;
  opener: HTMLElement | null;
  /** The whole screen of a phone, for a page opened from an answer. */
  full?: boolean;
} | null;

export const guideSheetAtom = atom<GuideSheetState>(null);

/** The page the right panel shows, beside the chat. */
export const guidePanelPageAtom = atom<string | null>(null);

/** Counts the rows pressed under answers, so that the panel gives the focus back to the last one. */
export const guidePanelPressAtom = atom(0);

/**
 * Opens a page over the current one. The address does not change, so nothing on the page is lost; one history entry is added,
 * a copy of the current one, so that the back button closes the page instead of leaving (`GuideSheet`).
 */
export function useOpenGuide() {
  const setSheet = useSetAtom(guideSheetAtom);
  return useCallback(
    /* The pressed element is passed in: Safari does not focus a button on a click. */
    (page: string, opener: HTMLElement | null = null, { full = false } = {}) => {
      if (window.history.state?.guideSheet !== true) {
        window.history.pushState({ ...window.history.state, guideSheet: true }, '');
      }
      setSheet({ page, opener, full });
    },
    [setSheet],
  );
}
