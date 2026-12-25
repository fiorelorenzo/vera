import { useQuery } from '@tanstack/react-query';
import { apiBaseUrl, request } from 'librechat-data-provider';
import { decodeLayout, decodeLinks } from './payload';
import type { Layout, Nearest } from './payload';
import type { MemoryDetail, PointAnswer, SearchAnswer, SnippetsAnswer } from './types';

/** Own cache key: the list's invalidation (a removal, a cleanup) reaches the map too, since both start with `memory-browser`. */
const MAP_KEY = ['memory-browser', 'map'] as const;
export const MAP_ROOT = `${apiBaseUrl()}/api/memory-browser/map`;

/** The reads fail like the list's: a server that failed may answer next time, a 400 or a 404 will not. */
const retry = (count: number, error: unknown) => {
  const status = (error as { response?: { status?: number } } | null)?.response?.status;
  return count < 1 && (status === undefined || status >= 500);
};

/** The whole map: one download, which the browser keeps and revalidates by its version. */
export function useMapLayout(enabled = true) {
  return useQuery<{ layout: Layout; version: string }>({
    queryKey: [...MAP_KEY, 'layout'],
    enabled,
    queryFn: async () => {
      const response = await request.getResponse<ArrayBuffer>(`${MAP_ROOT}/layout`, {
        responseType: 'arraybuffer',
      });
      return {
        layout: decodeLayout(response.data),
        version: String(response.headers.etag ?? '').replaceAll('"', ''),
      };
    },
    staleTime: 5 * 60_000,
    structuralSharing: false,
    retry,
  });
}

/** The links of the layout `version`, asked once the map is there to draw them on; they never change. */
export function useMapLinks(version: string) {
  return useQuery<Nearest>({
    queryKey: [...MAP_KEY, 'links', version],
    enabled: version !== '',
    queryFn: async () => {
      const response = await request.getResponse<ArrayBuffer>(
        `${MAP_ROOT}/layout/links?v=${version}`,
        { responseType: 'arraybuffer' },
      );
      return decodeLinks(response.data);
    },
    staleTime: Infinity,
    structuralSharing: false,
    retry,
  });
}

/** The memory of a point of the layout `version`, with the memories closest to it. */
export function useMapPoint(version: string, index: number | null) {
  return useQuery<PointAnswer>({
    queryKey: [...MAP_KEY, 'point', version, index],
    queryFn: () => request.get<PointAnswer>(`${MAP_ROOT}/layout/points/${index}?v=${version}`),
    enabled: index != null && version !== '',
    keepPreviousData: true,
    staleTime: 30_000,
    retry,
  });
}

/** The first words of a few points, for the labels of the closest zoom. */
export function useMapSnippets(version: string, indices: number[]) {
  return useQuery<SnippetsAnswer>({
    queryKey: [...MAP_KEY, 'snippets', version, indices.join(',')],
    queryFn: () =>
      request.get<SnippetsAnswer>(
        `${MAP_ROOT}/layout/snippets?v=${version}&i=${indices.join(',')}`,
      ),
    enabled: indices.length > 0 && version !== '',
    staleTime: 5 * 60_000,
    keepPreviousData: true,
    retry,
  });
}

export function useMapMemory(id: string | null) {
  return useQuery<MemoryDetail>({
    queryKey: [...MAP_KEY, 'memory', id],
    queryFn: () =>
      request.get<MemoryDetail>(`${MAP_ROOT}/memories/${encodeURIComponent(id ?? '')}`),
    enabled: id != null,
    staleTime: 30_000,
    retry,
  });
}

/** The words typed, as the map's search reads them: two letters at least. */
export const MIN_SEARCH_CHARS = 2;

export function useMapSearch(q: string) {
  return useQuery<SearchAnswer>({
    queryKey: [...MAP_KEY, 'search', q],
    queryFn: () => request.get<SearchAnswer>(`${MAP_ROOT}/search?q=${encodeURIComponent(q)}`),
    enabled: q.length >= MIN_SEARCH_CHARS,
    staleTime: 30_000,
    keepPreviousData: true,
    retry,
  });
}
