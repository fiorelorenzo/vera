import { useQuery } from '@tanstack/react-query';
import { apiBaseUrl, request } from 'librechat-data-provider';
import useLang from '~/hooks/useLang';

/** TENANT-ONLY. The guide as the head serves it (`api/server/routes/tenantGuide.js`): read when it is first opened, never before. */
export type GuideDoor = 'use' | 'administer';
export type GuidePage = { id: string; door: GuideDoor; title: string; body: string };

const url = () => `${apiBaseUrl()}/api/tenant/guide`;

export const pictureUrl = (src: string) => `${url()}/img/${src.split('/').pop()}`;

export function useGuide() {
  const lang = useLang()?.startsWith('it') ? 'it' : 'en';
  return useQuery<{ pages: GuidePage[] }>(
    ['tenant-guide', lang],
    () => request.get(`${url()}?lang=${lang}`),
    { staleTime: Infinity, refetchOnWindowFocus: false },
  );
}
