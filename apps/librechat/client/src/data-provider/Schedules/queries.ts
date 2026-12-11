/* Scheduled chats */
import { useQuery } from '@tanstack/react-query';
import { QueryKeys, dataService } from 'librechat-data-provider';
import type { UseQueryOptions, QueryObserverResult } from '@tanstack/react-query';
import type { TSchedulesResponse, TScheduleRunsResponse } from 'librechat-data-provider';

export const useSchedulesQuery = (
  config?: UseQueryOptions<TSchedulesResponse>,
): QueryObserverResult<TSchedulesResponse> => {
  return useQuery<TSchedulesResponse>([QueryKeys.schedules], () => dataService.getSchedules(), {
    // Automatic runs mutate nextRunAt/lastRun/auto-disable server-side while the
    // panel is open; refresh on focus and on a modest interval so it stays current.
    refetchOnWindowFocus: true,
    refetchOnReconnect: true,
    refetchInterval: 60_000,
    ...config,
  });
};

/**
 * The last ten runs of one schedule (2026-12-01, scheduled chats). Polled while the page shows them, since an automatic run settles
 * on its own; `enabled` keeps a schedule nobody is looking at from asking.
 */
export const useScheduleRunsQuery = (
  id: string | undefined,
  config?: UseQueryOptions<TScheduleRunsResponse>,
): QueryObserverResult<TScheduleRunsResponse> => {
  return useQuery<TScheduleRunsResponse>(
    [QueryKeys.scheduleRuns, id],
    () => dataService.getScheduleRuns(id as string),
    {
      refetchOnWindowFocus: true,
      refetchInterval: 30_000,
      ...config,
      enabled: id != null && (config?.enabled ?? true),
    },
  );
};
