import { useContext, useEffect, useRef, useState } from 'react';
import type { RefObject } from 'react';
import { ChevronLeft, ExternalLink, Globe } from 'lucide-react';
import { Link, useNavigate } from 'react-router-dom';
import { apiBaseUrl } from 'librechat-data-provider';
import { Button, ThemeContext } from '@librechat/client';
import { Loading } from '~/components/Loading';
import { PAGE_FRAME_FULL, PAGE_LEADING, PageShell, usePagePhone } from '~/components/PageShell';
import { usePublishedArtifactTicket } from './usePublishedArtifacts';
import ArtifactQuestions from './ArtifactQuestions';
import ArtifactDelete from './ArtifactDelete';
import ArtifactShare from './ArtifactShare';
import { useLocalize } from '~/hooks';
import { cn, formatDay, formatWhen } from '~/utils';
import { useRecoilValue } from 'recoil';
import store from '~/store';

function errorStatus(error: unknown): number | undefined {
  return (error as { response?: { status?: number } } | null)?.response?.status;
}

/** The tallest frame the head draws (px): a page that keeps growing (a `min-height` past `100vh`) stops here. */
const MAX_PAGE_HEIGHT = 100_000;

/**
 * The height the head's frame should have so the shell's sheet holds the whole page and the head's page is what scrolls,
 * or `null` until the page has said how tall it is (the frame then fills the height and the page scrolls inside, as before).
 *
 * The agent's page posts `{ artifactFrame: 'height', height }` (`services/artifactFrame.js`). Only a message whose source is the
 * shell's one child frame counts: any other window, the shell included, is ignored. The shell is this origin's own document, so
 * what it adds around the page (insets, padding, hairline) is read from it rather than restated here.
 */
function useArtifactPageHeight(frame: RefObject<HTMLIFrameElement>, src: string | undefined) {
  const [height, setHeight] = useState<number | null>(null);
  useEffect(() => {
    setHeight(null);
    const onMessage = (event: MessageEvent) => {
      const shell = frame.current;
      const page = shell?.contentWindow?.frames[0];
      if (page == null || event.source !== page) {
        return;
      }
      const data: unknown = event.data;
      if (typeof data !== 'object' || data == null || !('artifactFrame' in data)) {
        return;
      }
      if (data.artifactFrame !== 'height' || !('height' in data)) {
        return;
      }
      const reported = data.height;
      if (typeof reported !== 'number' || !Number.isFinite(reported) || reported < 0) {
        return;
      }
      const doc = shell?.contentDocument;
      const inner = doc?.querySelector('iframe');
      if (doc == null || inner == null) {
        return;
      }
      const around = doc.documentElement.clientHeight - inner.getBoundingClientRect().height;
      setHeight(Math.min(Math.ceil(reported + Math.max(around, 0)), MAX_PAGE_HEIGHT));
    };
    window.addEventListener('message', onMessage);
    return () => window.removeEventListener('message', onMessage);
  }, [frame, src]);
  return height;
}

