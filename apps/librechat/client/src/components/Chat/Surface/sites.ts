/** TENANT-ONLY. The sites whose pictures the person keeps always shown, held by the head. */
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { dataService } from 'librechat-data-provider';

const KEY = ['surfaceSites'];

export function usePictureSites() {
  return useQuery({
    queryKey: KEY,
    queryFn: () => dataService.getSurfaceSites(),
    staleTime: 5 * 60_000,
    refetchOnWindowFocus: false,
    retry: 1,
  });
}

export function useChangePictureSite(onError?: () => void) {
  const client = useQueryClient();
  return useMutation({
    mutationFn: ({ site, keep }: { site: string; keep: boolean }) =>
      keep ? dataService.addSurfaceSite(site) : dataService.removeSurfaceSite(site),
    onSuccess: (held) => client.setQueryData(KEY, held),
    onError,
  });
}
