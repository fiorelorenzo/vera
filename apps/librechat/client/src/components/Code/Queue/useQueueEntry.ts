import { QUEUE_ENTRY_POLL_MS, useCodeQueue } from '~/hooks/useCodeQueue';

/**
 * TENANT-ONLY. Whether the sidebar offers Vera Code's page: with `features.code` on, to whoever has cards there and to who may see
 * everyone's, as the service says.
 */
export default function useQueueEntry(): boolean {
  const { view } = useCodeQueue(QUEUE_ENTRY_POLL_MS);
  return view != null && (view.all || view.queue.length > 0 || view.working.length > 0);
}