/** One artifact, full screen, under the page header with the way back, what it is and the way out to its own tab. */
export default function ArtifactViewer({ slug }: { slug: string }) {
  const localize = useLocalize();
  const lang = useRecoilValue(store.lang);
  const phone = usePagePhone();
  const navigate = useNavigate();
  const { data, isLoading, isError, error, refetch } = usePublishedArtifactTicket(slug);
  const { resolvedMode } = useContext(ThemeContext);
  /** The address the frame is shown at: what "Open in a new tab" opens, which follows the system's light or dark. */
  const tabHref = data != null ? `${apiBaseUrl()}${data.path}` : undefined;
  /** Inside the head the frame's ground follows the head's own theme, not the system's. */
  const src =
    tabHref != null ? `${tabHref}?theme=${resolvedMode === 'dark' ? 'dark' : 'light'}` : undefined;
  const closed = isError && errorStatus(error) === 404;
  const frameRef = useRef<HTMLIFrameElement>(null);
  const pageHeight = useArtifactPageHeight(frameRef, src);
  const back = (
    <Link
      to="/artifacts"
      data-testid="artifact-back"
      aria-label={localize('com_artifacts_back_to_list')}
      className={cn(
        'text-text-secondary hover:bg-surface-hover hover:text-text-primary focus-visible:ring-text-primary inline-flex items-center justify-center gap-1 rounded-lg text-sm no-underline transition-colors focus-visible:ring-2 focus-visible:outline-none',
        phone
          ? cn(
              PAGE_LEADING,
              'border-border-light bg-presentation text-text-primary hover:bg-surface-active-alt rounded-xl border',
            )
          : 'h-9 px-2',
      )}
    >
      <ChevronLeft className="h-4 w-4" aria-hidden="true" />
      {phone ? null : <span>{localize('com_artifacts_title')}</span>}
    </Link>
  );

  return (
    <PageShell
      bleed
      fullWidth
      title={data?.title ?? (isError ? localize('com_artifacts_title') : '\u00a0')}
      titleTestId="artifact-title"
      leading={back}
      meta={
        data != null ? (
          <>
            {data.role === 'owner' ? <ArtifactShare key={data.slug} artifact={data} /> : null}
            <span
              data-testid="artifact-meta"
              className="text-text-secondary hidden min-w-0 shrink-0 truncate text-xs md:block"
            >
              {[
                data.project,
                formatWhen(data.createdAt, lang),
                data.expiresAt != null
                  ? localize('com_artifacts_expires_on', {
                      date: formatDay(data.expiresAt, lang),
                    })
                  : '',
              ]
                .filter(Boolean)
                .join(' \u00b7 ')}
            </span>
          </>
        ) : undefined
      }
      actions={
        <>
          {phone ? null : back}
          {/* The owner reads it on the button beside the title; a reader is only told. */}
          {data?.public === true && data.role !== 'owner' ? (
            <span
              data-testid="artifact-public"
              className="border-status-warning-border bg-status-warning-subtle text-status-warning inline-flex h-8 shrink-0 items-center gap-1.5 rounded-full border px-3 text-xs font-semibold"
            >
              <Globe className="h-3.5 w-3.5" aria-hidden="true" />
              {localize('com_artifacts_public')}
            </span>
          ) : null}
          {data?.role === 'owner' ? (
            <ArtifactDelete
              slug={data.slug}
              title={data.title}
              onDeleted={() => navigate('/artifacts')}
            />
          ) : null}
          {data?.role === 'reader' ? (
            <span
              data-testid="artifact-read-only"
              className="border-border-medium bg-surface-secondary text-text-secondary inline-flex h-8 shrink-0 items-center rounded-full border px-3 text-xs font-semibold"
            >
              {localize('com_artifacts_read_only')}
            </span>
          ) : null}
          {tabHref != null ? (
            <Button asChild variant="outline" size="sm" className="shrink-0">
              <a
                href={tabHref}
                target="_blank"
                rel="noopener noreferrer"
                data-testid="artifact-open-tab"
                aria-label={localize('com_artifacts_open_new_tab')}
              >
                <ExternalLink className="h-4 w-4" aria-hidden="true" />
                <span className="hidden sm:inline">{localize('com_artifacts_open_new_tab')}</span>
              </a>
            </Button>
          ) : null}
        </>
      }
    >
      {isLoading ? <Loading label={localize('com_artifacts_loading')} /> : null}

      {isError ? (
        <div className={cn(PAGE_FRAME_FULL, 'pt-5 md:pt-6')}>
          <div
            role="alert"
            className="border-status-error-border bg-status-error-subtle text-status-error flex flex-col items-start gap-3 rounded-xl border px-4 py-4 text-sm"
          >
            <p>{localize(closed ? 'com_artifacts_closed' : 'com_artifacts_error')}</p>
            {closed ? (
              <Button asChild variant="outline" size="sm">
                <Link to="/artifacts">{localize('com_artifacts_back_to_list')}</Link>
              </Button>
            ) : (
              <Button type="button" variant="outline" size="sm" onClick={() => refetch()}>
                {localize('com_artifacts_retry')}
              </Button>
            )}
          </div>
        </div>
      ) : null}

      {src != null ? (
        /**
         * The sheet is as tall as the page and this box is what scrolls, under the header; until the page says how tall it
         * is, the frame fills the height and the page scrolls inside. The questions float over the visible corner, not the sheet's.
         */
        <div className="relative flex min-h-0 w-full flex-1 flex-col">
          <div data-testid="artifact-scroll" className="min-h-0 flex-1 overflow-y-auto">
            <iframe
              ref={frameRef}
              key={src}
              data-testid="artifact-frame"
              title={localize('com_artifacts_frame_title', { title: data?.title ?? slug })}
              src={src}
              /**
               * No `sandbox` here, on purpose: the frame holds the shell the route serves, a real-origin document with no
               * script and a policy that allows none, and the agent's page is the shell's one child, sandboxed there with no
               * `allow-same-origin`. A sandboxed shell would have an opaque origin, and its frame of the page would look to the route
               * like any other site's.
               */
              referrerPolicy="no-referrer"
              style={pageHeight != null ? { height: pageHeight } : undefined}
              className={cn(
                'bg-presentation block w-full border-0',
                pageHeight == null && 'h-full',
              )}
            />
          </div>
          {data != null && data.questions.length > 0 ? (
            /** The header's frame, over what is visible: the card stays in the screen's corner while the page scrolls under it. */
            <div className="pointer-events-none absolute inset-0">
              <div className={cn(PAGE_FRAME_FULL, 'relative h-full')}>
                <ArtifactQuestions key={data.slug} artifact={data} />
              </div>
            </div>
          ) : null}
        </div>
      ) : null}
    </PageShell>
  );
}
