import { PermissionTypes, Permissions } from 'librechat-data-provider';
import type { TInterfaceConfig } from 'librechat-data-provider';
import { useSchedulesQuery } from '~/data-provider';
import { useHasAccess } from '~/hooks';
import useTenantSections from '~/hooks/Nav/useTenantSections';

/**
 * Whether Chat pianificate exists for this person at all.
 *
 * Scheduled chats are EXPERIMENTAL and default-OFF: the server enables them only when an admin opts in explicitly, so ABSENT config means disabled
 * here too. Mirrors getLimits exactly: absent, null and `false` are all off, `true` is on, and the object form is on unless it sets `use: false`.
 * Any mismatch would show an entry whose create and run operations the backend rejects.
 */
export function useSchedulesEnabled(interfaceConfig: {
  schedules?: TInterfaceConfig['schedules'];
}): boolean {
  const { sees } = useTenantSections();
  const hasAccess = useHasAccess({
    permissionType: PermissionTypes.SCHEDULES,
    permission: Permissions.USE,
  });
  const config = interfaceConfig.schedules;
  const configured =
    config != null && config !== false && !(typeof config === 'object' && config.use === false);
  return sees('schedules') && hasAccess && configured;
}

/**
 * Whether the rail offers Chat pianificate, and how many results the person has not opened. The list is read only for a person who is offered the
 * page, and it is the same query the page uses, so the count and the table never disagree.
 */
export default function useSchedulesEntry(interfaceConfig: {
  schedules?: TInterfaceConfig['schedules'];
}) {
  const enabled = useSchedulesEnabled(interfaceConfig);
  const { data } = useSchedulesQuery({ enabled });
  const unseen = enabled
    ? (data?.schedules ?? []).reduce((sum, schedule) => sum + (schedule.unseenRuns ?? 0), 0)
    : 0;
  return { enabled, unseen };
}
