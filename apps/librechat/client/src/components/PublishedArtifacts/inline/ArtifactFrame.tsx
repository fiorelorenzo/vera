/**
 * TENANT-ONLY. One artifact drawn by the MCP Apps runtime: its page fetched with a ticket of the person's, made a view
 * (`artifactView.ts`) and run on the sandbox origin with the head's bridge. Lazy: it carries the bridge SDK.
 */
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { apiBaseUrl, request } from 'librechat-data-provider';
import type { UIResource } from 'librechat-data-provider';
import type { PublishedArtifactTicket } from '../types';
import { ARTIFACTS_QUERY_KEY, usePublishedArtifactTicket } from '../usePublishedArtifacts';
import { MCPAppFrame, MCPAppLoading } from '~/components/MCPUIResource/MCPAppFrame';
import { useMCPAppFrame } from '~/hooks/MCP/useMCPAppFrame';
import { useAppBridge } from '~/hooks/MCP/useAppBridge';
import { MCPAppApproval, useMCPAppApproval } from '~/hooks/MCP/approval';
import ArtifactQuestions from '../ArtifactQuestions';
import { artifactResource, headFontFaces } from './artifactView';
import { useLocalize } from '~/hooks';
import { cn } from '~/utils';

/** The most of the thread an inline view takes: a longer page scrolls inside it. */
const INLINE_MAX_HEIGHT = 640;

async function readView(slug: string): Promise<UIResource> {
  const ticket = await request.get<PublishedArtifactTicket>(
    `${apiBaseUrl()}/api/artifacts/items/${encodeURIComponent(slug)}/ticket`,
  );
  const base = new URL(`${apiBaseUrl()}${ticket.path}`, window.location.origin).href;
  const response = await fetch(`${base}index.html`);
  if (!response.ok) {
    throw new Error(`the artifact answered ${response.status}`);
  }
  return artifactResource({
    slug,
    title: ticket.title,
    html: await response.text(),
    base,
    fonts: headFontFaces(),
  });
}

function LiveView({
  resource,
  title,
  fill,
  onDisplayMode,
}: {
  resource: UIResource;
  title: string;
  fill: boolean;
  onDisplayMode: (mode: string) => void;
}) {
  const frame = useMCPAppFrame(resource, {
    defaultHeight: 320,
    maxHeight: INLINE_MAX_HEIGHT,
  });
  /** Only for links: the view has nothing else to ask. */
  const approval = useMCPAppApproval();
  useAppBridge({
    iframeRef: frame.iframeRef,
    resource,
    toolArgs: undefined,
    toolResult: undefined,
    attempt: frame.attempt,
    active: frame.active,
    onSizeChanged: frame.onSizeChanged,
    onLoaded: frame.onLoaded,
    onFailed: frame.onFailed,
    standalone: { displayMode: fill ? 'fullscreen' : 'inline', onDisplayMode },
    onRequestAction: approval.request,
    onCancelAction: approval.cancel,
  });
  return (
    <div
      className={cn('relative w-full overflow-hidden', fill && 'h-full')}
      style={fill ? undefined : { height: frame.height }}
    >
      <MCPAppFrame frame={frame} resource={resource} title={title} spinner />
      <MCPAppApproval
        action={approval.pending}
        approve={approval.approve}
        cancel={approval.cancel}
        /** The dialog has no button that opened it: the person goes back to the view, where the link was pressed. */
        onCloseAutoFocus={(event) => {
          event.preventDefault();
          frame.iframeRef.current?.focus();
        }}
      />
    </div>
  );
}

/** The questions are the head's card over the page, never the page's: the answers go through the head's own routes. */
function Questions({ slug }: { slug: string }) {
  const { data } = usePublishedArtifactTicket(slug);
  return data != null && (data.questions?.length ?? 0) > 0 ? (
    <div className="pointer-events-none absolute inset-0">
      <div className="relative h-full px-4 md:px-6">
        <ArtifactQuestions artifact={data} />
      </div>
    </div>
  ) : null;
}

export default function ArtifactFrame({
  slug,
  title,
  fill = false,
  onDisplayMode,
}: {
  slug: string;
  title: string;
  /** Full screen: the view takes the room it is given, and the artifact's questions stand over it. */
  fill?: boolean;
  onDisplayMode: (mode: string) => void;
}) {
  const localize = useLocalize();
  const queryClient = useQueryClient();
  const view = useQuery<UIResource>({
    queryKey: ['artifactView', slug],
    queryFn: () => readView(slug),
    /** The page as it was opened: a renewed ticket would draw it again under the person's hands. */
    staleTime: Infinity,
    cacheTime: 0,
    refetchOnWindowFocus: false,
    retry: false,
    /** Asking for the ticket marked it seen. */
    onSuccess: () => {
      queryClient.invalidateQueries(ARTIFACTS_QUERY_KEY);
    },
  });
  if (view.isError) {
    return (
      <div role="alert" className="text-text-secondary p-4 text-sm">
        {localize('com_ui_mcp_app_load_error')}
      </div>
    );
  }
  if (view.data == null) {
    return (
      <div className={cn('relative w-full', fill ? 'h-full' : 'h-80')}>
        <MCPAppLoading centered spinner />
      </div>
    );
  }
  return (
    <div className={cn('relative w-full', fill && 'h-full')}>
      {/* Full screen keeps the insets of the artifact's own page; inline, the card's padding is the frame. */}
      <div className={cn('w-full', fill && 'h-full px-4 py-5 md:px-6 md:py-6')}>
        <LiveView resource={view.data} title={title} fill={fill} onDisplayMode={onDisplayMode} />
      </div>
      {fill && <Questions slug={slug} />}
    </div>
  );
}
