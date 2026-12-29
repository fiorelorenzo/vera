import { useEffect, useRef } from 'react';
import { ChevronRight } from 'lucide-react';
import GuideState from './GuideState';
import GuideText from './GuideText';
import { useLocalize } from '~/hooks';
import { useGuide } from './api';

/** TENANT-ONLY. One page in a sheet or a panel: it scrolls, and under it the way to the whole guide. */
export default function GuideReader({
  id,
  onPage,
  onOpenFull,
}: {
  id: string | null | undefined;
  onPage: (id: string) => void;
  onOpenFull: () => void;
}) {
  const localize = useLocalize();
  const scroller = useRef<HTMLDivElement>(null);
  const { data, isError, isInitialLoading, refetch } = useGuide();
  const pages = data?.pages ?? [];
  const page = pages.find((each) => each.id === id);

  useEffect(() => {
    scroller.current?.scrollTo?.(0, 0);
  }, [id]);

  return (
    <>
      <div
        ref={scroller}
        tabIndex={0}
        className="min-h-0 flex-1 overflow-y-auto overscroll-contain px-4 py-4"
      >
        {page ? (
          <GuideText page={page} pages={pages} onPage={onPage} />
        ) : (
          <GuideState loading={isInitialLoading} failed={isError} onRetry={() => void refetch()} />
        )}
      </div>
      {page ? (
        <div className="border-border-light shrink-0 border-t px-2 py-1">
          <button
            type="button"
            className="text-link hover:bg-surface-hover focus-visible:ring-text-primary flex min-h-11 w-full items-center justify-center gap-1 rounded-lg text-sm font-semibold focus-visible:ring-2 focus-visible:outline-none"
            onClick={onOpenFull}
          >
            {localize('com_guide_open_full')}
            <ChevronRight aria-hidden="true" className="size-4" />
          </button>
        </div>
      ) : null}
    </>
  );
}
