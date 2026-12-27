import { useCallback } from 'react';
import type { TPrincipal } from 'librechat-data-provider';
import { useGetStartupConfig } from '~/data-provider';
import { principalLabel } from './roleLabel';
import { useLocalize } from '~/hooks';

/** What a person reads for a person or a role, with the installation's own names for its built-in roles. */
export default function usePrincipalName(): (principal: TPrincipal) => string {
  const localize = useLocalize();
  const { data: startupConfig } = useGetStartupConfig();
  const adminRole = startupConfig?.sharedLinksAdminRoleName;
  return useCallback(
    (principal: TPrincipal) =>
      principalLabel(principal, {
        adminRole,
        everyoneElse: localize('com_chat_share_role_default'),
      }) || localize('com_ui_unknown'),
    [adminRole, localize],
  );
}
