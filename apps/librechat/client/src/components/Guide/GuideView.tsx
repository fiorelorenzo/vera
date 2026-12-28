import { ArrowLeft } from 'lucide-react';
import { useNavigate, useParams } from 'react-router-dom';
import { Button } from '@librechat/client';
import { PAGE_FORM, PageShell, usePagePhone } from '~/components/PageShell';
import { useLocalize } from '~/hooks';
import GuideState from './GuideState';
import GuideList from './GuideList';
import GuideText from './GuideText';
import { useGuide } from './api';
import { cn } from '~/utils';

/**
 * TENANT-ONLY. The guide as a page (`/guide/:door/:page`): the list at the left and the page beside it; on a phone the list,
 * then the page with the way back.
 */
export default function GuideView() {
  const localize = useLocalize();
  const navigate = useNavigate();
  const phone = usePagePhone();
  const { door, page: name } = useParams();
  const { data, isError, isInitialLoading, refetch } = useGuide();
  const pages = data?.pages ?? [];
  const asked = door && name ? `${door}/${name}` : undefined;
  const id = asked ?? (phone ? undefined : pages[0]?.id);
  const page = pages.find((each) => each.id === id);
  const pick = (next: string) => navigate(`/guide/${next}`, { replace: !phone });

  const body = () => {
    if (!data) {
      return (
        <GuideState loading={isInitialLoading} failed={isError} onRetry={() => void refetch()} />
      );
    }
    if (phone) {
      if (!asked) {
        return <GuideList pages={pages} onPick={pick} />;
      }
      return page ? (
        <GuideText page={page} pages={pages} onPage={pick} />
      ) : (
        <GuideState loading={false} failed={false} onRetry={() => void refetch()} />
      );
    }
    return (
      <div className="grid grid-cols-[18rem_minmax(0,1fr)] gap-8">
        <div className="sticky top-22 max-h-[calc(100dvh-7rem)] self-start overflow-y-auto p-0.5">
          <GuideList pages={pages} current={id} onPick={pick} />
        </div>
        <div className={cn(PAGE_FORM)}>
          {page ? (
            <GuideText page={page} pages={pages} onPage={pick} />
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
            onClick={() => navigate('/guide')}
          >
            <ArrowLeft aria-hidden="true" className="h-5 w-5" />
          </Button>
        ) : undefined
      }
    >
      {body()}
    </PageShell>
  );
}
