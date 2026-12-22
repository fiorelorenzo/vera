/**
 * TENANT-ONLY. A picture of a surface. The browser loads no remote address a surface names: an `https` picture is asked from the head,
 * which fetches only an address a tool of this conversation returned; an artifact's thumbnail is read with the person's session, and
 * one of the person's own files comes from the head's own path. Anything the head does not give draws nothing. Outside a
 * conversation there is nobody to ask, and the text alternative stands where the picture would.
 */
import { useEffect, useState } from 'react';
import type { ReactNode } from 'react';
import { useQuery } from '@tanstack/react-query';
import { apiBaseUrl, dataService, request } from 'librechat-data-provider';
import { useSurface } from './context';
import { useLocalize } from '~/hooks';
import { cn } from '~/utils';

/** One of the person's own stored pictures, served by the head under its cookie: no dot segment, no query. */
const OWN_FILE = /^\/images\/[A-Za-z0-9_-]+\/[A-Za-z0-9_-][A-Za-z0-9._-]*$/;
const THUMBNAIL = /^\/api\/artifacts\/items\/[A-Za-z0-9_-]+\/thumb$/;

interface PictureProps {
  url: string;
  alt: string;
  className?: string;
}

function Picture({ src, alt, className }: { src: string; alt: string; className?: string }) {
  return <img src={src} alt={alt} className={cn('rounded-md object-cover', className)} />;
}

function Fetched({
  load,
  queryKey,
  alt,
  className,
}: {
  load: () => Promise<Blob>;
  queryKey: readonly string[];
  alt: string;
  className?: string;
}): ReactNode {
  const { data, isError } = useQuery({
    queryKey,
    queryFn: load,
    retry: false,
    staleTime: Infinity,
    refetchOnWindowFocus: false,
  });
  const [src, setSrc] = useState<string>();
  useEffect(() => {
    if (data == null) {
      return;
    }
    const created = URL.createObjectURL(data);
    setSrc(created);
    return () => URL.revokeObjectURL(created);
  }, [data]);
  if (isError) {
    return null;
  }
  if (src == null) {
    return (
      <span aria-busy="true" className={cn('bg-surface-tertiary block rounded-md', className)} />
    );
  }
  return <Picture src={src} alt={alt} className={className} />;
}

export default function SurfaceImage({ url, alt, className }: PictureProps): ReactNode {
  const { conversationId } = useSurface();
  const localize = useLocalize();
  const name = alt || localize('com_ui_surface_picture');
  if (url === '') {
    return null;
  }
  if (conversationId == null) {
    return (
      <span
        role="img"
        aria-label={name}
        className={cn(
          'bg-surface-tertiary text-text-secondary flex items-center justify-center overflow-hidden rounded-md p-1 text-center text-xs',
          className,
        )}
      >
        <span aria-hidden="true" className="line-clamp-2 [overflow-wrap:anywhere]">
          {name}
        </span>
      </span>
    );
  }
  if (OWN_FILE.test(url)) {
    return <Picture src={`${apiBaseUrl()}${url}`} alt={name} className={className} />;
  }
  if (THUMBNAIL.test(url)) {
    return (
      <Fetched
        queryKey={['surfaceThumbnail', url]}
        load={async () => {
          const response = await request.getResponse<Blob>(`${apiBaseUrl()}${url}`, {
            responseType: 'blob',
          });
          return response.data;
        }}
        alt={name}
        className={className}
      />
    );
  }
  if (!url.startsWith('https://')) {
    return null;
  }
  return (
    <Fetched
      queryKey={['surfaceImage', conversationId, url]}
      load={() => dataService.getSurfaceImage(conversationId, url)}
      alt={name}
      className={className}
    />
  );
}
