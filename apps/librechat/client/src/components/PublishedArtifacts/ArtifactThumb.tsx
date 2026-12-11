import { useEffect, useState } from 'react';
import { FileImage } from 'lucide-react';
import { apiBaseUrl, request } from 'librechat-data-provider';
import { cn } from '~/utils';

/** The thumbnails already fetched, by slug and publication time: a list that re-renders must not fetch them again. */
const FETCHED = new Map<string, string>();
const MAX_FETCHED = 60;

/** Forgets every thumbnail held in memory. For tests. */
export function resetArtifactThumbCache(): void {
  for (const url of FETCHED.values()) {
    URL.revokeObjectURL(url);
  }
  FETCHED.clear();
}

/** One thumbnail, fetched with the session (the route needs it, so an `<img src>` cannot), or `null`. */
async function fetchThumb(slug: string, key: string): Promise<string | null> {
  const held = FETCHED.get(key);
  if (held != null) {
    return held;
  }
  try {
    const response = await request.getResponse<ArrayBuffer>(
      `${apiBaseUrl()}/api/artifacts/items/${encodeURIComponent(slug)}/thumb`,
      { responseType: 'arraybuffer' },
    );
    const type = String(response.headers?.['content-type'] ?? '')
      .split(';')[0]
      .trim();
    if (response.status !== 200 || type !== 'image/png') {
      return null;
    }
    const url = URL.createObjectURL(new Blob([response.data], { type }));
    if (FETCHED.size >= MAX_FETCHED) {
      const oldest = FETCHED.keys().next().value as string;
      URL.revokeObjectURL(FETCHED.get(oldest) as string);
      FETCHED.delete(oldest);
    }
    FETCHED.set(key, url);
    return url;
  } catch {
    return null;
  }
}

/**
 * The picture an artifact was published with, in a fixed frame so the rows do not jump as pictures arrive. Without
 * one (or when it cannot be read) the frame shows an icon: a missing thumbnail is not an error worth a message.
 */
export default function ArtifactThumb({
  slug,
  createdAt,
  hasThumb,
  className,
}: {
  slug: string;
  createdAt: string;
  hasThumb: boolean;
  className?: string;
}) {
  const key = `${slug}@${createdAt}`;
  const [src, setSrc] = useState<string | null>(() => FETCHED.get(key) ?? null);

  useEffect(() => {
    let live = true;
    if (!hasThumb) {
      setSrc(null);
      return undefined;
    }
    fetchThumb(slug, key).then((url) => {
      if (live) {
        setSrc(url);
      }
    });
    return () => {
      live = false;
    };
  }, [slug, key, hasThumb]);

  return (
    <span
      data-testid="artifact-thumb"
      className={cn(
        'border-border-light bg-surface-secondary flex h-14 w-[84px] shrink-0 items-center justify-center overflow-hidden rounded-md border md:h-[72px] md:w-[120px]',
        className,
      )}
    >
      {src != null ? (
        <img src={src} alt="" className="h-full w-full object-cover object-top" draggable={false} />
      ) : (
        <FileImage className="text-text-tertiary h-5 w-5" aria-hidden="true" />
      )}
    </span>
  );
}
