import { useContext } from 'react';
import { ChevronLeft } from 'lucide-react';
import { Link, useParams } from 'react-router-dom';
import { apiBaseUrl } from 'librechat-data-provider';
import { Button, ThemeContext } from '@librechat/client';
import { Loading } from '~/components/Loading';
import { usePublishedArtifactTicket } from '~/components/PublishedArtifacts/usePublishedArtifacts';
import { useLocalize } from '~/hooks';

/**
 * TENANT-ONLY (`docs/administer/multi-user.md`, "Guests"). One artifact shared with a guest, read only, in the same frame as the app's own viewer (the route that serves it is the
 * ticketed one, which sandboxes the page). No questions, no sharing, no delete: those are the owner's, and the head refuses a guest all of them.
 */
export default function GuestArtifact() {
  const localize = useLocalize();
  const { slug } = useParams();
  const { data, isLoading, isError, error, refetch } = usePublishedArtifactTicket(slug);
  const { resolvedMode } = useContext(ThemeContext);
  const closed =
    isError && (error as { response?: { status?: number } } | null)?.response?.status === 404;
  const src =
    data != null
      ? `${apiBaseUrl()}${data.path}?theme=${resolvedMode === 'dark' ? 'dark' : 'light'}`
      : undefined;
  return (
    <div className="flex min-h-0 flex-1 flex-col gap-3" data-testid="guest-artifact">
      <div className="flex items-center gap-3">
        <Link
          to="/guest"
          data-testid="guest-artifact-back"
          className="text-text-secondary hover:text-text-primary inline-flex min-h-11 items-center gap-1 text-sm no-underline"
        >
          <ChevronLeft className="size-4" aria-hidden="true" />
          {localize('com_guest_home_title')}
        </Link>
        <h1 className="min-w-0 truncate text-base font-semibold">{data?.title ?? '\u00a0'}</h1>
      </div>
      {isLoading ? <Loading label={localize('com_artifacts_loading')} /> : null}
      {isError ? (
        <div role="alert" className="text-status-error flex flex-col items-start gap-3 text-sm">
          <p>{localize(closed ? 'com_artifacts_closed' : 'com_artifacts_error')}</p>
          {closed ? null : (
            <Button type="button" variant="outline" size="sm" onClick={() => refetch()}>
              {localize('com_artifacts_retry')}
            </Button>
          )}
        </div>
      ) : null}
      {src != null ? (
        <iframe
          key={src}
          data-testid="guest-artifact-frame"
          title={localize('com_artifacts_frame_title', { title: data?.title ?? slug ?? '' })}
          src={src}
          referrerPolicy="no-referrer"
          className="bg-presentation block min-h-[70vh] w-full flex-1 rounded-lg border-0"
        />
      ) : null}
    </div>
  );
}
