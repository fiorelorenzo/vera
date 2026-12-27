/**
 * TENANT-ONLY. Never goes upstream: see docs/develop/head/new-chat.md ("The first minutes").
 *
 * The rows of help for the signed-in person, from the reads the Connections page and its wizards make. Each read is made only
 * where the one before says there is something of that kind.
 */
import { useMemo } from 'react';
import { useRecoilValue } from 'recoil';
import { useConnections } from '~/components/Connections/useConnections';
import { useGoogleAccounts } from '~/components/TenantSettings/connectors/wizard/google';
import { useCatalog } from '~/components/TenantSettings/connectors/wizard/api';
import { useLinkedAccounts } from '~/components/TenantSettings/useLinkedAccounts';
import { isMessagingAccount } from '~/components/TenantSettings/labels';
import { useMCPConnectionStatus } from '~/hooks/MCP/useMCPConnectionStatus';
import useTenantSections from '~/hooks/Nav/useTenantSections';
import { useGetStartupConfig } from '~/data-provider';
import { helpRows } from './help';
import store from '~/store';

export default function useHelp(wanted: boolean) {
  const lang = useRecoilValue(store.lang);
  const { data: startupConfig, isInitialLoading: startupLoading } = useGetStartupConfig();
  const { sees } = useTenantSections();
  const enabled = wanted && startupConfig?.settingsEnabled === true && sees('connections');
  const connections = useConnections(enabled);
  const state = connections.data;
  const catalogWanted = enabled && state?.may.supported === true;
  const catalog = useCatalog(catalogWanted);
  const entries = catalog.data?.entries;
  const googleWanted = catalogWanted && entries?.some((e) => e.auth.kind === 'hosted') === true;
  const google = useGoogleAccounts(googleWanted);
  const mine: Array<Record<string, any>> =
    state?.config.servers?.filter((s: Record<string, any>) => state.mine.includes(s.name)) ?? [];
  const linkedWanted =
    enabled &&
    (entries?.some((e) => e.auth.kind === 'messaging') === true || mine.some(isMessagingAccount));
  const linked = useLinkedAccounts(linkedWanted);
  const statusWanted = enabled && (state?.signIns.length ?? 0) + (state?.mine.length ?? 0) > 0;
  const { connectionStatus, isInitialLoading: statusLoading } = useMCPConnectionStatus({
    enabled: statusWanted,
  });

  const rows = useMemo(
    () =>
      enabled && state
        ? helpRows(
            {
              state,
              entries,
              google: google.data,
              linked: linked.data,
              statuses: connectionStatus,
            },
            lang,
          )
        : [],
    [enabled, state, entries, google.data, linked.data, connectionStatus, lang],
  );
  const loading =
    wanted &&
    (startupLoading ||
      connections.isInitialLoading ||
      (catalogWanted && catalog.isInitialLoading) ||
      (googleWanted && google.isInitialLoading) ||
      (linkedWanted && linked.isInitialLoading) ||
      (statusWanted && statusLoading));

  return { rows, state, loading };
}
