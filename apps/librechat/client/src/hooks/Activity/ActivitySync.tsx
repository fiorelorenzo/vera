/**
 * TENANT-ONLY. Never goes upstream: see librechat/FORK.md in the personal-assistant repo.
 *
 * Mounted once, in `Presentation` inside the browser provider: it is the one writer of the activity store (LOR-982), and
 * draws nothing. It sits there because the live browser's activity feed is the one source that lives in that provider.
 */
import { useContext } from 'react';
import { BrowserLiveContext } from '~/components/Chat/BrowserPanel/BrowserLiveContext';
import { useActivitySync } from './useActivity';

export default function ActivitySync() {
  useActivitySync(useContext(BrowserLiveContext)?.activity ?? null);
  return null;
}
