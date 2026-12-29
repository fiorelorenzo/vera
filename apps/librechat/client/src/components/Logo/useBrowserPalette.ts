/**
 * TENANT-ONLY. Never goes upstream: see librechat/FORK.md in the Vera repo.
 *
 * The tenant's palette for the letter marks of the browser panel, which sits outside the Settings area (that area has the palette
 * in its own state): the live service answers it for anyone the panel is for (`/api/tenant/browser/palette`). Without it the marks are
 * the neutral tile.
 */
import useIsPerson from '~/utils/person';
import { useQuery } from '@tanstack/react-query';
import { apiBaseUrl, request } from 'librechat-data-provider';
import type { LogoPaletteMap } from './logo';

export function useBrowserPalette(enabled = true): LogoPaletteMap | undefined {
  const person = useIsPerson();
  const { data } = useQuery<{ palette?: LogoPaletteMap }>(
    ['browser-palette'],
    () => request.get(`${apiBaseUrl()}/api/tenant/browser/palette`),
    {
      enabled: enabled && !person,
      retry: false,
      staleTime: 10 * 60_000,
      refetchOnWindowFocus: false,
    },
  );
  return data?.palette;
}
