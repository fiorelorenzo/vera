import { useEffect, useRef, useState } from 'react';
import { ArrowLeft } from 'lucide-react';
import { useLocation, useNavigate, useParams } from 'react-router-dom';
import { Button } from '@librechat/client';
import { PAGE_FORM, PageShell, usePagePhone } from '~/components/PageShell';
import { useGetStartupConfig } from '~/data-provider';
import { useLocalize } from '~/hooks';
import GuideState from './GuideState';
import GuideList from './GuideList';
import GuideText from './GuideText';
import { GUIDE_GROUPS } from './groups';
import { useGuide } from './api';
import type { GuidePage } from './api';
import { cn } from '~/utils';

/**
 * TENANT-ONLY. The guide as a page (`/guide/:door/:page`): the list at the left and the page beside it; on a phone the list,
 * then the page with the way back.
 */
export default function GuideView() {
  const localize = useLocalize();
  const navigate = useNavigate();
  const phone = usePagePhone();
  const location = useLocation();
  const appTitle = useGetStartupConfig().data?.appTitle ?? '';
  /* Here, not in the list: on a phone the list leaves the screen while a page is read. */
  const [query, setQuery] = useState('');
  const top = useRef<HTMLDivElement>(null);
  const { door, page: name } = useParams();
  const { data, isError, isInitialLoading, refetch } = useGuide();
  const pages = data?.pages ?? [];
  const asked = door && name ? `${door}/${name}` : undefined;
  const id = asked ?? (phone ? undefined : pages[0]?.id);
  const page = pages.find((each) => each.id === id);
  const pick = (next: string) =>
    navigate(`/guide/${next}`, { replace: !phone, state: { fromList: phone && !asked } });
  /* Opened from the list, the way back is the browser's own; reached any other way, the list takes this entry. */
  const back = () =>
    location.state?.fromList === true ? navigate(-1) : navigate('/guide', { replace: true });

  /* The list and every page share the page's scroller. */
  useEffect(() => {
    top.current?.scrollIntoView?.({ block: 'start' });
  }, [id]);

  const list = (
    <GuideList pages={pages} current={id} query={query} onQuery={setQuery} onPick={pick} />
  );
  const shown = (found: GuidePage) => (
    <>
      <p className="text-text-secondary mb-1 text-xs font-medium">
        {localize(GUIDE_GROUPS[found.door], { 0: appTitle })}
      </p>
      <GuideText page={found} pages={pages} onPage={pick} />
    </>
  );

  const body = () => {
    if (!data) {
      return (
        <GuideState loading={isInitialLoading} failed={isError} onRetry={() => void refetch()} />
      );
    }
    if (phone) {
      if (!asked) {
        return list;
      }
      return page ? (
        shown(page)
      ) : (
        <GuideState loading={false} failed={false} onRetry={() => void refetch()} />
      );
    }
    return (
      <div className="grid grid-cols-[18rem_minmax(0,1fr)] gap-8">
        <div className="sticky top-22 max-h-[calc(100dvh-7rem)] self-start overflow-y-auto p-0.5">
          {list}
        </div>
        <div className={cn(PAGE_FORM)}>
          {page ? (
            shown(page)
          ) : (
            <GuideState loading={false} failed={false} onRetry={() => void refetch()} />
          )}
        </div>
      </div>
    );
  };

  return (
    <PageShell
      title={localize('com_guide_title')}
      width="wide"
      leading={
        phone && asked ? (
          <Button
            variant="header-action"
            size="icon"
            className="size-11 shrink-0"
            aria-label={localize('com_guide_back')}
            onClick={back}
          >
            <ArrowLeft aria-hidden="true" className="h-5 w-5" />
          </Button>
        ) : undefined
      }
    >
      <div ref={top} className="scroll-mt-24">
        {body()}
      </div>
    </PageShell>
  );
}
