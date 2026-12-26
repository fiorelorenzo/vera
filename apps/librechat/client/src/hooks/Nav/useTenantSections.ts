import { useMemo } from 'react';
import { useGetStartupConfig } from '~/data-provider';
import useLocalize from '~/hooks/useLocalize';

/**
 * The sections of the rail a role can be given (`SECTIONS` in `src/tenant/capabilities.mjs`). `agents` is the person's
 * own agents in the builder, `connections` the MCP settings panel.
 */
export type TenantSection =
  | 'agents'
  | 'skills'
  | 'schedules'
  | 'files'
  | 'connections'
  | 'artifacts'
  | 'memory'
  | 'approvals';

/**
 * Whether the person sees `section`, given what the server answered (`/api/config`'s `sections`, from their role in the tenant
 * file). An answer with no list is a head that predates sections and shows every one. The server refuses a route of a section the
 * person lacks whatever this says; this only keeps the rail from offering it.
 */
export function sectionAllowed(sections: string[] | undefined, section: TenantSection): boolean {
  return sections == null || sections.includes(section);
}

/** `sees(section)` for the signed-in person. */
export default function useTenantSections() {
  const { data: startupConfig } = useGetStartupConfig();
  const sections = startupConfig?.sections;
  return useMemo(
    () => ({ sees: (section: TenantSection) => sectionAllowed(sections, section) }),
    [sections],
  );
}

/** The kinds of their own account (`ACCOUNT_KINDS` in `src/tenant/capabilities.mjs`) that a page offers a button for. */
export type PermittedAccount = 'machine' | 'plan' | 'github';

/**
 * Whether the person holds the permission to connect their own account of `kind` (`/api/config`'s `cannotConnect`). The server
 * refuses whatever this says; this only keeps a page from offering it.
 */
export function useAccountAllowed(kind: PermittedAccount): boolean {
  const { data: startupConfig } = useGetStartupConfig();
  return !startupConfig?.cannotConnect?.includes(kind);
}

/** What a person without a permission reads: that it takes one, and who gives it. */
export function useNoPermissionText(): string {
  const localize = useLocalize();
  const { data: startupConfig } = useGetStartupConfig();
  return localize('com_account_not_allowed', { 0: startupConfig?.permissionFrom ?? '' });
}
