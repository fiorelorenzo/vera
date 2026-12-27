/**
 * TENANT-ONLY. A picture of a surface. The browser loads no remote address a surface names: an `https` picture is asked from the head,
 * which fetches by itself only one bound to the result of a connector that lists its host, or from a site the person keeps always
 * shown; any other shows its text alternative and a button to fetch it, so no address is called without a person's press or standing
 * choice. One press shows every picture of that site in the card. An artifact's thumbnail, like a Drive file's, is read with the
 * person's session, and one of the person's own files comes from the head's own path. Outside a conversation there is nobody to ask.
 */
import { useContext, useEffect, useState } from 'react';
import type { ReactNode } from 'react';
import { useQuery } from '@tanstack/react-query';
import {
  apiBaseUrl,
  dataService,
  referencedCall,
  request,
  resolveText,
} from 'librechat-data-provider';
import { InertContext, useSurface } from './context';
import { usePictureSites } from './sites';
import Address from '~/components/RemoteImage/Address';
import { useLocalize } from '~/hooks';
import { cn } from '~/utils';

/** One of the person's own stored pictures, served by the head under its cookie: no dot segment, no query. */
const OWN_FILE = /^\/images\/[A-Za-z0-9_-]+\/[A-Za-z0-9_-][A-Za-z0-9._-]*$/;
const THUMBNAIL = /^\/api\/artifacts\/items\/[A-Za-z0-9_-]+\/thumb$/;

const statusOf = (error: unknown): number | undefined =>
  (error as { response?: { status?: number } } | null)?.response?.status;

function Picture({ src, alt, className }: { src: string; alt: string; className?: string }) {
  return <img src={src} alt={alt} className={cn('rounded-md object-cover', className)} />;
}

/** The text alternative where the picture would be. */
function AltText({
  alt,
  className,
  children,
}: {
  alt: string;
  className?: string;
  children?: ReactNode;
}): ReactNode {
  return (
    <span
      className={cn(
        'bg-surface-tertiary text-text-secondary flex flex-col items-center justify-center gap-1 overflow-hidden rounded-md p-1 text-center text-xs',
        className,
      )}
    >
      <span role="img" aria-label={alt} className="line-clamp-2 [overflow-wrap:anywhere]">
        {alt}
      </span>
      {children}
    </span>
  );
}

/** The bytes a load gave, as an address the page can show until it goes. */
function useObjectUrl(data: Blob | undefined): string | undefined {
  const [src, setSrc] = useState<string>();
  useEffect(() => {
    if (data == null) {
      return;
    }
    const created = URL.createObjectURL(data);
    setSrc(created);
    return () => URL.revokeObjectURL(created);
  }, [data]);
  return src;
}

const loading = (className?: string) => (
  <span aria-busy="true" className={cn('bg-surface-tertiary block rounded-md', className)} />
);

/** A picture the head serves to the person's session, loaded on its own; nothing where there is none. */
export function Thumbnail({
  url,
  alt,
  className,
}: {
  url: string;
  alt: string;
  className?: string;
}): ReactNode {
  const { data, isError } = useQuery({
    queryKey: ['surfaceThumbnail', url],
    queryFn: async () => {
      const response = await request.getResponse<Blob>(`${apiBaseUrl()}${url}`, {
        responseType: 'blob',
      });
      return response.data;
    },
    retry: false,
    staleTime: Infinity,
    refetchOnWindowFocus: false,
  });
  const src = useObjectUrl(data);
  if (isError) {
    return null;
  }
  return src == null ? loading(className) : <Picture src={src} alt={alt} className={className} />;
}

function hostOf(url: string): string | null {
  try {
    return new URL(url).hostname || null;
  } catch {
    return null;
  }
}

function Remote({
  conversationId,
  url,
  call,
  alt,
  className,
}: {
  conversationId: string;
  url: string;
  /** The tool call the address is bound to; without one only a press fetches it. */
  call: string | undefined;
  alt: string;
  className?: string;
}): ReactNode {
  const localize = useLocalize();
  const inert = useContext(InertContext);
  const { shownSites, showSite } = useSurface();
  const sites = usePictureSites();
  const host = hostOf(url);
  const asked = host != null && shownSites.has(host);
  const kept = host != null && (sites.data?.sites.includes(host) ?? false);
  const { data, error } = useQuery({
    queryKey: ['surfaceImage', conversationId, url, call ?? '', asked, kept],
    queryFn: () => dataService.getSurfaceImage(conversationId, url, { call, asked }),
    enabled: asked || kept || call != null,
    retry: (count, failure) => statusOf(failure) === 429 && count < 3,
    retryDelay: 5_000,
    staleTime: Infinity,
    refetchOnWindowFocus: false,
  });
  const src = useObjectUrl(data);
  if (host == null) {
    return null;
  }
  /** Whether this site is kept is not known yet: no button that would vanish a moment later. */
  if (!asked && call == null && sites.isInitialLoading) {
    return loading(className);
  }
  if (!asked && ((call == null && !kept) || statusOf(error) === 409)) {
    return (
      <AltText alt={alt} className={cn(className, 'h-auto min-h-12 w-48 max-w-full')}>
        {!inert && (
          <button
            type="button"
            className="text-text-primary focus-visible:ring-ring-primary max-w-full rounded-sm text-xs [overflow-wrap:anywhere] underline underline-offset-2 focus-visible:ring-2 focus-visible:outline-none"
            onClick={() => showSite(host)}
          >
            {localize('com_ui_surface_show_picture', { 0: host })}
          </button>
        )}
        <Address href={url} />
      </AltText>
    );
  }
  if (error != null) {
    return null;
  }
  return src == null ? loading(className) : <Picture src={src} alt={alt} className={className} />;
}

export default function SurfaceImage({
  source,
  scope,
  alt,
  className,
}: {
  /** The property that names the picture: an address, or a binding to one. */
  source: unknown;
  scope: string;
  alt: string;
  className?: string;
}): ReactNode {
  const { conversationId, data, surface, pictures } = useSurface();
  const localize = useLocalize();
  const url = resolveText(source, data, scope);
  const name = alt || localize('com_ui_surface_picture');
  if (url === '') {
    return null;
  }
  if (OWN_FILE.test(url)) {
    return <Picture src={`${apiBaseUrl()}${url}`} alt={name} className={className} />;
  }
  if (conversationId == null) {
    return <AltText alt={name} className={className} />;
  }
  if (THUMBNAIL.test(url)) {
    return <Thumbnail url={url} alt={name} className={className} />;
  }
  if (!url.startsWith('https://')) {
    return null;
  }
  const bound = referencedCall(source, scope, surface.refs);
  if (bound == null && pictures?.pending === true) {
    return loading(className);
  }
  return (
    <Remote
      key={url}
      conversationId={conversationId}
      url={url}
      call={bound ?? pictures?.call}
      alt={name}
      className={className}
    />
  );
}
