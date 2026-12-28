import { useCallback } from 'react';
import { atom, useSetAtom } from 'jotai';

/** TENANT-ONLY. The page of the guide open over where the person is, and what to give the focus back to. */
export type GuideSheetState = { page: string; opener: HTMLElement | null } | null;

export const guideSheetAtom = atom<GuideSheetState>(null);

/**
 * Opens a page over the current one. The address does not change, so nothing on the page is lost; one history entry is added,
 * a copy of the current one, so that the back button closes the page instead of leaving (`GuideSheet`).
 */
export function useOpenGuide() {
  const setSheet = useSetAtom(guideSheetAtom);
  return useCallback(
    /* The pressed element is passed in: Safari does not focus a button on a click. */
    (page: string, opener: HTMLElement | null = null) => {
      if (window.history.state?.guideSheet !== true) {
        window.history.pushState({ ...window.history.state, guideSheet: true }, '');
      }
      setSheet({ page, opener });
    },
    [setSheet],
  );
}
