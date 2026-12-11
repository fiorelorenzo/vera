import { useQuery } from '@tanstack/react-query';
import { apiBaseUrl, request } from 'librechat-data-provider';
import { windowStart } from '../MemoryBrowser/useMemoryBrowser';
import type { MemoryWindow } from '../MemoryBrowser/types';
import type {
  EntityMemoriesAnswer,
  MemoryDetail,
  SearchAnswer,
  ThemeEntitiesAnswer,
  ThemesAnswer,
} from './types';

/** Own cache key: the list's invalidation (a removal, a cleanup) reaches the map too, since both start with `memory-browser`. */
const MAP_KEY = ['memory-browser', 'map'] as const;
const ROOT = `${apiBaseUrl()}/api/memory-browser/map`;

/** The reads fail like the list's: a server that failed may answer next time, a 400 or a 404 will not. */
const retry = (count: number, error: unknown) => {
  const status = (error as { response?: { status?: number } } | null)?.response?.status;
  return count < 1 && (status === undefined || status >= 500);
};

/** The window as the `from` day the server cuts by (`to` is today, so it is never sent); `all` is none. */
function windowQuery(range: MemoryWindow): string {
  const from = windowStart(range, new Date());
  return from ? `?from=${from}` : '';
}

export function useMapThemes(enabled = true) {
  return useQuery<ThemesAnswer>({
    queryKey: [...MAP_KEY, 'themes'],
    queryFn: () => request.get<ThemesAnswer>(`${ROOT}/themes`),
    enabled,
    staleTime: 60_000,
    retry,
  });
}

export function useThemeEntities(themeId: string | null, range: MemoryWindow) {
  return useQuery<ThemeEntitiesAnswer>({
    queryKey: [...MAP_KEY, 'entities', themeId, range],
    queryFn: () =>
      request.get<ThemeEntitiesAnswer>(
        `${ROOT}/themes/${encodeURIComponent(themeId ?? '')}/entities${windowQuery(range)}`,
      ),
    enabled: themeId != null,
    staleTime: 60_000,
    retry,
  });
}

export function useEntityMemories(entityId: string | null, range: MemoryWindow) {
  return useQuery<EntityMemoriesAnswer>({
    queryKey: [...MAP_KEY, 'memories', entityId, range],
    queryFn: () =>
      request.get<EntityMemoriesAnswer>(
        `${ROOT}/entities/${encodeURIComponent(entityId ?? '')}/memories${windowQuery(range)}`,
      ),
    enabled: entityId != null,
    staleTime: 60_000,
    retry,
  });
}

export function useMapMemory(id: string | null) {
  return useQuery<MemoryDetail>({
    queryKey: [...MAP_KEY, 'memory', id],
    queryFn: () => request.get<MemoryDetail>(`${ROOT}/memories/${encodeURIComponent(id ?? '')}`),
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
    queryFn: () => request.get<SearchAnswer>(`${ROOT}/search?q=${encodeURIComponent(q)}`),
    enabled: q.length >= MIN_SEARCH_CHARS,
    staleTime: 30_000,
    keepPreviousData: true,
    retry,
  });
}
