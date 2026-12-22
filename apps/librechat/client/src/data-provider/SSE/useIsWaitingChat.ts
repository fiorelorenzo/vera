import { useQuery } from '@tanstack/react-query';
import { QueryKeys, dataService } from 'librechat-data-provider';
import type { ActiveJobsResponse } from './queries';

/** Whether the listed running chat is paused for the person. It only reads the list: the sidebar's own query polls it. */
export default function useIsWaitingChat(conversationId?: string | null): boolean {
  const { data } = useQuery<ActiveJobsResponse, unknown, boolean>(
    [QueryKeys.activeJobs],
    () => dataService.getActiveJobs(),
    {
      enabled: false,
      select: (jobs) => jobs.waitingJobIds?.includes(conversationId ?? '') === true,
    },
  );
  return data === true;
}
