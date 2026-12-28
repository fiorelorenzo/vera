import { useCallback, useEffect, useRef } from 'react';
import { useAtom } from 'jotai';
import * as DialogPrimitive from '@radix-ui/react-dialog';
import { BookOpen, ChevronRight, X } from 'lucide-react';
import { useNavigate } from 'react-router-dom';
import { useGetStartupConfig } from '~/data-provider';
import { useLocalize } from '~/hooks';
import { guideSheetAtom } from './state';
import GuideState from './GuideState';
import GuideText from './GuideText';
import { useGuide } from './api';

/**
 * TENANT-ONLY. A page of the guide over where the person is: a sheet from below on a phone, a panel at the right from 768px.
 * The page underneath stays mounted with everything typed in it; Escape, the close button and the back button close it, and the
 * focus goes back to what opened it.
 */
export default function GuideSheet() {
  const localize = useLocalize();
  const navigate = useNavigate();
  const appTitle = useGetStartupConfig().data?.appTitle ?? '';
  const [sheet, setSheet] = useAtom(guideSheetAtom);
  const opener = useRef(sheet?.opener ?? null);
  const scroller = useRef<HTMLDivElement>(null);
  const { data, isError, isInitialLoading, refetch } = useGuide();
  const pages = data?.pages ?? [];
  const page = pages.find((each) => each.id === sheet?.page);

  /* The back button: its entry is gone from the history. */
  useEffect(() => {
    const onBack = () => {
      if (window.history.state?.guideSheet !== true) {
        setSheet(null);
      }
    };
    window.addEventListener('popstate', onBack);
    return () => window.removeEventListener('popstate', onBack);
  }, [setSheet]);

  useEffect(() => {
    scroller.current?.scrollTo?.(0, 0);
  }, [sheet?.page]);

  const close = () => {
    setSheet(null);
    if (window.history.state?.guideSheet === true) {
      window.history.back();
    }
  };
  const onPage = useCallback(
    (id: string) => setSheet({ page: id, opener: opener.current }),
    [setSheet],
  );
  /* The full page takes the entry the sheet added, so that back returns to where the person was. */
  const openFull = () => {
    const to = `/guide/${sheet?.page}`;
    setSheet(null);
    navigate(to, { replace: true });
  };

  return (
    <DialogPrimitive.Root open onOpenChange={(open) => (open ? undefined : close())}>
      <DialogPrimitive.Portal>
        <DialogPrimitive.Overlay className="bg-surface-overlay/80 fixed inset-0 z-[130] md:bg-transparent" />
        <DialogPrimitive.Content
          aria-describedby={undefined}
          data-testid="guide-sheet"
          onCloseAutoFocus={(event) => {
            event.preventDefault();
            opener.current?.focus({ preventScroll: true });
          }}
          className="bg-presentation border-border-medium text-text-primary motion-safe:data-[state=open]:animate-in motion-safe:data-[state=open]:slide-in-from-bottom md:motion-safe:data-[state=open]:slide-in-from-right fixed inset-x-0 bottom-0 z-[140] flex h-[80dvh] flex-col rounded-t-2xl border-t focus-visible:outline-none md:inset-y-0 md:right-0 md:left-auto md:h-full md:w-[26rem] md:rounded-none md:border-t-0 md:border-l"
        >
          {/* The sheet's grab handle, on a phone. */}
          <div
            aria-hidden="true"
            className="bg-border-medium mx-auto mt-2 h-1 w-9 shrink-0 rounded-full md:hidden"
          />
          <div className="border-border-light flex min-h-14 shrink-0 items-center gap-2 border-b py-1 ps-4 pe-2">
            <BookOpen aria-hidden="true" className="text-text-secondary size-4 shrink-0" />
            <DialogPrimitive.Title className="text-text-secondary min-w-0 flex-1 truncate text-sm font-medium">
              {page
                ? `${localize('com_guide_title')}, ${localize(
                    page.door === 'use' ? 'com_guide_group_use' : 'com_guide_group_administer',
                    { 0: appTitle },
                  )}`
                : localize('com_guide_title')}
            </DialogPrimitive.Title>
            <DialogPrimitive.Close
              className="text-text-secondary hover:bg-surface-hover hover:text-text-primary focus-visible:ring-text-primary grid size-11 shrink-0 place-items-center rounded-lg focus-visible:ring-2 focus-visible:outline-none"
              aria-label={localize('com_ui_close')}
            >
              <X className="size-5" aria-hidden="true" />
            </DialogPrimitive.Close>
          </div>
          <div
            ref={scroller}
            tabIndex={0}
            className="min-h-0 flex-1 overflow-y-auto overscroll-contain px-4 py-4"
          >
            {page ? (
              <GuideText page={page} pages={pages} onPage={onPage} />
            ) : (
              <GuideState
                loading={isInitialLoading}
                failed={isError}
                onRetry={() => void refetch()}
              />
            )}
          </div>
          {page ? (
            <div className="border-border-light shrink-0 border-t px-2 py-1">
              <button
                type="button"
                className="text-link hover:bg-surface-hover focus-visible:ring-text-primary flex min-h-11 w-full items-center justify-center gap-1 rounded-lg text-sm font-semibold focus-visible:ring-2 focus-visible:outline-none"
                onClick={openFull}
              >
                {localize('com_guide_open_full')}
                <ChevronRight aria-hidden="true" className="size-4" />
              </button>
            </div>
          ) : null}
        </DialogPrimitive.Content>
      </DialogPrimitive.Portal>
    </DialogPrimitive.Root>
  );
}
