import { FileImage } from 'lucide-react';
import { useParams } from 'react-router-dom';
import { Button } from '@librechat/client';
import { Loading } from '~/components/Loading';
import { PageShell } from '~/components/PageShell';
import ArtifactList from './ArtifactList';
import ArtifactViewer from './ArtifactViewer';
import TeamsNearby from '~/components/Teams/TeamsNearby';
import { usePublishedArtifacts } from './usePublishedArtifacts';
import { useLocalize } from '~/hooks';

/** The route answers a code, never a text: `ARTIFACTS_NOT_CONFIGURED` is the one the page words itself. */
function errorCode(error: unknown): string | undefined {
  return (error as { response?: { data?: { code?: string } } } | null)?.response?.data?.code;
}

function ArtifactsListPage() {
  const localize = useLocalize();
  const { data, isLoading, isError, error, refetch } = usePublishedArtifacts();
  const notConfigured = isError && errorCode(error) === 'ARTIFACTS_NOT_CONFIGURED';
  const items = data?.items ?? [];

  return (
    <PageShell
      width="wide"
      title={localize('com_artifacts_title')}
      meta={
        <span className="text-text-secondary shrink-0 text-xs" data-testid="artifacts-open-label">
          {data != null ? `${data.count} ` : ''}
          {localize('com_artifacts_open_label')}
        </span>
      }
    >
      <p className="text-text-secondary text-sm">{localize('com_artifacts_subtitle')}</p>

      {isLoading ? <Loading label={localize('com_artifacts_loading')} /> : null}

      {isError ? (
        <div
          role="alert"
          className="border-status-error-border bg-status-error-subtle text-status-error mt-4 flex flex-col items-start gap-3 rounded-xl border px-4 py-4 text-sm"
        >
          <p>{localize(notConfigured ? 'com_artifacts_not_configured' : 'com_artifacts_error')}</p>
          {notConfigured ? null : (
            <Button type="button" variant="outline" size="sm" onClick={() => refetch()}>
              {localize('com_artifacts_retry')}
            </Button>
          )}
        </div>
      ) : null}

      {data != null && items.length === 0 ? (
        <div className="bg-surface-secondary mt-5 flex flex-1 flex-col items-center justify-center rounded-2xl px-6 py-16 text-center">
          <span className="bg-surface-tertiary text-text-secondary flex h-14 w-14 items-center justify-center rounded-2xl">
            <FileImage className="h-7 w-7" aria-hidden="true" />
          </span>
          <h2 className="mt-4 text-base font-semibold text-balance">
            {localize('com_artifacts_empty_title')}
          </h2>
          <p className="text-text-secondary mt-1 max-w-sm text-sm text-pretty">
            {localize('com_artifacts_empty_body')}
          </p>
        </div>
      ) : null}

      {data != null && items.length > 0 ? (
        <div className="-mx-2 mt-2">
          <ArtifactList
            items={items}
            retentionDays={data.retentionDays}
            noticeDays={data.noticeDays}
          />
        </div>
      ) : null}

      {data != null ? (
        <TeamsNearby className="border-border-light mt-6 max-w-sm border-t pt-3" />
      ) : null}
    </PageShell>
  );
}

/** `/artifacts` is the list, `/artifacts/:slug` one artifact full screen. */
export default function PublishedArtifactsView() {
  const { slug } = useParams();
  return slug ? <ArtifactViewer slug={slug} /> : <ArtifactsListPage />;
}
